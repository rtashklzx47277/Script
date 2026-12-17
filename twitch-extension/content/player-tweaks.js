// Twitch Tweaks Extension — Player Tweaks (MAIN world)
// Adapted from TwitchPlayerTweaks.user.js for MV3 extension runtime.

(() => {
  'use strict'

  if (window.__twitchTweaksExtPlayer) return
  window.__twitchTweaksExtPlayer = true

  const ext = window.__twitchTweaksExt || null

  // You can choose your ideal VOD broadcast date format by changing VOD_CLOCK_FORMAT below.
  const VOD_CLOCK_FORMAT = 1
  /*
    1: 2022/10/31 06:37:10 (default)
    2: 10/31/2022 06:37:10
    3: 31/10/2022 06:37:10
    4: Mon 31/10/2022 06:37:10
    5: Monday 31/10/2022 06:37:10
    6: Monday 31 October 2022 06:37:10
  */

  const PLAYER_SELECTOR = '[data-a-target="video-player"]'
  // Prefer Twitch's data-a-target test hook (locale-independent), but keep
  // the aria-label fallbacks — player builds exist where the hook is absent
  // and matching nothing means the screenshot button never appears.
  const THEATER_BUTTON_SELECTOR = [
    'button[data-a-target="player-theatre-mode-button"]',
    'button[aria-label^="劇院模式"]',
    'button[aria-label^="離開劇院模式"]',
    'button[aria-label^="Theater Mode"]',
    'button[aria-label^="Theatre Mode"]',
    'button[aria-label^="Exit Theater Mode"]',
    'button[aria-label^="Exit Theatre Mode"]',
  ].join(', ')
  const SETTINGS_BUTTON_SELECTOR = [
    'button[data-a-target="player-settings-button"]',
    'button[aria-label^="設定"]',
    'button[aria-label^="Settings"]',
  ].join(', ')
  const FULLSCREEN_BUTTON_SELECTOR = [
    'button[data-a-target="player-fullscreen-button"]',
    'button[aria-label^="全螢幕"]',
    'button[aria-label^="退出全螢幕"]',
    'button[aria-label^="離開全螢幕"]',
    'button[aria-label^="Fullscreen"]',
    'button[aria-label^="Exit Fullscreen"]',
  ].join(', ')
  const LIVE_INDICATOR_SELECTOR = [
    '[data-a-target="player-overlay-live-indicator"]',
    '[data-a-target="player-live-indicator"]',
    '.live-indicator',
    '.live-indicator-container',
    '.tw-channel-status-text-indicator',
  ].join(', ')
  const VOLUME_SLIDER_SELECTOR =
    'input[data-a-target="player-volume-slider"]'
  const VOD_SEEKBAR_TIME_SELECTOR =
    '[data-a-target="player-seekbar-current-time"]'
  const VOD_SEEKBAR_DURATION_SELECTOR =
    '[data-a-target="player-seekbar-duration"]'
  const NON_CHANNEL_SEGMENTS = new Set([
    'directory', 'following', 'subscriptions', 'inventory', 'drops', 'wallet',
    'settings', 'search', 'videos', 'downloads', 'jobs', 'turbo', 'p',
    'moderator', 'popout', 'u', 'team', 'communities', 'clips',
  ])
  const LEFT_CONTROLS_SELECTOR = '.player-controls__left-control-group'

  const VOLUME_STEP = 0.05
  const MAX_VOLUME_GAIN = 3
  const VOLUME_BAR_DURATION = 3000
  const TOOLTIP_VERTICAL_GAP = 10
  const SCREENSHOT_WORKER_TIMEOUT = 15000
  const LIVE_CATCHUP_TARGET_BUFFER = 1.0
  const LIVE_CATCHUP_RATE = 1.5

  const getExtConfig = () => {
    const raw = ext?.getConfig?.()
    if (!raw || typeof raw !== 'object') {
      return {
        playerEnabled: true,
        hideClipAndExtensions: true,
        wheelVolumeEnabled: true,
        maxVolumeGain: MAX_VOLUME_GAIN,
        screenshotEnabled: true,
        screenshotUseSubfolder: true,
        screenshotSubfolder: 'ScreenShot',
        liveCatchupEnabled: true,
        liveCatchupRate: LIVE_CATCHUP_RATE,
        liveCatchupTargetBuffer: LIVE_CATCHUP_TARGET_BUFFER,
        vodClockEnabled: true,
        vodClockFormat: VOD_CLOCK_FORMAT,
      }
    }
    return raw
  }

  const syncHideExtrasAttr = () => {
    const cfg = getExtConfig()
    if (document.documentElement) {
      document.documentElement.dataset.twtHideExtras =
        cfg.playerEnabled && cfg.hideClipAndExtensions ? 'true' : 'false'
    }
  }
  const LIVE_CATCHUP_INTERVAL = 250
  const LIVE_TOOLTIP_REFRESH_MS = 500
  const LIVE_ICON_PATH =
    'M12 8a4 4 0 1 0 0 8a4 4 0 0 0 0-8Zm0 2a2 2 0 1 1 0 4a2 2 0 0 1 0-4ZM6.34 6.34a8 8 0 0 0 0 11.32l1.42-1.42a6 6 0 0 1 0-8.48L6.34 6.34Zm11.32 0l-1.42 1.42a6 6 0 0 1 0 8.48l1.42 1.42a8 8 0 0 0 0-11.32Z'
  const GQL_URL = 'https://gql.twitch.tv/gql'
  const GQL_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko'
  const GQL_TIMEOUT_MS = 8000
  const GQL_RETRY_COOLDOWN_MS = 30000
  const MAX_VOD_START_CACHE = 50
  const WEEK_SHORT_FORMAT = new Intl.DateTimeFormat('en-US', { weekday: 'short' })
  const WEEK_FULL_FORMAT = new Intl.DateTimeFormat('en-US', { weekday: 'long' })
  const MONTH_FULL_FORMAT = new Intl.DateTimeFormat('en-US', { month: 'long' })

  const SVG_NS = 'http://www.w3.org/2000/svg'
  const playerStates = new WeakMap()
  const playerInstanceCache = new WeakMap()
  const boundTooltips = new WeakSet()
  const activeVodClockPlayers = new Set()
  const activeLiveCatchupPlayers = new Set()
  const lockedCatchupVideos = new WeakSet()
  let playbackRateHookInstalled = false
  let allowPlaybackRateChange = false
  let nativePlaybackRateSetter = null
  let nativePlaybackRateGetter = null
  const vodStartCache = new Map()
  const vodStartRequests = new Map()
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
    styleElement.id = 'twt-player-tweaks-style'
    styleElement.textContent = css
    ;(document.head || document.documentElement).appendChild(styleElement)
  }

  syncHideExtrasAttr()

  addStyle(`
    :root[data-twt-hide-extras="true"] button[data-a-target="player-clip-button"],
    :root[data-twt-hide-extras="true"] button[aria-label^="剪輯"],
    :root[data-twt-hide-extras="true"] button[aria-label^="Clip"] {
      display: none !important;
    }

    :root[data-twt-hide-extras="true"] .extensions-video-overlay-size-container,
    :root[data-twt-hide-extras="true"] .extensions-dock__layout,
    :root[data-twt-hide-extras="true"] .extensions-notifications,
    :root[data-twt-hide-extras="true"] .extensions-popover {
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

    button[data-twitch-player-tweaks="screenshot"],
    button[data-twitch-player-tweaks="live-catchup"] {
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }

    button[data-twitch-player-tweaks="screenshot"] svg,
    button[data-twitch-player-tweaks="live-catchup"] svg {
      fill: currentColor;
    }

    button[data-twitch-player-tweaks="live-catchup"][aria-pressed="true"] {
      color: #bf94ff;
    }

    [data-twitch-player-tweaks-slot="live-catchup"][hidden] {
      display: none !important;
    }

    @media (forced-colors: active) {
      button[data-twitch-player-tweaks="live-catchup"][aria-pressed="true"] {
        color: Highlight;
      }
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

    .twitch-player-tweaks-vod-clock {
      margin-left: 0.6em !important;
      margin-right: auto !important;
      color: #fff;
      font-size: 13px;
      font-weight: 400;
      line-height: 1.5;
      white-space: nowrap !important;
      font-variant-numeric: tabular-nums;
      user-select: text;
    }

    .player-controls__left-control-group > .twitch-player-tweaks-vod-clock {
      margin-right: 0 !important;
    }

    :has(> [data-a-target="player-seekbar-current-time"] + .twitch-player-tweaks-vod-clock) {
      display: flex;
      align-items: center;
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

  const bindTooltipHover = (player, tooltip) => {
    if (!tooltip || boundTooltips.has(tooltip)) return
    boundTooltips.add(tooltip)
    tooltip.addEventListener('mouseenter', () => {
      const state = playerStates.get(player)
      if (!state) return
      clearTimeout(state.tooltipHideTimer)
      state.tooltipHideTimer = 0
    })
    tooltip.addEventListener('mouseleave', () => {
      scheduleHideTooltip(player)
    })
  }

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

    bindTooltipHover(player, tooltip)
    return tooltip
  }

  const ensurePlayerState = (player) => {
    let state = playerStates.get(player)

    if (!state) {
      const tooltip = getTooltip(player)
      state = {
        volumeBar: getVolumeBar(player),
        volumeBarTimer: 0,
        persistentBarText: '',
        tooltip,
        tooltipFrame: 0,
        tooltipHideTimer: 0,
        tooltipRefreshTimer: 0,
        tooltipButton: null,
        liveButtonHovered: false,
        liveCatchupTimer: 0,
        liveCatchupVideo: null,
        liveCatchupPreviousRate: null,
        settingsSlot: null,
        liveSlot: null,
        liveButton: null,
        vodClock: null,
        vodClockTimeEl: null,
        vodClockObserver: null,
        vodClockVideo: null,
        vodClockVideoHandler: null,
        vodClockId: null,
        vodClockStartMs: null,
        vodClockLastKey: '',
      }

      player.addEventListener(
        'wheel',
        (event) => changeVolume(event, player),
        {
          capture: true,
          passive: false,
        }
      )
      player.addEventListener('pointerdown', event => {
        const cfg = getExtConfig()
        if (!cfg.playerEnabled || !cfg.wheelVolumeEnabled) return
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
      const syncLiveButton = () => {
        const owner = video.closest(PLAYER_SELECTOR)
        if (video.isConnected && owner && $('video', owner) === video) {
          ensureLiveCatchupButton(owner)
        }
      }
      const stopOnPauseOrEnd = () => {
        const owner = video.closest(PLAYER_SELECTOR)
        if (!owner) return
        if (playerStates.get(owner)?.liveCatchupTimer) {
          stopLiveCatchup(owner, '', true)
        }
        if (video.ended) ensureLiveCatchupButton(owner)
      }
      const stopOnWaiting = () => {
        const owner = video.closest(PLAYER_SELECTOR)
        if (!owner || !playerStates.get(owner)?.liveCatchupTimer) return
        const bufferHealth = getLiveBufferHealth(owner)
        const targetBuffer = getExtConfig().liveCatchupTargetBuffer
        if (!Number.isFinite(bufferHealth) || bufferHealth <= targetBuffer) {
          stopLiveCatchup(owner, '最低延遲', true)
        }
      }
      for (const name of ['volumechange', 'loadedmetadata', 'playing']) video.addEventListener(name, sync)
      for (const name of ['loadedmetadata', 'playing', 'canplay', 'durationchange']) video.addEventListener(name, syncLiveButton)
      for (const name of ['pause', 'ended']) video.addEventListener(name, stopOnPauseOrEnd)
      video.addEventListener('waiting', stopOnWaiting)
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
    if (!video || failedVolumeVideos.has(video)) return
    const cfg = getExtConfig()
    let graph = volumeSources.get(video)
    if (!cfg.playerEnabled || !cfg.wheelVolumeEnabled) {
      if (graph?.connected && graph.gain && graph.gain.gain.value !== 1) {
        graph.gain.gain.value = 1
      }
      return
    }
    if (!volumeGainEnabled) return
    const AudioContextClass = window.AudioContext || window.webkitAudioContext
    if (!AudioContextClass) return
    if (graph?.connected && volumeAudioContext?.state === 'running') {
      const targetGain = cfg.maxVolumeGain * clamp(video.volume, 0, 1)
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
      // Match YouTube: native volume v multiplied by configured gain.
      if (graph.gain) graph.gain.gain.value = cfg.maxVolumeGain * clamp(video.volume, 0, 1)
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

  const showStatusBar = (player, text, duration = VOLUME_BAR_DURATION) => {
    const state = ensurePlayerState(player)

    clearTimeout(state.volumeBarTimer)

    state.volumeBar.textContent = text
    state.volumeBar.dataset.visible = 'true'

    state.volumeBarTimer = setTimeout(() => {
      state.volumeBarTimer = 0
      if (state.persistentBarText) {
        state.volumeBar.textContent = state.persistentBarText
        state.volumeBar.dataset.visible = 'true'
      } else {
        state.volumeBar.dataset.visible = 'false'
      }
    }, duration)
  }

  const showPersistentStatusBar = (player, text) => {
    const state = ensurePlayerState(player)
    clearTimeout(state.volumeBarTimer)
    state.volumeBarTimer = 0
    state.persistentBarText = text
    state.volumeBar.textContent = text
    state.volumeBar.dataset.visible = 'true'
  }

  const hidePersistentStatusBar = (player) => {
    const state = playerStates.get(player)
    if (!state || !state.persistentBarText) return
    state.persistentBarText = ''
    if (!state.volumeBarTimer && state.volumeBar) state.volumeBar.dataset.visible = 'false'
  }

  const showVolumeBar = (player, volume) => {
    showStatusBar(player, `${Math.round(volume * 100)}`)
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
    const cfg = getExtConfig()
    if (!cfg.playerEnabled || !cfg.wheelVolumeEnabled) return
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

  const positionTooltipElement = (player, button, tooltip) => {
    if (button.isConnected === false || tooltip.dataset.visible !== 'true') return
    const playerRect = player.getBoundingClientRect()
    const buttonRect = button.getBoundingClientRect()
    const tooltipRect = tooltip.getBoundingClientRect()
    const halfWidth = tooltipRect.width / 2
    const rawLeft = buttonRect.left - playerRect.left + buttonRect.width / 2
    const minLeft = halfWidth + 8
    const maxLeft = Math.max(minLeft, playerRect.width - halfWidth - 8)
    const left = playerRect.width > 0 && tooltipRect.width > 0
      ? clamp(rawLeft, minLeft, maxLeft)
      : rawLeft

    tooltip.style.left = `${left}px`
    tooltip.style.top =
      `${buttonRect.top - playerRect.top - tooltipRect.height - TOOLTIP_VERTICAL_GAP}px`
  }

  const showTooltip = (player, button, textOrGetter, { poll = false } = {}) => {
    const state = ensurePlayerState(player)
    clearTimeout(state.tooltipHideTimer)
    state.tooltipHideTimer = 0
    if (state.tooltipRefreshTimer) {
      clearInterval(state.tooltipRefreshTimer)
      state.tooltipRefreshTimer = 0
    }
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

    const resolveText = typeof textOrGetter === 'function' ? textOrGetter : () => textOrGetter
    state.tooltip.textContent = resolveText()
    state.tooltip.dataset.visible = 'true'

    state.tooltipFrame = requestAnimationFrame(() => {
      state.tooltipFrame = 0
      positionTooltipElement(player, button, state.tooltip)
    })

    if (poll && typeof textOrGetter === 'function') {
      state.tooltipRefreshTimer = setInterval(() => {
        if (
          state.tooltipButton !== button ||
          state.tooltip.dataset.visible !== 'true' ||
          button.isConnected === false
        ) {
          clearInterval(state.tooltipRefreshTimer)
          state.tooltipRefreshTimer = 0
          return
        }
        if (typeof document !== 'undefined' && document.hidden) return
        const nextText = resolveText()
        if (state.tooltip.textContent !== nextText) {
          state.tooltip.textContent = nextText
          positionTooltipElement(player, button, state.tooltip)
        }
      }, LIVE_TOOLTIP_REFRESH_MS)
    }
  }

  const hideTooltip = (player) => {
    const state = playerStates.get(player)
    if (!state) {
      if (openTooltipPlayer === player) openTooltipPlayer = null
      return
    }
    clearTimeout(state.tooltipHideTimer)
    state.tooltipHideTimer = 0
    if (state.tooltipRefreshTimer) {
      clearInterval(state.tooltipRefreshTimer)
      state.tooltipRefreshTimer = 0
    }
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

    blobPromise.then(async (blob) => {
      const cfg = getExtConfig()
      if (
        cfg.screenshotUseSubfolder &&
        cfg.screenshotSubfolder &&
        typeof ext?.prepareScreenshotDownload === 'function'
      ) {
        try {
          await ext.prepareScreenshotDownload(fileName, cfg.screenshotSubfolder)
        } catch (_) {}
      }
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

  const createSvgElement = (tag, attributes = {}) => {
    const node = typeof document.createElementNS === 'function'
      ? document.createElementNS(SVG_NS, tag)
      : document.createElement(tag)
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value)
    return node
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
    const cfg = getExtConfig()
    const state = playerStates.get(player)
    if (!cfg.playerEnabled || !cfg.screenshotEnabled) {
      if (state?.tooltipButton && state.tooltipButton === state.screenshotButton) {
        hideTooltip(player)
      }
      state?.screenshotSlot?.remove()
      if (state) {
        state.screenshotSlot = null
        state.screenshotButton = null
      }
      for (const slot of $$('[data-twitch-player-tweaks-slot="screenshot"]', player)) {
        slot.remove()
      }
      return
    }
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
        state.screenshotButton = screenshotButton
        state.theaterButton = theaterButton
      }
    }
  }

  const getReactFiber = (node) => {
    if (!node || typeof node !== 'object') return null
    for (const key of Object.keys(node)) {
      if (key.startsWith('__reactFiber$') || key.startsWith('__reactInternalInstance$')) {
        return node[key]
      }
    }
    return null
  }

  const unwrapTwitchPlayerCandidate = (cand) => {
    if (!cand || typeof cand !== 'object' || cand.nodeType || cand.window === cand) return cand
    const inner = cand.playerInstance
    if (inner && typeof inner === 'object' && !inner.nodeType && inner.window !== inner) {
      return inner
    }
    return cand
  }

  const isTwitchPlayerInstance = (raw) => {
    const cand = unwrapTwitchPlayerCandidate(raw)
    return Boolean(
      cand && typeof cand === 'object' && !cand.nodeType && cand.window !== cand && (
        typeof cand.getLiveLatency === 'function' ||
        typeof cand.core?.getLiveLatency === 'function' ||
        typeof cand.getPlaybackStats === 'function' ||
        typeof cand.core?.getPlaybackStats === 'function' ||
        typeof cand.getStats === 'function' ||
        typeof cand.core?.getStats === 'function' ||
        typeof cand.core?.state?.liveLatency === 'number'
      )
    )
  }

  const extractPlayerCandidateFromFiber = (fiber) => {
    if (!fiber || typeof fiber !== 'object') return null
    for (const cand of [
      fiber.memoizedProps?.mediaPlayerInstance,
      fiber.memoizedProps?.player,
      fiber.memoizedProps?.value?.mediaPlayerInstance,
      fiber.memoizedProps?.value?.player,
      fiber.stateNode,
      fiber.stateNode?.player,
      fiber.stateNode?.mediaPlayerInstance,
      fiber.stateNode?.props?.mediaPlayerInstance,
      fiber.stateNode?.props?.player,
    ]) {
      if (isTwitchPlayerInstance(cand)) return unwrapTwitchPlayerCandidate(cand)
    }
    for (let hook = fiber.memoizedState, h = 0; hook && h < 12; hook = hook.next, h++) {
      const val = hook.memoizedState
      for (const cand of [val, val?.current, val?.player, val?.mediaPlayerInstance]) {
        if (isTwitchPlayerInstance(cand)) return unwrapTwitchPlayerCandidate(cand)
      }
    }
    return null
  }

  const isCachedPlayerInstanceValid = (playerEl, cached) => {
    if (!cached || !isTwitchPlayerInstance(cached)) return false
    const domVideo = $('video', playerEl)
    if (domVideo) {
      try {
        const surfaceVideo = cached.core?.renderSurface?.video?.element?.()
        if (surfaceVideo && surfaceVideo !== domVideo) return false
      } catch (_) {}
    }
    return true
  }

  const findTwitchPlayerInstance = (playerEl) => {
    if (!playerEl) return null
    const cached = playerInstanceCache.get(playerEl)
    if (cached) {
      if (isCachedPlayerInstanceValid(playerEl, cached)) return unwrapTwitchPlayerCandidate(cached)
      playerInstanceCache.delete(playerEl)
    }
    const seeds = [...new Set([
      playerEl,
      $('video', playerEl),
      playerEl.closest?.('[data-a-player-state]'),
      playerEl.closest?.('.video-player'),
      playerEl.closest?.('.persistent-player'),
    ].filter(Boolean))]
    for (const seed of seeds) {
      const startFiber = getReactFiber(seed)
      if (!startFiber) continue
      let up = startFiber
      for (let step = 0; step < 100 && up; step++, up = up.return) {
        const hit = extractPlayerCandidateFromFiber(up)
        if (hit) {
          playerInstanceCache.set(playerEl, hit)
          return hit
        }
      }
      const queue = [startFiber]
      const visited = new Set([startFiber])
      for (let i = 0; i < queue.length && queue.length < 200; i++) {
        const cur = queue[i]
        const hit = extractPlayerCandidateFromFiber(cur)
        if (hit) {
          playerInstanceCache.set(playerEl, hit)
          return hit
        }
        for (const next of [cur.child, cur.sibling]) {
          if (next && !visited.has(next)) {
            visited.add(next)
            queue.push(next)
          }
        }
      }
    }
    return null
  }

  const getLiveVideo = (playerEl) => {
    if (!playerEl) return null
    const video = $('video', playerEl)
    if (video) return video
    try {
      const fromPlayer = findTwitchPlayerInstance(playerEl)?.core?.renderSurface?.video?.element?.()
      if (fromPlayer) return fromPlayer
    } catch (_) {}
    return null
  }

  const extractLatencyFromPlayer = (player) => {
    if (!player) return null
    let raw = player.core?.state?.liveLatency
    if (!(Number.isFinite(raw) && raw > 0)) {
      raw = null
      try {
        if (typeof player.getLiveLatency === 'function') raw = player.getLiveLatency()
        else if (typeof player.core?.getLiveLatency === 'function') raw = player.core.getLiveLatency()
      } catch (_) {}
    }
    if (!Number.isFinite(raw)) {
      try {
        const stats = typeof player.getPlaybackStats === 'function'
          ? player.getPlaybackStats()
          : (typeof player.core?.getPlaybackStats === 'function' ? player.core.getPlaybackStats() : null)
        raw = stats?.hlsLatencyBroadcaster ?? stats?.liveLatency
      } catch (_) {}
    }
    if (!Number.isFinite(raw)) {
      try {
        const stats = typeof player.getStats === 'function'
          ? player.getStats()
          : (typeof player.core?.getStats === 'function' ? player.core.getStats() : null)
        raw = stats?.hlsLatencyBroadcaster ?? stats?.liveLatency
      } catch (_) {}
    }
    return Number.isFinite(raw) && raw >= 0 && raw < 3600 ? raw : null
  }

  const readStreamLatencySeconds = (playerEl) => {
    if (!playerEl) return null
    const video = getLiveVideo(playerEl)
    if (video?.ended) return null
    const hadCached = playerInstanceCache.has(playerEl)
    const latency = extractLatencyFromPlayer(findTwitchPlayerInstance(playerEl))
    if (latency !== null) return latency
    if (hadCached) {
      playerInstanceCache.delete(playerEl)
      return extractLatencyFromPlayer(findTwitchPlayerInstance(playerEl))
    }
    return null
  }

  const formatStreamDelay = (seconds) => {
    if (!Number.isFinite(seconds) || seconds < 0) return ''
    if (seconds < 60) return `${seconds.toFixed(1)}s`
    const mins = Math.floor(seconds / 60)
    const secs = Math.floor(seconds % 60)
    return `${mins}m ${secs}s`
  }

  const isClipUrl = (rawUrl = location.href) => {
    try {
      const url = new URL(rawUrl, location.origin)
      return url.hostname === 'clips.twitch.tv' || /\/clip\//i.test(url.pathname)
    } catch (_) {}
    return false
  }

  const isLiveChannelUrl = (rawUrl = location.href) => {
    try {
      const url = new URL(rawUrl, location.origin)
      const parts = url.pathname.split('/').filter(Boolean)
      return (
        parts.length === 1 &&
        /^[a-z0-9_]{2,32}$/i.test(parts[0]) &&
        !NON_CHANNEL_SEGMENTS.has(parts[0].toLowerCase())
      )
    } catch (_) {}
    return false
  }

  const ensurePlaybackRateHook = () => {
    if (playbackRateHookInstalled) return
    const videoProto = typeof HTMLVideoElement !== 'undefined' ? HTMLVideoElement.prototype : null
    const mediaProto = typeof HTMLMediaElement !== 'undefined' ? HTMLMediaElement.prototype : null
    const targetProto = (videoProto && Object.getOwnPropertyDescriptor(videoProto, 'playbackRate')?.set)
      ? videoProto
      : (mediaProto && Object.getOwnPropertyDescriptor(mediaProto, 'playbackRate')?.set ? mediaProto : null)
    if (!targetProto) return
    const desc = Object.getOwnPropertyDescriptor(targetProto, 'playbackRate')
    if (!desc?.set || !desc?.get) return
    nativePlaybackRateSetter = desc.set
    nativePlaybackRateGetter = desc.get
    try {
      Object.defineProperty(targetProto, 'playbackRate', {
        configurable: true,
        enumerable: desc.enumerable ?? true,
        get: nativePlaybackRateGetter,
        set(rate) {
          if (allowPlaybackRateChange || !lockedCatchupVideos.has(this)) {
            return nativePlaybackRateSetter.call(this, rate)
          }
          return rate
        },
      })
      playbackRateHookInstalled = true
    } catch (_) {}
  }

  const applyVideoPlaybackRate = (video, rate) => {
    if (!video || !Number.isFinite(rate)) return
    if (playbackRateHookInstalled && nativePlaybackRateSetter) {
      const ownDesc = Object.getOwnPropertyDescriptor(video, 'playbackRate')
      if (ownDesc?.configurable) {
        try {
          delete video.playbackRate
        } catch (_) {}
      }
      allowPlaybackRateChange = true
      try {
        nativePlaybackRateSetter.call(video, rate)
      } catch (_) {
        video.playbackRate = rate
      } finally {
        allowPlaybackRateChange = false
      }
      return
    }
    video.playbackRate = rate
  }

  const readInstanceIsLive = (instance) => {
    const isLiveFn = typeof instance?.isLive === 'function'
      ? () => instance.isLive()
      : (typeof instance?.core?.isLive === 'function' ? () => instance.core.isLive() : null)
    if (!isLiveFn) return null
    try {
      return Boolean(isLiveFn())
    } catch (_) {
      return null
    }
  }

  const isLivePlayer = (player, vodId = getVodIdFromUrl(location.href)) => {
    if (!player || vodId || isClipUrl()) return false
    const video = getLiveVideo(player)
    if (!video || video.ended) return false
    if (video.duration === Infinity || $(LIVE_INDICATOR_SELECTOR, player)) return true
    if (playerInstanceCache.has(player)) {
      const cached = playerInstanceCache.get(player)
      if (!isCachedPlayerInstanceValid(player, cached)) {
        playerInstanceCache.delete(player)
      } else {
        const cachedLive = readInstanceIsLive(cached)
        if (cachedLive === true) return true
        if (cachedLive === false) {
          playerInstanceCache.delete(player)
          const fresh = findTwitchPlayerInstance(player)
          const freshLive = readInstanceIsLive(fresh)
          if (freshLive !== null) return freshLive
        }
      }
    }
    if (
      isLiveChannelUrl() &&
      !$(VOD_SEEKBAR_DURATION_SELECTOR, player) &&
      (
        video.buffered?.length > 0 ||
        video.readyState >= 1 ||
        Boolean($(SETTINGS_BUTTON_SELECTOR, player)) ||
        Boolean($(THEATER_BUTTON_SELECTOR, player)) ||
        Boolean($(FULLSCREEN_BUTTON_SELECTOR, player))
      )
    ) {
      return true
    }
    if (readStreamLatencySeconds(player) !== null) return true
    const instance = findTwitchPlayerInstance(player)
    const instanceLive = readInstanceIsLive(instance)
    if (instanceLive !== null) return instanceLive
    return false
  }

  const getLiveBufferHealth = (player) => {
    const video = getLiveVideo(player)
    const buffered = video?.buffered
    if (!buffered?.length || !Number.isFinite(video.currentTime)) return null
    const currentTime = video.currentTime
    for (let index = buffered.length - 1; index >= 0; index--) {
      const start = buffered.start(index)
      const end = buffered.end(index)
      if (start <= currentTime && currentTime <= end) {
        return Math.max(0, end - currentTime)
      }
    }
    const lastEnd = buffered.end(buffered.length - 1)
    if (Number.isFinite(lastEnd) && lastEnd >= currentTime) {
      return Math.max(0, lastEnd - currentTime)
    }
    return null
  }

  const getPlaybackRate = (player) => {
    const videoRate = Number(getLiveVideo(player)?.playbackRate)
    if (Number.isFinite(videoRate) && videoRate > 0) return videoRate
    const instance = findTwitchPlayerInstance(player)
    const instanceRate = Number(instance?.getPlaybackRate?.() ?? instance?.core?.getPlaybackRate?.())
    return Number.isFinite(instanceRate) && instanceRate > 0 ? instanceRate : 1
  }

  const setPlaybackRate = (player, rate) => {
    if (!Number.isFinite(rate)) return
    const video = getLiveVideo(player)
    if (video) applyVideoPlaybackRate(video, rate)
  }

  const restorePlaybackRate = (player, rate, videoOverride = null) => {
    const catchupRate = getExtConfig().liveCatchupRate
    const safeRate = Number.isFinite(rate) && rate !== catchupRate && rate !== LIVE_CATCHUP_RATE ? rate : 1
    const video = videoOverride || getLiveVideo(player)
    if (video) applyVideoPlaybackRate(video, safeRate)
  }

  const getLiveTooltipText = (player) => {
    const state = playerStates.get(player)
    const base = state?.liveCatchupTimer ? '停止追直播' : '最低延遲'
    const seconds = readStreamLatencySeconds(player)
    const delayLabel = seconds !== null ? formatStreamDelay(seconds) : ''
    return delayLabel ? `${base}（${delayLabel}）` : base
  }

  const refreshLiveTooltipIfOpen = (player, state) => {
    if (
      state?.tooltipButton === state?.liveButton &&
      state?.tooltip?.dataset?.visible === 'true'
    ) {
      const nextText = getLiveTooltipText(player)
      if (state.tooltip.textContent !== nextText) {
        state.tooltip.textContent = nextText
        positionTooltipElement(player, state.liveButton, state.tooltip)
      }
    }
  }

  const stopLiveCatchup = (player, message = '', restoreRate = true) => {
    const state = playerStates.get(player)
    if (!state) return
    if (state.liveCatchupTimer) {
      clearInterval(state.liveCatchupTimer)
      state.liveCatchupTimer = 0
    }
    activeLiveCatchupPlayers.delete(player)
    const trackedVideo = state.liveCatchupVideo
    const currentVideo = getLiveVideo(player)
    if (trackedVideo) lockedCatchupVideos.delete(trackedVideo)
    if (currentVideo) lockedCatchupVideos.delete(currentVideo)
    if (restoreRate && Number.isFinite(state.liveCatchupPreviousRate)) {
      if (trackedVideo) restorePlaybackRate(player, state.liveCatchupPreviousRate, trackedVideo)
      if (currentVideo && currentVideo !== trackedVideo) {
        restorePlaybackRate(player, state.liveCatchupPreviousRate, currentVideo)
      }
    }
    state.liveCatchupVideo = null
    state.liveCatchupPreviousRate = null
    state.liveButton?.setAttribute('aria-pressed', 'false')
    hidePersistentStatusBar(player)
    if (message) showStatusBar(player, message)
    refreshLiveTooltipIfOpen(player, state)
  }

  const runLiveCatchupStep = (player) => {
    const cfg = getExtConfig()
    if (!cfg.playerEnabled || !cfg.liveCatchupEnabled) {
      stopLiveCatchup(player, '', true)
      return
    }
    const state = playerStates.get(player)
    const video = getLiveVideo(player)
    if (!player?.isConnected || !isLivePlayer(player) || !video || video.paused || video.ended) {
      stopLiveCatchup(player, '', true)
      return
    }
    if (state && state.liveCatchupVideo !== video) {
      if (state.liveCatchupVideo) {
        lockedCatchupVideos.delete(state.liveCatchupVideo)
        applyVideoPlaybackRate(state.liveCatchupVideo, 1)
      }
      state.liveCatchupVideo = video
      lockedCatchupVideos.add(video)
    }
    const bufferHealth = getLiveBufferHealth(player)
    if (!Number.isFinite(bufferHealth)) return
    if (bufferHealth <= cfg.liveCatchupTargetBuffer) {
      stopLiveCatchup(player, '最低延遲', true)
      return
    }
    if (Number(video.playbackRate) !== cfg.liveCatchupRate) {
      setPlaybackRate(player, cfg.liveCatchupRate)
    }
  }

  const toggleLiveCatchup = (player) => {
    const cfg = getExtConfig()
    if (!cfg.playerEnabled || !cfg.liveCatchupEnabled) return
    if (!isLivePlayer(player)) return
    const state = ensurePlayerState(player)
    if (state.liveCatchupTimer) {
      stopLiveCatchup(player, '停止追直播', true)
      return
    }
    const video = getLiveVideo(player)
    if (!video || video.paused || video.ended) return
    const bufferHealth = getLiveBufferHealth(player)
    if (!Number.isFinite(bufferHealth)) return
    if (bufferHealth <= cfg.liveCatchupTargetBuffer) {
      showStatusBar(player, '已是最低延遲')
      return
    }
    ensurePlaybackRateHook()
    const prevRate = getPlaybackRate(player)
    state.liveCatchupPreviousRate = prevRate === cfg.liveCatchupRate ? 1 : prevRate
    state.liveCatchupVideo = video
    lockedCatchupVideos.add(video)
    state.liveCatchupTimer = setInterval(() => runLiveCatchupStep(player), LIVE_CATCHUP_INTERVAL)
    activeLiveCatchupPlayers.add(player)
    state.liveButton?.setAttribute('aria-pressed', 'true')
    runLiveCatchupStep(player)
    if (state.liveCatchupTimer) showPersistentStatusBar(player, '追直播中')
    refreshLiveTooltipIfOpen(player, state)
  }

  const createLiveCatchupButton = (theaterButton, player) => {
    const button = theaterButton.cloneNode(false)

    button.dataset.twitchPlayerTweaks = 'live-catchup'
    button.setAttribute('data-twitch-player-tweaks', 'live-catchup')
    button.setAttribute('aria-label', '最低延遲')
    button.setAttribute('aria-pressed', 'false')
    button.removeAttribute('title')
    button.removeAttribute('aria-haspopup')
    button.removeAttribute('data-a-target')

    const icon = createSvgElement('svg', {
      width: '24',
      height: '24',
      viewBox: '2 2 20 20',
      focusable: 'false',
      'aria-hidden': 'true',
      role: 'presentation',
    })
    icon.appendChild(createSvgElement('path', { d: LIVE_ICON_PATH }))
    button.appendChild(icon)

    const tooltipGetter = () => getLiveTooltipText(player)
    button.addEventListener('click', () => toggleLiveCatchup(player))
    button.addEventListener('mouseenter', () => {
      ensurePlayerState(player).liveButtonHovered = true
      showTooltip(player, button, tooltipGetter, { poll: true })
    })
    button.addEventListener('mouseleave', () => {
      ensurePlayerState(player).liveButtonHovered = false
      scheduleHideTooltip(player)
    })
    button.addEventListener('focus', () => {
      showTooltip(player, button, tooltipGetter, {
        poll: Boolean(playerStates.get(player)?.liveButtonHovered),
      })
    })
    button.addEventListener('blur', () => hideTooltip(player))

    return button
  }

  const findDirectChild = (parent, node) => {
    let current = node
    while (current && current.parentElement !== parent) {
      current = current.parentElement
    }
    return current?.parentElement === parent ? current : null
  }

  const ensureLiveCatchupButton = (player, vodId = getVodIdFromUrl(location.href)) => {
    const cfg = getExtConfig()
    const live = cfg.playerEnabled && cfg.liveCatchupEnabled && isLivePlayer(player, vodId)
    if (!live) {
      const state = playerStates.get(player)
      if (state) {
        state.liveButtonHovered = false
        if (state.liveCatchupTimer) stopLiveCatchup(player, '', true)
        if (state.liveSlot) {
          state.liveSlot.hidden = true
          state.liveSlot.setAttribute?.('hidden', '')
          if (state.tooltipButton && state.tooltipButton === state.liveButton) {
            hideTooltip(player)
          }
        }
      }
      for (const slot of $$('[data-twitch-player-tweaks-slot="live-catchup"]', player)) {
        slot.hidden = true
        slot.setAttribute?.('hidden', '')
      }
      return
    }
    const state = ensurePlayerState(player)
    if (
      state.liveSlot?.isConnected &&
      !state.liveSlot.hidden &&
      state.liveButton?.isConnected &&
      player.contains(state.liveSlot)
    ) {
      const parent = state.liveSlot.parentElement
      const settingsOk = state.settingsSlot
        ? (state.settingsSlot.isConnected &&
            state.settingsSlot.parentElement === parent &&
            state.liveSlot.previousElementSibling === state.settingsSlot)
        : Boolean(parent && !$(SETTINGS_BUTTON_SELECTOR, parent))
      if (settingsOk) return
    }

    const theaterButton = state.theaterButton?.isConnected
      ? state.theaterButton
      : $(THEATER_BUTTON_SELECTOR, player)
    const fullscreenButton = $(FULLSCREEN_BUTTON_SELECTOR, player)
    const controls =
      $('.player-controls__right-control-group', player) ||
      theaterButton?.parentElement?.parentElement?.parentElement ||
      fullscreenButton?.parentElement?.parentElement?.parentElement
    if (!controls) return

    const settingsButton = $(SETTINGS_BUTTON_SELECTOR, controls)
    const templateButton = theaterButton || fullscreenButton || settingsButton
    const templateButtonWrapper = templateButton?.parentElement
    const templateSlot = templateButtonWrapper?.parentElement
    if (!templateButton || !templateButtonWrapper || !templateSlot) return

    const settingsSlot = settingsButton ? findDirectChild(controls, settingsButton) : null
    const siblings = [...controls.children]
    const fallbackAnchor =
      (state.screenshotSlot?.parentElement === controls ? state.screenshotSlot : null) ||
      (theaterButton ? findDirectChild(controls, theaterButton) : null) ||
      (fullscreenButton ? findDirectChild(controls, fullscreenButton) : null)
    const targetRef = settingsSlot
      ? siblings[siblings.indexOf(settingsSlot) + 1] || null
      : fallbackAnchor

    let liveSlot =
      (state.liveSlot?.parentElement === controls ? state.liveSlot : null) ||
      siblings.find(child =>
        child.dataset?.twitchPlayerTweaksSlot === 'live-catchup' ||
        child.getAttribute?.('data-twitch-player-tweaks-slot') === 'live-catchup'
      ) ||
      null

    if (!liveSlot) {
      liveSlot = templateSlot.cloneNode(false)
      const liveButtonWrapper = templateButtonWrapper.cloneNode(false)
      const liveButton = createLiveCatchupButton(templateButton, player)

      liveSlot.removeAttribute('data-a-target')
      liveButtonWrapper.removeAttribute('data-a-target')
      liveSlot.dataset.twitchPlayerTweaksSlot = 'live-catchup'
      liveSlot.setAttribute('data-twitch-player-tweaks-slot', 'live-catchup')

      liveButtonWrapper.appendChild(liveButton)
      liveSlot.appendChild(liveButtonWrapper)
      state.liveButton = liveButton
    } else if (!state.liveButton || !liveSlot.contains(state.liveButton)) {
      state.liveButton = $('[data-twitch-player-tweaks="live-catchup"]', liveSlot)
    }

    state.settingsSlot = settingsSlot || null
    state.liveSlot = liveSlot
    liveSlot.hidden = false
    liveSlot.removeAttribute?.('hidden')

    const liveIndex = siblings.indexOf(liveSlot)
    const alreadyPlaced = liveIndex !== -1 && (settingsSlot
      ? liveIndex === siblings.indexOf(settingsSlot) + 1
      : (targetRef ? siblings[liveIndex + 1] === targetRef : liveIndex === siblings.length - 1))
    if (!alreadyPlaced) {
      controls.insertBefore(liveSlot, targetRef === liveSlot ? null : targetRef)
    }
  }

  const twoDigit = (num) => String(num).padStart(2, '0')

  const getVodIdFromUrl = (rawUrl = location.href) => {
    try {
      const url = new URL(rawUrl, location.origin)
      const parts = url.pathname.split('/').filter(Boolean)
      if (parts[0]?.toLowerCase() === 'videos' && /^\d+$/.test(parts[1] || '')) {
        return parts[1]
      }
      if (parts.length >= 3 && parts[1]?.toLowerCase() === 'video' && /^\d+$/.test(parts[2] || '')) {
        return parts[2]
      }
    } catch (_) {}
    return null
  }

  const parseVodTimestamp = (text) => {
    const match = String(text || '').trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/)
    if (!match) return null
    const hour = match[1] ? Number(match[1]) : 0
    const minute = Number(match[2])
    const second = Number(match[3])
    if (second >= 60 || (match[1] && minute >= 60)) return null
    return hour * 3600 + minute * 60 + second
  }

  const formatVodDate = (date) => {
    const year = date.getFullYear()
    const month = twoDigit(date.getMonth() + 1)
    const day = twoDigit(date.getDate())
    const time = `${twoDigit(date.getHours())}:${twoDigit(date.getMinutes())}:${twoDigit(date.getSeconds())}`

    switch (getExtConfig().vodClockFormat) {
      case 2:
        return `(${month}/${day}/${year} ${time})`
      case 3:
        return `(${day}/${month}/${year} ${time})`
      case 4:
        return `(${WEEK_SHORT_FORMAT.format(date)} ${day}/${month}/${year} ${time})`
      case 5:
        return `(${WEEK_FULL_FORMAT.format(date)} ${day}/${month}/${year} ${time})`
      case 6:
        return `(${WEEK_FULL_FORMAT.format(date)} ${day} ${MONTH_FULL_FORMAT.format(date)} ${year} ${time})`
      case 1:
      default:
        return `(${year}/${month}/${day} ${time})`
    }
  }

  const matchesVodJsonLdUrl = (rawUrl, vodId) => {
    if (typeof rawUrl !== 'string' || !rawUrl) return false
    try {
      const url = new URL(rawUrl, location.origin)
      if (getVodIdFromUrl(url.href) === vodId) return true
      if (url.searchParams.get('video') === vodId) return true
    } catch (_) {}
    return false
  }

  const flattenJsonLdItems = (node, items = []) => {
    if (!node || typeof node !== 'object') return items
    if (Array.isArray(node)) {
      for (const entry of node) flattenJsonLdItems(entry, items)
      return items
    }
    if (Array.isArray(node['@graph'])) {
      for (const entry of node['@graph']) flattenJsonLdItems(entry, items)
    }
    items.push(node)
    return items
  }

  const readVodStartFromJsonLd = (vodId) => {
    if (!vodId) return null
    for (const script of $$('script[type="application/ld+json"]')) {
      try {
        const parsed = JSON.parse(script.textContent || '')
        for (const item of flattenJsonLdItems(parsed)) {
          const type = item?.['@type']
          const isVideoObject = Array.isArray(type) ? type.includes('VideoObject') : type === 'VideoObject'
          if (!isVideoObject) continue
          const matched =
            matchesVodJsonLdUrl(item.contentUrl, vodId) ||
            matchesVodJsonLdUrl(item.embedUrl, vodId) ||
            matchesVodJsonLdUrl(item['@id'], vodId)
          if (!matched) continue
          const startMs = Date.parse(item.uploadDate || '')
          if (Number.isFinite(startMs)) return startMs
        }
      } catch (_) {}
    }
    return null
  }

  const setVodStartCache = (vodId, entry) => {
    vodStartCache.delete(vodId)
    vodStartCache.set(vodId, entry)
    if (vodStartCache.size > MAX_VOD_START_CACHE) {
      vodStartCache.delete(vodStartCache.keys().next().value)
    }
  }

  const fetchVodStartTime = (vodId) => {
    if (!vodId) return Promise.resolve(null)
    const cached = vodStartCache.get(vodId)
    if (cached && Date.now() < cached.retryAfter) {
      return Promise.resolve(cached.value)
    }
    const inflight = vodStartRequests.get(vodId)
    if (inflight) return inflight

    const request = (async () => {
      try {
        if (typeof fetch !== 'function') throw new Error('fetch is unavailable')
        const signal =
          typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
            ? AbortSignal.timeout(GQL_TIMEOUT_MS)
            : undefined
        const response = await fetch(GQL_URL, {
          method: 'POST',
          headers: {
            'Client-ID': GQL_CLIENT_ID,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            query: 'query($id: ID!) { video(id: $id) { id createdAt publishedAt broadcastType } }',
            variables: { id: vodId },
          }),
          ...(signal ? { signal } : {}),
        })
        if (!response?.ok) throw new Error(`HTTP ${response?.status}`)
        const payload = await response.json()
        const video = payload?.data?.video
        if (!video || (video.id && String(video.id) !== String(vodId))) {
          setVodStartCache(vodId, { value: null, retryAfter: Date.now() + GQL_RETRY_COOLDOWN_MS })
          return null
        }
        const broadcastType = String(video.broadcastType || '').toUpperCase()
        if (broadcastType && broadcastType !== 'ARCHIVE') {
          setVodStartCache(vodId, { value: null, retryAfter: Infinity })
          return null
        }
        const startMs = Date.parse(video.createdAt || video.publishedAt || '')
        if (Number.isFinite(startMs)) {
          setVodStartCache(vodId, { value: startMs, retryAfter: Infinity })
          return startMs
        }
        setVodStartCache(vodId, { value: null, retryAfter: Date.now() + GQL_RETRY_COOLDOWN_MS })
        return null
      } catch (_) {
        const fallbackMs = readVodStartFromJsonLd(vodId)
        if (Number.isFinite(fallbackMs)) {
          setVodStartCache(vodId, { value: fallbackMs, retryAfter: Infinity })
          return fallbackMs
        }
        setVodStartCache(vodId, { value: null, retryAfter: Date.now() + GQL_RETRY_COOLDOWN_MS })
        return null
      } finally {
        vodStartRequests.delete(vodId)
      }
    })()

    vodStartRequests.set(vodId, request)
    return request
  }

  const removeVodClock = (state) => {
    if (!state) return
    state.vodClockObserver?.disconnect()
    state.vodClockObserver = null
    if (state.vodClockVideo && state.vodClockVideoHandler) {
      state.vodClockVideo.removeEventListener?.('timeupdate', state.vodClockVideoHandler)
      state.vodClockVideo.removeEventListener?.('seeked', state.vodClockVideoHandler)
    }
    state.vodClockVideo = null
    state.vodClockVideoHandler = null
    state.vodClockTimeEl = null
    state.vodClockId = null
    state.vodClockStartMs = null
    state.vodClockLastKey = ''
    state.vodClock?.remove()
    state.vodClock = null
    const owner = [...activeVodClockPlayers].find((player) => playerStates.get(player) === state)
    if (owner) activeVodClockPlayers.delete(owner)
  }

  const getPlayerSeconds = (player, currentTimeEl) => {
    const parsed = parseVodTimestamp(currentTimeEl?.textContent)
    if (parsed !== null) return parsed
    const video = $('video', player)
    if (video && Number.isFinite(video.currentTime) && video.currentTime >= 0) {
      return Math.floor(video.currentTime)
    }
    return null
  }

  const updateVodClock = (player, state) => {
    if (!state.vodClock || !Number.isFinite(state.vodClockStartMs)) return
    const seconds = getPlayerSeconds(player, state.vodClockTimeEl)
    if (seconds === null) {
      state.vodClockLastKey = ''
      state.vodClock.hidden = true
      if (state.vodClock.textContent !== '') state.vodClock.textContent = ''
      return
    }
    const key = `${state.vodClockStartMs}|${seconds}|${getExtConfig().vodClockFormat}`
    if (state.vodClockLastKey === key && !state.vodClock.hidden) return
    state.vodClockLastKey = key
    const nextText = formatVodDate(new Date(state.vodClockStartMs + seconds * 1000))
    state.vodClock.hidden = false
    if (state.vodClock.textContent !== nextText) state.vodClock.textContent = nextText
  }

  const ensureVodClock = (player, vodId) => {
    const cfg = getExtConfig()
    if (!cfg.playerEnabled || !cfg.vodClockEnabled || !vodId) {
      const existingState = playerStates.get(player)
      if (existingState) removeVodClock(existingState)
      return
    }
    const state = ensurePlayerState(player)
    if (state.vodClockId && state.vodClockId !== vodId) {
      removeVodClock(state)
    }

    const cached = vodStartCache.get(vodId)
    if (!cached || Date.now() >= cached.retryAfter) {
      fetchVodStartTime(vodId).then((startMs) => {
        if (startMs !== null && getVodIdFromUrl(location.href) === vodId) refresh()
      })
      return
    }
    if (!Number.isFinite(cached.value)) {
      removeVodClock(state)
      return
    }
    if (
      state.vodClock?.isConnected &&
      state.vodClockId === vodId &&
      state.vodClockStartMs === cached.value &&
      state.vodClockTimeEl?.isConnected &&
      state.vodClockVideo?.isConnected &&
      player.contains(state.vodClock)
    ) {
      updateVodClock(player, state)
      return
    }

    const currentTimeEl = $(VOD_SEEKBAR_TIME_SELECTOR, player)
    const leftControls = currentTimeEl ? null : $(LEFT_CONTROLS_SELECTOR, player)
    if (!currentTimeEl?.parentElement && !leftControls) return

    let clock = state.vodClock || $('[data-twitch-player-tweaks="vod-clock"]', player)
    if (!clock) {
      clock = document.createElement('span')
      clock.className = 'twitch-player-tweaks-vod-clock'
      clock.dataset.twitchPlayerTweaks = 'vod-clock'
      clock.setAttribute('data-twitch-player-tweaks', 'vod-clock')
      clock.setAttribute('title', '直播當下時間')
    }

    if (currentTimeEl?.parentElement) {
      const parent = currentTimeEl.parentElement
      const siblings = [...parent.children]
      const index = siblings.indexOf(currentTimeEl)
      if (siblings[index + 1] !== clock) {
        parent.insertBefore(clock, siblings[index + 1] || null)
      }
    } else if (leftControls && clock.parentElement !== leftControls) {
      leftControls.appendChild(clock)
    }

    state.vodClock = clock
    state.vodClockId = vodId
    state.vodClockStartMs = cached.value
    activeVodClockPlayers.add(player)

    if (state.vodClockTimeEl !== currentTimeEl) {
      state.vodClockObserver?.disconnect()
      state.vodClockObserver = null
      state.vodClockTimeEl = currentTimeEl || null
      if (currentTimeEl && typeof MutationObserver === 'function') {
        state.vodClockObserver = new MutationObserver(() => updateVodClock(player, state))
        state.vodClockObserver.observe(currentTimeEl, {
          childList: true,
          characterData: true,
          subtree: true,
        })
      }
    }

    const video = $('video', player) || null
    if (state.vodClockVideo !== video) {
      if (state.vodClockVideo && state.vodClockVideoHandler) {
        state.vodClockVideo.removeEventListener?.('timeupdate', state.vodClockVideoHandler)
        state.vodClockVideo.removeEventListener?.('seeked', state.vodClockVideoHandler)
      }
      state.vodClockVideo = video
      if (video) {
        state.vodClockVideoHandler = () => updateVodClock(player, state)
        video.addEventListener?.('timeupdate', state.vodClockVideoHandler)
        video.addEventListener?.('seeked', state.vodClockVideoHandler)
      } else {
        state.vodClockVideoHandler = null
      }
    }

    updateVodClock(player, state)
  }

  let lastRefreshPath = location.pathname

  const refresh = () => {
    const enabled = getExtConfig().playerEnabled
    const currentPath = location.pathname
    const pathChanged = currentPath !== lastRefreshPath
    if (pathChanged) lastRefreshPath = currentPath
    const vodId = getVodIdFromUrl(location.href)
    const currentPlayers = new Set()
    const currentVideos = new Set()
    for (const player of $$(PLAYER_SELECTOR)) {
      if (pathChanged) playerInstanceCache.delete(player)
      currentPlayers.add(player)
      if (enabled) ensurePlayerState(player)
      ensureScreenshotButtons(player)
      ensureLiveCatchupButton(player, vodId)
      ensureVodClock(player, vodId)
      const video = $('video', player)
      if (video) currentVideos.add(video)
    }
    for (const player of [...activeLiveCatchupPlayers]) {
      if (!currentPlayers.has(player) || !isLivePlayer(player, vodId)) {
        stopLiveCatchup(player, '', true)
      }
    }
    for (const player of [...activeVodClockPlayers]) {
      if (!currentPlayers.has(player) || !vodId) {
        removeVodClock(playerStates.get(player))
      }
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
    if (!getExtConfig().playerEnabled || refreshTimer) return

    const wait = Math.max(0, REFRESH_INTERVAL - (Date.now() - lastRefresh))
    refreshTimer = setTimeout(() => {
      refreshTimer = 0
      lastRefresh = Date.now()
      refresh()
    }, wait)
  }

  const OBSERVER_IGNORED_SELECTOR =
    '.stream-chat, .video-chat, .side-nav, [data-a-target="side-nav-bar"], .twitch-player-tweaks-volume-bar, .twitch-player-tweaks-tooltip, .twitch-player-tweaks-vod-clock, .ttc-watch-toast-region, .ttc-tooltip, .ttc-pin-streamer-btn, .ttc-virtual-pin-item, .ttc-virtual-pin-tooltip, .ttc-fav-emotes'

  const observer = new MutationObserver((mutations) => {
    if (!getExtConfig().playerEnabled) return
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

  const applyExtensionConfig = () => {
    const cfg = getExtConfig()
    syncHideExtrasAttr()
    for (const video of activeVolumeVideos) {
      if (cfg.playerEnabled && cfg.wheelVolumeEnabled) {
        ensureVolumeGain(video)
      } else {
        const graph = volumeSources.get(video)
        if (graph?.gain && graph.gain.gain.value !== 1) graph.gain.gain.value = 1
      }
    }
    for (const player of [...activeVodClockPlayers]) {
      const state = playerStates.get(player)
      if (!cfg.playerEnabled || !cfg.vodClockEnabled) {
        removeVodClock(state)
      } else if (state) {
        updateVodClock(player, state)
      }
    }
    for (const player of [...activeLiveCatchupPlayers]) {
      if (!cfg.playerEnabled || !cfg.liveCatchupEnabled) {
        stopLiveCatchup(player, '', true)
      } else {
        runLiveCatchupStep(player)
      }
    }
    if (!cfg.playerEnabled || !cfg.wheelVolumeEnabled) {
      for (const player of $$(PLAYER_SELECTOR)) {
        const state = playerStates.get(player)
        if (state) {
          clearTimeout(state.volumeBarTimer)
          state.volumeBarTimer = 0
          if (!cfg.playerEnabled || !state.liveCatchupTimer) {
            state.persistentBarText = ''
            if (state.volumeBar) state.volumeBar.dataset.visible = 'false'
          } else if (state.persistentBarText && state.volumeBar) {
            state.volumeBar.textContent = state.persistentBarText
            state.volumeBar.dataset.visible = 'true'
          }
        }
      }
    }
    if (!cfg.playerEnabled) {
      clearTimeout(refreshTimer)
      refreshTimer = 0
      for (const player of $$(PLAYER_SELECTOR)) {
        hideTooltip(player)
        hidePersistentStatusBar(player)
      }
    }
    refresh()
  }

  ext?.onConfigChange?.(() => applyExtensionConfig())

  applyExtensionConfig()

  window.addEventListener?.('popstate', scheduleRefresh)
  try {
    const hist = window.history || (typeof history !== 'undefined' ? history : null)
    if (hist && typeof hist.pushState === 'function' && !hist.pushState.__twitchPlayerTweaksNavHook) {
      const wrapNav = orig => {
        const wrapped = function (...args) {
          const ret = orig.apply(this, args)
          scheduleRefresh()
          return ret
        }
        wrapped.__twitchPlayerTweaksNavHook = true
        return wrapped
      }
      hist.pushState = wrapNav(hist.pushState)
      if (typeof hist.replaceState === 'function' && !hist.replaceState.__twitchPlayerTweaksNavHook) {
        hist.replaceState = wrapNav(hist.replaceState)
      }
    }
  } catch (_) {}

  observer.observe(document.body, {
    childList: true,
    subtree: true,
  })
})()
