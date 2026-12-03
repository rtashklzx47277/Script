// ==UserScript==
// @name        Twitch Player Tweaks
// @namespace   https://tampermonkey.net/
// @version     0.4.1
// @updateURL   https://raw.githubusercontent.com/rtashklzx47277/Script/main/TwitchPlayerTweaks.user.js
// @downloadURL https://raw.githubusercontent.com/rtashklzx47277/Script/main/TwitchPlayerTweaks.user.js
// @description 提供 Twitch 原解析度 PNG 截圖、滾輪音量與音量增益，隱藏剪輯按鈕及互動擴充。
// @author      Derek
// @match       *://www.twitch.tv/*
// @run-at      document-idle
// @grant       none
// @noframes
// ==/UserScript==

(() => {
  'use strict'

  const PLAYER_SELECTOR = '[data-a-target="video-player"]'
  // Prefer Twitch's data-a-target test hook (locale-independent), but keep
  // the aria-label fallbacks — player builds exist where the hook is absent
  // and matching nothing means the screenshot button never appears.
  const THEATER_BUTTON_SELECTOR = [
    'button[data-a-target="player-theatre-mode-button"]',
    'button[aria-label^="劇院模式"]',
    'button[aria-label^="Theater Mode"]',
  ].join(', ')
  const VOLUME_SLIDER_SELECTOR =
    'input[data-a-target="player-volume-slider"]'

  const VOLUME_STEP = 0.05
  const MAX_VOLUME_GAIN = 3
  const VOLUME_BAR_DURATION = 3000
  const TOOLTIP_VERTICAL_GAP = 10
  const SCREENSHOT_WORKER_TIMEOUT = 15000

  const SVG_NS = 'http://www.w3.org/2000/svg'
  const playerStates = new WeakMap()
  const volumeSources = new WeakMap()
  const boundVolumeVideos = new WeakSet()
  const failedVolumeVideos = new WeakSet()
  const activeVolumeVideos = new Set()
  const pendingVolumeVideos = new Set()
  let volumeAudioContext = null
  let volumeGainEnabled = false
  let volumeActivationBound = false
  const screenshotWorkerJobs = new Map()
  let screenshotWorker = null
  let screenshotWorkerAvailable = true
  let screenshotWorkerJobId = 0
  let screenshotInFlight = false

  const $ = (selector, root = document) => root.querySelector(selector)
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)]

  const clamp = (value, min, max) => Math.min(max, Math.max(min, value))

  const addStyle = (css) => {
    const styleElement = document.createElement('style')
    styleElement.textContent = css
    ;(document.head || document.documentElement).appendChild(styleElement)
  }

  addStyle(`
    button[data-a-target="player-clip-button"],
    button[aria-label^="剪輯"],
    button[aria-label^="Clip"] {
      display: none !important;
    }

    .extensions-video-overlay-size-container,
    .extensions-dock__layout,
    .extensions-notifications,
    .extensions-popover {
      display: none !important;
    }

    .twitch-player-tweaks-volume-bar {
      position: absolute;
      top: 0;
      left: 0;
      z-index: 20;
      width: 100%;
      height: 25px;
      color: #fff;
      background: rgba(0, 0, 0, 0.5);
      text-align: center;
      font-size: 16px;
      line-height: 25px;
      opacity: 0;
      pointer-events: none;
      transition: opacity 0.12s ease;
    }

    .twitch-player-tweaks-volume-bar[data-visible="true"] {
      opacity: 0.95;
    }

    button[data-twitch-player-tweaks="screenshot"] {
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }

    button[data-twitch-player-tweaks="screenshot"] svg {
      fill: currentColor;
    }

    .twitch-player-tweaks-tooltip {
      position: absolute;
      z-index: 30;
      display: none;
      height: 27.6px;
      padding: 4px 8px;
      box-sizing: border-box;
      color: rgb(14, 14, 16);
      background: rgb(255, 255, 255);
      border-radius: 4px;
      font-family: Inter, "Noto Sans Arabic", Roobert, "Helvetica Neue", Helvetica, Arial, sans-serif;
      font-size: 14px;
      font-weight: 600;
      line-height: 19.6px;
      white-space: nowrap;
      pointer-events: none;
      transform: translateX(-50%);
    }

    .twitch-player-tweaks-tooltip::after {
      position: absolute;
      bottom: -5px;
      left: 50%;
      width: 10px;
      height: 10px;
      background: rgb(255, 255, 255);
      content: '';
      transform: translateX(-50%) rotate(45deg);
    }

    .twitch-player-tweaks-tooltip[data-visible="true"] {
      display: inline-block;
      pointer-events: auto;
    }
  `)

  const nativeInputValueSetter = typeof HTMLInputElement !== 'undefined'
    ? Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    : null

  const setNativeInputValue = (input, value) => {
    nativeInputValueSetter?.call(input, value)
  }

  // Class instead of id: multiple players (squad / mini player) each get
  // their own bar without producing duplicate ids in the document.
  const getVolumeBar = (player) => {
    let bar = $('.twitch-player-tweaks-volume-bar', player)

    if (!bar) {
      bar = document.createElement('div')
      bar.className = 'twitch-player-tweaks-volume-bar'
      bar.dataset.visible = 'false'
      player.appendChild(bar)
    }

    return bar
  }

  const TOOLTIP_HOVER_GRACE = 100
  let nextTooltipId = 0
  let openTooltipPlayer = null
  let tooltipDismissBound = false

  const getTooltip = (player) => {
    let tooltip = $('.twitch-player-tweaks-tooltip', player)

    if (!tooltip) {
      tooltip = document.createElement('div')
      tooltip.id = `twitch-player-tweaks-tooltip-${++nextTooltipId}`
      tooltip.className = 'twitch-player-tweaks-tooltip'
      tooltip.setAttribute('role', 'tooltip')
      tooltip.dataset.visible = 'false'
      player.appendChild(tooltip)
    } else if (!tooltip.id) {
      tooltip.id = `twitch-player-tweaks-tooltip-${++nextTooltipId}`
      tooltip.setAttribute('role', 'tooltip')
    }

    return tooltip
  }

  const ensurePlayerState = (player) => {
    let state = playerStates.get(player)

    if (!state) {
      const tooltip = getTooltip(player)
      state = {
        volumeBar: getVolumeBar(player),
        volumeBarTimer: 0,
        tooltip,
        tooltipFrame: 0,
        tooltipHideTimer: 0,
        tooltipButton: null,
      }

      tooltip.addEventListener('mouseenter', () => {
        clearTimeout(state.tooltipHideTimer)
        state.tooltipHideTimer = 0
      })
      tooltip.addEventListener('mouseleave', () => {
        scheduleHideTooltip(player)
      })

      player.addEventListener(
        'wheel',
        (event) => changeVolume(event, player),
        {
          capture: true,
          passive: false,
        }
      )
      player.addEventListener('pointerdown', event => {
        if (event.target?.closest?.(`${VOLUME_SLIDER_SELECTOR}, [data-a-target="player-mute-unmute-button"]`)) {
          volumeGainEnabled = true
          ensureVolumeGain($('video', player))
        }
      }, { capture: true })

      playerStates.set(player, state)
    } else {
      if (!state.volumeBar?.isConnected || state.volumeBar.parentElement !== player) {
        state.volumeBar = getVolumeBar(player)
      }
      if (!state.tooltip?.isConnected || state.tooltip.parentElement !== player) {
        state.tooltip = getTooltip(player)
      }
    }

    const video = $('video', player)
    if (video && !boundVolumeVideos.has(video)) {
      boundVolumeVideos.add(video)
      const sync = () => {
        const owner = video.closest(PLAYER_SELECTOR)
        if (volumeGainEnabled && video.isConnected && owner && $('video', owner) === video) ensureVolumeGain(video)
      }
      for (const name of ['volumechange', 'loadedmetadata', 'playing']) video.addEventListener(name, sync)
    }
    if (volumeGainEnabled) ensureVolumeGain(video)
    return state
  }

  const bindVolumeActivation = () => {
    if (volumeActivationBound) return
    volumeActivationBound = true
    const activate = () => {
      if (!volumeAudioContext) return
      const flushPending = () => {
        if (volumeAudioContext?.state !== 'running') return
        for (const target of [...pendingVolumeVideos]) {
          pendingVolumeVideos.delete(target)
          if (volumeGainEnabled && target.isConnected) ensureVolumeGain(target)
        }
        document.removeEventListener?.('pointerdown', activate, true)
        document.removeEventListener?.('keydown', activate, true)
        volumeActivationBound = false
      }
      if (volumeAudioContext.state === 'suspended') {
        volumeAudioContext.resume().then(flushPending).catch(() => {})
      } else {
        flushPending()
      }
    }
    document.addEventListener('pointerdown', activate, { capture: true, passive: true })
    document.addEventListener('keydown', activate, { capture: true, passive: true })
  }

  const ensureVolumeGain = video => {
    if (!video || !volumeGainEnabled || failedVolumeVideos.has(video)) return
    const AudioContextClass = window.AudioContext || window.webkitAudioContext
    if (!AudioContextClass) return
    let graph = volumeSources.get(video)
    if (graph?.connected && volumeAudioContext?.state === 'running') {
      const targetGain = MAX_VOLUME_GAIN * clamp(video.volume, 0, 1)
      if (graph.gain && graph.gain.gain.value !== targetGain) graph.gain.gain.value = targetGain
      activeVolumeVideos.add(video)
      return
    }
    let source
    let gain
    try {
      if (!graph) {
        // Routing a non-CORS remote stream through Web Audio would silence it.
        // Wait for a known same-origin source (including Twitch's MSE blob).
        if (!video.currentSrc || video.mediaKeys || new URL(video.currentSrc, location.href).origin !== location.origin) return
      }
      if (!volumeAudioContext) volumeAudioContext = new AudioContextClass()
      if (volumeAudioContext.state === 'suspended') {
        volumeAudioContext.resume().then(() => {
          if (volumeAudioContext?.state === 'running' && volumeGainEnabled && video.isConnected) {
            pendingVolumeVideos.delete(video)
            ensureVolumeGain(video)
          }
        }).catch(() => {})
      }
      // Never call createMediaElementSource while AudioContext is suspended without
      // user activation: taking ownership before running mutes native audio.
      if (volumeAudioContext.state !== 'running') {
        pendingVolumeVideos.add(video)
        bindVolumeActivation()
        return
      }
      if (!graph) {
        gain = volumeAudioContext.createGain()
        gain.connect(volumeAudioContext.destination)
        source = volumeAudioContext.createMediaElementSource(video)
        source.connect(gain)
        graph = { source, gain, connected: true }
        volumeSources.set(video, graph)
      } else if (!graph.connected) {
        graph.gain?.connect(volumeAudioContext.destination)
        graph.source.connect(graph.gain || volumeAudioContext.destination)
        graph.connected = true
      }
      // Match YouTube: native volume v multiplied by a gain of 3v.
      if (graph.gain) graph.gain.gain.value = MAX_VOLUME_GAIN * clamp(video.volume, 0, 1)
      activeVolumeVideos.add(video)
    } catch (_) {
      // If graph creation fails after taking ownership, reconnect directly so
      // native playback can continue without trying to wrap this video twice.
      gain?.disconnect()
      if (source) {
        try {
          source.disconnect()
          source.connect(volumeAudioContext.destination)
          volumeSources.set(video, { source, gain: null, connected: true })
          activeVolumeVideos.add(video)
        } catch (_) {
          failedVolumeVideos.add(video)
        }
      } else {
        failedVolumeVideos.add(video)
      }
    }
  }

  const showVolumeBar = (player, volume) => {
    const state = ensurePlayerState(player)

    clearTimeout(state.volumeBarTimer)

    state.volumeBar.textContent = `${Math.round(volume * 100)}`
    state.volumeBar.dataset.visible = 'true'

    state.volumeBarTimer = setTimeout(() => {
      state.volumeBar.dataset.visible = 'false'
    }, VOLUME_BAR_DURATION)
  }

  const syncVolumeSliders = (player, volume) => {
    const percent = Math.round(volume * 100)

    for (const slider of $$(VOLUME_SLIDER_SELECTOR, player)) {
      setNativeInputValue(slider, String(volume))
      slider.setAttribute('aria-valuenow', String(percent))
      slider.setAttribute('aria-valuetext', `${percent}%`)
      slider.dispatchEvent(new Event('input', { bubbles: true }))
      slider.dispatchEvent(new Event('change', { bubbles: true }))

      const fill = slider.parentElement?.querySelector(
        '[data-test-selector="tw-range__fill-value-selector"]'
      )

      if (fill) fill.style.width = `${percent}%`
    }
  }

  const changeVolume = (event, player) => {
    const video = $('video', player)
    if (!video || event.ctrlKey || event.deltaY === 0) return

    event.preventDefault()
    event.stopPropagation()
    volumeGainEnabled = true

    const nextVolume = clamp(
      Number(
        (
          video.volume +
          (event.deltaY < 0 ? VOLUME_STEP : -VOLUME_STEP)
        ).toFixed(2)
      ),
      0,
      1
    )

    syncVolumeSliders(player, nextVolume)

    video.volume = nextVolume
    if (nextVolume > 0 && video.muted) video.muted = false
    ensureVolumeGain(video)

    video.dispatchEvent(new Event('volumechange', { bubbles: true }))
    showVolumeBar(player, nextVolume)
  }

  const bindTooltipDismiss = () => {
    if (tooltipDismissBound) return
    tooltipDismissBound = true
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && openTooltipPlayer) {
        hideTooltip(openTooltipPlayer)
      }
    })
  }

  const showTooltip = (player, button, text) => {
    const state = ensurePlayerState(player)
    clearTimeout(state.tooltipHideTimer)
    state.tooltipHideTimer = 0
    if (state.tooltipFrame) cancelAnimationFrame(state.tooltipFrame)
    if (openTooltipPlayer && openTooltipPlayer !== player) {
      hideTooltip(openTooltipPlayer)
    }

    if (state.tooltipButton && state.tooltipButton !== button) {
      state.tooltipButton.removeAttribute?.('aria-describedby')
    }
    state.tooltipButton = button
    if (state.tooltip.id) button.setAttribute?.('aria-describedby', state.tooltip.id)
    openTooltipPlayer = player
    bindTooltipDismiss()

    state.tooltip.textContent = text
    state.tooltip.dataset.visible = 'true'

    state.tooltipFrame = requestAnimationFrame(() => {
      state.tooltipFrame = 0
      if (button.isConnected === false || state.tooltip.dataset.visible !== 'true') return
      const playerRect = player.getBoundingClientRect()
      const buttonRect = button.getBoundingClientRect()
      const tooltipRect = state.tooltip.getBoundingClientRect()
      const halfWidth = tooltipRect.width / 2
      const rawLeft = buttonRect.left - playerRect.left + buttonRect.width / 2
      const minLeft = halfWidth + 8
      const maxLeft = Math.max(minLeft, playerRect.width - halfWidth - 8)
      const left = playerRect.width > 0 && tooltipRect.width > 0
        ? clamp(rawLeft, minLeft, maxLeft)
        : rawLeft

      state.tooltip.style.left = `${left}px`

      state.tooltip.style.top =
        `${buttonRect.top - playerRect.top - tooltipRect.height - TOOLTIP_VERTICAL_GAP}px`
    })
  }

  const hideTooltip = (player) => {
    const state = ensurePlayerState(player)
    clearTimeout(state.tooltipHideTimer)
    state.tooltipHideTimer = 0
    if (state.tooltipFrame) {
      cancelAnimationFrame(state.tooltipFrame)
      state.tooltipFrame = 0
    }
    state.tooltip.dataset.visible = 'false'
    if (state.tooltipButton) {
      state.tooltipButton.removeAttribute?.('aria-describedby')
      state.tooltipButton = null
    }
    if (openTooltipPlayer === player) openTooltipPlayer = null
  }

  const scheduleHideTooltip = (player) => {
    const state = ensurePlayerState(player)
    clearTimeout(state.tooltipHideTimer)
    state.tooltipHideTimer = setTimeout(() => {
      state.tooltipHideTimer = 0
      hideTooltip(player)
    }, TOOLTIP_HOVER_GRACE)
  }

  const getScreenshotFileName = () => {
    const segments = location.pathname.split('/').filter(Boolean)
    // On non-channel pages (e.g. /videos/<id>) the first segment isn't a
    // channel name; fall back to a generic prefix.
    const channel =
      (['videos', 'directory'].includes(segments[0]) ? '' : segments[0]) ||
      'twitch'
    const now = new Date()

    const stamp = [
      now.getFullYear(),
      String(now.getMonth() + 1).padStart(2, '0'),
      String(now.getDate()).padStart(2, '0'),
      '-',
      String(now.getHours()).padStart(2, '0'),
      String(now.getMinutes()).padStart(2, '0'),
      String(now.getSeconds()).padStart(2, '0'),
    ].join('')

    return `${channel}-${stamp}.png`
  }

  const stopScreenshotWorker = (error, disable = false) => {
    screenshotWorker?.terminate()
    screenshotWorker = null
    if (disable) screenshotWorkerAvailable = false

    for (const { reject, timer } of screenshotWorkerJobs.values()) {
      clearTimeout(timer)
      reject(error)
    }
    screenshotWorkerJobs.clear()
  }

  const getScreenshotWorker = () => {
    if (
      !screenshotWorkerAvailable ||
      typeof Worker !== 'function' ||
      typeof OffscreenCanvas !== 'function'
    ) {
      return null
    }
    if (screenshotWorker) return screenshotWorker

    const workerSource = `
      let canvas
      let context

      self.onmessage = async ({ data }) => {
        const { id, frame, width, height } = data
        try {
          try {
            if (!canvas || canvas.width !== width || canvas.height !== height) {
              canvas = new OffscreenCanvas(width, height)
              context = canvas.getContext('2d', { alpha: false })
            }
            if (!context) throw new Error('Canvas 2D is unavailable')
            context.drawImage(frame, 0, 0, width, height)
          } finally {
            frame.close()
          }

          const blob = await canvas.convertToBlob({ type: 'image/png' })
          self.postMessage({ id, blob })
        } catch (error) {
          self.postMessage({ id, error: error?.message || 'PNG encode failed' })
        } finally {
          canvas = null
          context = null
        }
      }
    `

    const workerUrl = URL.createObjectURL(
      new Blob([workerSource], { type: 'text/javascript' })
    )

    try {
      const worker = new Worker(workerUrl)

      worker.addEventListener('message', ({ data }) => {
        const job = screenshotWorkerJobs.get(data.id)
        if (!job) return

        screenshotWorkerJobs.delete(data.id)
        clearTimeout(job.timer)
        if (data.blob) job.resolve(data.blob)
        else job.reject(new Error(data.error || 'PNG encode failed'))
      })

      const handleWorkerError = () => {
        if (screenshotWorker !== worker) return
        stopScreenshotWorker(new Error('Screenshot worker failed'), true)
      }
      worker.addEventListener('error', handleWorkerError)
      worker.addEventListener('messageerror', handleWorkerError)

      screenshotWorker = worker
      return worker
    } catch (error) {
      screenshotWorkerAvailable = false
      throw error
    } finally {
      URL.revokeObjectURL(workerUrl)
    }
  }

  const encodeScreenshotInWorker = (worker, frame, width, height) => {
    if (worker !== screenshotWorker) {
      return Promise.reject(new Error('Screenshot worker is unavailable'))
    }
    const id = ++screenshotWorkerJobId

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        stopScreenshotWorker(new Error('Screenshot worker timed out'), true)
      }, SCREENSHOT_WORKER_TIMEOUT)
      screenshotWorkerJobs.set(id, { resolve, reject, timer })

      try {
        // Keep our frame reference for a fallback on worker failure.
        worker.postMessage({ id, frame, width, height })
      } catch (error) {
        screenshotWorkerJobs.delete(id)
        clearTimeout(timer)
        reject(error)
      }
    })
  }

  const encodeScreenshotOnMainThread = (source, width, height) => {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d', { alpha: false })
    if (!context) throw new Error('Canvas 2D is unavailable')
    context.drawImage(source, 0, 0, width, height)

    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob)
        else reject(new Error('PNG encode failed'))
      }, 'image/png')
    })
  }

  const encodeScreenshot = async (video) => {
    const width = video.videoWidth
    const height = video.videoHeight
    let frame

    try {
      const worker = getScreenshotWorker()
      if (!worker) return encodeScreenshotOnMainThread(video, width, height)

      if (typeof VideoFrame === 'function') {
        try {
          frame = new VideoFrame(video)
        } catch (_) {}
      }
      if (!frame) frame = await createImageBitmap(video)

      return await encodeScreenshotInWorker(worker, frame, width, height)
    } catch (_) {
      return encodeScreenshotOnMainThread(frame || video, width, height)
    } finally {
      // The main-thread fallback draws before its PNG promise is returned.
      frame?.close()
      releaseScreenshotWorker(true)
    }
  }

  const warmScreenshotWorker = () => {
    try {
      getScreenshotWorker()
    } catch (_) {}
  }

  const releaseScreenshotWorker = (force = false) => {
    if (!screenshotWorker || screenshotWorkerJobs.size > 0 || (!force && screenshotInFlight)) {
      return
    }
    screenshotWorker.terminate()
    screenshotWorker = null
  }

  const takeScreenshot = (player) => {
    const video = $('video', player)
    if (screenshotInFlight || !video || !video.videoWidth || !video.videoHeight) {
      return
    }

    screenshotInFlight = true
    const fileName = getScreenshotFileName()
    const blobPromise = encodeScreenshot(video).finally(() => {
      screenshotInFlight = false
    })

    // Start the clipboard write within the click's user gesture.
    try {
      navigator.clipboard
        .write([new ClipboardItem({ 'image/png': blobPromise })])
        .catch(() => {})
    } catch (_) {
      // Download still works when clipboard access is unavailable.
    }

    blobPromise.then((blob) => {
      const objectUrl = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = objectUrl
      link.download = fileName
      link.hidden = true

      try {
        ;(document.body || document.documentElement).appendChild(link)
        link.click()
      } finally {
        link.remove()
        setTimeout(() => URL.revokeObjectURL(objectUrl), 10000)
      }
    }).catch((error) => {
      console.warn('[Twitch Player Tweaks] Screenshot failed:', error)
    })
  }

  const createScreenshotButton = (theaterButton, player) => {
    // Clone to inherit Twitch's current button classes at runtime (kept fresh
    // by Twitch itself), but strip Twitch's behavioral hook so its own code
    // never targets our button as the theater button.
    const button = theaterButton.cloneNode(false)

    button.dataset.twitchPlayerTweaks = 'screenshot'
    button.setAttribute('aria-label', '截圖')
    button.removeAttribute('title')
    button.removeAttribute('aria-haspopup')
    button.removeAttribute('data-a-target')

    // Bare SVG + own CSS instead of Twitch's build-hashed wrapper classes,
    // which change on every redeploy.
    const createSvgElement = (tag, attributes = {}) => {
      const node = typeof document.createElementNS === 'function'
        ? document.createElementNS(SVG_NS, tag)
        : document.createElement(tag)
      for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value)
      return node
    }
    const icon = createSvgElement('svg', {
      width: '24',
      height: '24',
      viewBox: '0 0 24 24',
      focusable: 'false',
      'aria-hidden': 'true',
      role: 'presentation',
    })
    icon.appendChild(createSvgElement('path', {
      d: 'M9 4 7.5 6H5a3 3 0 0 0-3 3v8a3 3 0 0 0 3 3h14a3 3 0 0 0 3-3V9a3 3 0 0 0-3-3h-2.5L15 4H9Zm3 4a5 5 0 1 1 0 10a5 5 0 0 1 0-10Zm0 2a3 3 0 1 0 0 6a3 3 0 0 0 0-6Z',
    }))
    button.appendChild(icon)

    button.addEventListener('click', () => takeScreenshot(player))
    button.addEventListener('mouseenter', () => {
      warmScreenshotWorker()
      showTooltip(player, button, '截圖')
    })
    button.addEventListener('mouseleave', () => {
      releaseScreenshotWorker()
      scheduleHideTooltip(player)
    })
    button.addEventListener('focus', () => {
      warmScreenshotWorker()
      showTooltip(player, button, '截圖')
    })
    button.addEventListener('blur', () => {
      releaseScreenshotWorker()
      hideTooltip(player)
    })

    return button
  }

  const ensureScreenshotButtons = (player) => {
    const state = playerStates.get(player)
    if (
      state?.screenshotSlot?.isConnected &&
      state.theaterButton?.isConnected &&
      state.screenshotSlot.parentElement ===
        state.theaterButton.parentElement?.parentElement?.parentElement &&
      player.contains(state.screenshotSlot)
    ) {
      return
    }

    for (const theaterButton of $$(THEATER_BUTTON_SELECTOR, player)) {
      const theaterButtonWrapper = theaterButton.parentElement
      const theaterSlot = theaterButtonWrapper?.parentElement
      const controls = theaterSlot?.parentElement

      if (!theaterButtonWrapper || !theaterSlot || !controls) continue

      const existingSlot = controls.querySelector(
        ':scope > [data-twitch-player-tweaks-slot="screenshot"]'
      )
      if (existingSlot) {
        if (state) {
          state.screenshotSlot = existingSlot
          state.theaterButton = theaterButton
        }
        continue
      }

      const screenshotSlot = theaterSlot.cloneNode(false)
      const screenshotButtonWrapper = theaterButtonWrapper.cloneNode(false)
      const screenshotButton = createScreenshotButton(theaterButton, player)

      screenshotSlot.removeAttribute('data-a-target')
      screenshotButtonWrapper.removeAttribute('data-a-target')
      screenshotSlot.dataset.twitchPlayerTweaksSlot = 'screenshot'

      screenshotButtonWrapper.appendChild(screenshotButton)
      screenshotSlot.appendChild(screenshotButtonWrapper)
      controls.insertBefore(screenshotSlot, theaterSlot)
      if (state) {
        state.screenshotSlot = screenshotSlot
        state.theaterButton = theaterButton
      }
    }
  }

  const refresh = () => {
    const currentVideos = new Set()
    for (const player of $$(PLAYER_SELECTOR)) {
      ensurePlayerState(player)
      ensureScreenshotButtons(player)
      const video = $('video', player)
      if (video) currentVideos.add(video)
    }
    for (const video of activeVolumeVideos) {
      if (currentVideos.has(video)) continue
      const graph = volumeSources.get(video)
      graph.source.disconnect()
      graph.gain?.disconnect()
      graph.connected = false
      activeVolumeVideos.delete(video)
      pendingVolumeVideos.delete(video)
    }
    for (const video of pendingVolumeVideos) {
      if (!video.isConnected) pendingVolumeVideos.delete(video)
    }
    if (
      activeVolumeVideos.size === 0 &&
      volumeAudioContext?.state === 'running' &&
      typeof volumeAudioContext.suspend === 'function'
    ) {
      Promise.resolve(volumeAudioContext.suspend()).catch(() => {})
    }
  }

  // Throttle to ~4/s instead of per-frame, and let the cheap,
  // idempotent refresh() do the selector matching once — rather than running a
  // deep querySelector on every added node during Twitch's constant DOM churn.
  const REFRESH_INTERVAL = 250
  let refreshTimer = 0
  let lastRefresh = 0

  const scheduleRefresh = () => {
    if (refreshTimer) return

    const wait = Math.max(0, REFRESH_INTERVAL - (Date.now() - lastRefresh))
    refreshTimer = setTimeout(() => {
      refreshTimer = 0
      lastRefresh = Date.now()
      refresh()
    }, wait)
  }

  const OBSERVER_IGNORED_SELECTOR =
    '.stream-chat, .video-chat, .twitch-player-tweaks-volume-bar, .twitch-player-tweaks-tooltip, .ttc-watch-toast-region, .ttc-tooltip'

  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      if (!mutation.addedNodes.length && !mutation.removedNodes?.length) continue
      const target =
        mutation.target?.nodeType === 1
          ? mutation.target
          : mutation.target?.parentElement
      if (target?.closest?.(OBSERVER_IGNORED_SELECTOR)) continue
      scheduleRefresh()
      return
    }
  })

  refresh()

  window.addEventListener?.('popstate', scheduleRefresh)

  observer.observe(document.body, {
    childList: true,
    subtree: true,
  })
})()
