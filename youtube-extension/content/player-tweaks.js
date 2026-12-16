// YouTube Tweaks Extension — Player Tweaks (MAIN world)
// Adapted from YouTubePlayerTweaks.user.js for MV3 extension runtime.

(() => {
  'use strict'

  if (window.__youtubeTweaksExtPlayer) return
  window.__youtubeTweaksExtPlayer = true

  const pageWindow = window
  const ext = window.__youtubeTweaksExt || null

  const DEFAULT_CFG = {
    playerEnabled: true,
    dvrUnlockEnabled: true,
    hidePlayerClutter: true,
    shortsTweaksEnabled: true,
    wheelVolumeEnabled: true,
    maxVolumeGain: 3,
    rememberMusicVolume: true,
    speedButtonEnabled: true,
    screenshotEnabled: true,
    screenshotUseSubfolder: true,
    screenshotSubfolder: 'ScreenShot',
    liveCatchupEnabled: true,
    liveCatchupRate: 1.5,
    liveCatchupTargetBuffer: 0.5,
  }

  const MUSIC_VOLUME_LOCAL_KEY = 'youtube-tweaks-music-volume-v1'

  const getExtConfig = () => {
    const raw = ext?.getConfig?.()
    return raw && typeof raw === 'object' ? raw : DEFAULT_CFG
  }

  const isMusicHost = () => {
    const host = location.hostname || (() => {
      try {
        return new URL(location.href).hostname
      } catch (_) {
        return ''
      }
    })()
    return host === 'music.youtube.com'
  }

  const syncRootAttrs = () => {
    const cfg = getExtConfig()
    const root = document.documentElement
    if (!root) return
    root.dataset.yttHideClutter =
      cfg.playerEnabled && cfg.hidePlayerClutter ? 'true' : 'false'
    root.dataset.yttShortsTweaks =
      cfg.playerEnabled && cfg.shortsTweaksEnabled ? 'true' : 'false'
  }

  syncRootAttrs()

  let liftDvrCapOnYtcfg = () => {}

  // ---- Live DVR unlock ---------------------------------------------------------------
  if (!isMusicHost()) {
    const MAX_DVR_SECONDS = 43200 * 14
    const DVR_WINDOW_FLAG = 'html5_max_live_dvr_window_plus_margin_secs'
    const DVR_WINDOW_FLAG_PATTERN = new RegExp(`${DVR_WINDOW_FLAG}=[\\d.]+`)

    const isDvrUnlockEnabled = () => {
      const cfg = getExtConfig()
      return cfg.playerEnabled !== false && cfg.dvrUnlockEnabled !== false
    }

    const streamRunningOver12h = (microformat) => {
      const live = microformat?.playerMicroformatRenderer?.liveBroadcastDetails
      if (!live?.startTimestamp) return false
      const startTime = Date.parse(live.startTimestamp)
      return Number.isFinite(startTime) && (Date.now() - startTime) / 1000 > 43200
    }

    const modifyPlayerResponse = (response) => {
      const { streamingData, videoDetails, playerConfig, microformat } = response

      if (!videoDetails || !videoDetails.isLive) return

      videoDetails.isLiveDvrEnabled = true

      const mediaCommonConfig = playerConfig?.mediaCommonConfig
      if (mediaCommonConfig) {
        mediaCommonConfig.useServerDrivenAbr = false
        if (mediaCommonConfig.serverPlaybackStartConfig) {
          mediaCommonConfig.serverPlaybackStartConfig.enable = false
        }
      }

      if (streamingData) {
        if (
          streamingData.serverAbrStreamingUrl &&
          (streamingData.hlsManifestUrl || streamingData.dashManifestUrl)
        ) {
          delete streamingData.serverAbrStreamingUrl
        }

        if (
          Array.isArray(streamingData.adaptiveFormats) &&
          streamRunningOver12h(microformat)
        ) {
          for (const format of streamingData.adaptiveFormats) {
            format.maxDvrDurationSec = MAX_DVR_SECONDS
          }
        }
      }
    }

    const patchResponse = (data) => {
      if (!data || typeof data !== 'object') return false
      const target = data.videoDetails
        ? data
        : data.playerResponse?.videoDetails
          ? data.playerResponse
          : null
      if (!target) return false
      if (!isDvrUnlockEnabled()) return false
      modifyPlayerResponse(target)
      return true
    }

    const initialDescriptor =
      Object.getOwnPropertyDescriptor(pageWindow, 'ytInitialPlayerResponse')
    const previousInitialGetter = initialDescriptor?.get
    const previousInitialSetter = initialDescriptor?.set
    let initialResponse = pageWindow.ytInitialPlayerResponse

    if (!patchResponse(initialResponse)) {
      try {
        Object.defineProperty(pageWindow, 'ytInitialPlayerResponse', {
          configurable: true,
          enumerable: initialDescriptor ? initialDescriptor.enumerable : true,
          get() {
            return previousInitialGetter ? previousInitialGetter.call(this) : initialResponse
          },
          set(value) {
            previousInitialSetter?.call(this, value)
            initialResponse = value
            const current = previousInitialGetter ? previousInitialGetter.call(this) : value
            const didPatch = patchResponse(current) || (current !== value && patchResponse(value))
            const hasResponseObject = Boolean(
              (current && typeof current === 'object' && (current.videoDetails || current.playerResponse)) ||
              (value && typeof value === 'object' && (value.videoDetails || value.playerResponse))
            )
            if ((didPatch || hasResponseObject) && !previousInitialGetter && !previousInitialSetter) {
              Object.defineProperty(pageWindow, 'ytInitialPlayerResponse', {
                configurable: true,
                enumerable: initialDescriptor ? initialDescriptor.enumerable : true,
                writable: true,
                value,
              })
            }
          },
        })
      } catch (_) {
        patchResponse(pageWindow.ytInitialPlayerResponse)
      }
    }

    const nativeJsonParse = pageWindow.JSON.parse
    pageWindow.JSON.parse = function (...args) {
      const data = nativeJsonParse.apply(this, args)
      try {
        patchResponse(data)
      } catch (_) {}
      return data
    }

    const patchedPlayerConfigs = new WeakSet()

    const liftDvrCap = (ytcfg) => {
      if (!isDvrUnlockEnabled()) return
      const store = typeof ytcfg?.d === 'function' && ytcfg.d()
      const players = store?.WEB_PLAYER_CONTEXT_CONFIGS
      if (!players) return

      for (const id in players) {
        const config = players[id]
        if (
          typeof config?.serializedExperimentFlags !== 'string' ||
          patchedPlayerConfigs.has(config)
        ) {
          continue
        }

        config.serializedExperimentFlags = config.serializedExperimentFlags.replace(
          DVR_WINDOW_FLAG_PATTERN,
          `${DVR_WINDOW_FLAG}=${MAX_DVR_SECONDS}`
        )
        patchedPlayerConfigs.add(config)
      }
    }
    liftDvrCapOnYtcfg = () => {
      try {
        if (pageWindow.ytcfg) liftDvrCap(pageWindow.ytcfg)
      } catch (_) {}
    }

    const hookYtcfg = (ytcfg) => {
      if (!ytcfg || ytcfg.__dvrHooked) return ytcfg
      ytcfg.__dvrHooked = true

      const nativeSet = ytcfg.set
      if (typeof nativeSet === 'function') {
        ytcfg.set = function (...args) {
          const result = nativeSet.apply(this, args)
          try {
            liftDvrCap(ytcfg)
          } catch (_) {}
          return result
        }
      }

      try {
        liftDvrCap(ytcfg)
      } catch (_) {}
      return ytcfg
    }

    let ytcfgRef = hookYtcfg(pageWindow.ytcfg)
    try {
      Object.defineProperty(pageWindow, 'ytcfg', {
        configurable: true,
        get() {
          return ytcfgRef
        },
        set(value) {
          ytcfgRef = hookYtcfg(value)
        },
      })
    } catch (_) {}
  }

  const $ = (element) => document.querySelector(element)
  const addStyle = (css) => {
    const styleElement = document.createElement('style')
    styleElement.id = 'ytt-player-tweaks-style'
    styleElement.textContent = css
    ;(document.head || document.documentElement).appendChild(styleElement)
    if (document.readyState === 'loading') {
      document.addEventListener(
        'DOMContentLoaded',
        () => document.head?.appendChild(styleElement),
        { once: true }
      )
    }
    return styleElement
  }

  const SVG_NS = 'http://www.w3.org/2000/svg'
  const SCREENSHOT_KEY = 's'
  const SCREENSHOT_WORKER_TIMEOUT = 15000
  const SCREENSHOT_WORKER_IDLE_MS = 60000
  const TOOLTIP_VERTICAL_GAP = 22
  const FEEDBACK_DURATION = 3000
  const LIVE_CATCHUP_INTERVAL = 250

  let container
  let sizeBtn
  let videoTitle
  let moviePlayer
  let progressBar
  let videoPlayer
  let volumeAudioContext = null
  let volumeGain = null
  let volumeSource = null
  const volumeSources = new WeakMap()
  const failedVolumeVideos = new WeakSet()
  let volumeGainEnabled = false
  let volumeActivationBound = false
  let pendingVolumeTarget = null
  let floatingBar
  let tooltip
  let tooltipText
  let tooltipKey
  let tooltipFrame = 0
  let tooltipHideTimer = 0
  let tooltipButton = null
  let liveBtn
  let photoBtn
  let speedBtn
  let floatingBarTimer = 0
  let musicVolumeBadge = null
  let musicVolumeBadgeTimer = 0
  let persistentFloatingBarText = ''
  let liveCatchupTimer = 0
  let liveCatchupPreviousRate = null
  let screenshotWorker = null
  let screenshotWorkerAvailable = true
  let screenshotWorkerJobId = 0
  let screenshotWorkerIdleTimer = 0
  let screenshotInFlight = false
  const screenshotWorkerJobs = new Map()
  let watchButtonsSignal = null
  let watchButtonsBound = false

  const data = {
    svg: {
      live: 'M12 8a4 4 0 1 0 0 8a4 4 0 0 0 0-8Zm0 2a2 2 0 1 1 0 4a2 2 0 0 1 0-4ZM6.34 6.34a8 8 0 0 0 0 11.32l1.42-1.42a6 6 0 0 1 0-8.48L6.34 6.34Zm11.32 0l-1.42 1.42a6 6 0 0 1 0 8.48l1.42 1.42a8 8 0 0 0 0-11.32Z',
      photo: 'M480-260q75 0 127.5-52.5T660-440q0-75-52.5-127.5T480-620q-75 0-127.5 52.5T300-440q0 75 52.5 127.5T480-260Zm0-80q-42 0-71-29t-29-71q0-42 29-71t71-29q42 0 71 29t29 71q0 42-29 71t-71 29ZM160-120q-33 0-56.5-23.5T80-200v-480q0-33 23.5-56.5T160-760h126l74-80h240l74 80h126q33 0 56.5 23.5T880-680v480q0 33-23.5 56.5T800-120H160Zm0-80h640v-480H638l-73-80H395l-73 80H160v480Zm320-240Z',
      speed: 'M418-340q24 24 62 23.5t56-27.5l224-336-336 224q-27 18-28.5 55t22.5 61Zm62-460q59 0 113.5 16.5T696-734l-76 48q-33-17-68.5-25.5T480-720q-133 0-226.5 93.5T160-400q0 42 11.5 83t32.5 77h552q23-38 33.5-79t10.5-85q0-36-8.5-70T766-540l48-76q30 47 47.5 100T880-406q1 57-13 109t-41 99q-11 18-30 28t-40 10H204q-21 0-40-10t-30-28q-26-45-40-95.5T80-400q0-83 31.5-155.5t86-127Q252-737 325-768.5T480-800Zm7 313Z',
      close: 'M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z',
    },
  }

  let playerStyleEl = null
  if (isMusicHost()) {
    playerStyleEl = addStyle(`
      #yt-player-tweaks-music-volume-badge {
        position: fixed;
        top: 0;
        left: 0;
        z-index: 9999;
        display: none;
        min-width: 40px;
        padding: 4px 10px;
        border-radius: 999px;
        background: rgba(24, 24, 24, 0.92);
        color: #fff;
        border: 1px solid rgba(255, 255, 255, 0.14);
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.35);
        font-family: Roboto, Arial, sans-serif;
        font-size: 13px;
        font-weight: 500;
        line-height: 18px;
        font-variant-numeric: tabular-nums;
        text-align: center;
        white-space: nowrap;
        pointer-events: none;
      }
    `)
  } else {
    playerStyleEl = addStyle(`
    /* Hide in-video Shorts metadata without display: none so the sibling
       action bar stays in its native flex position outside the video. */
    :root[data-ytt-shorts-tweaks="true"] body ytd-shorts #shorts-container #experiment-overlay .ytReelPlayerOverlayViewModelMetadataContainer,
    :root[data-ytt-shorts-tweaks="true"] body ytd-shorts #shorts-container .ytReelPlayerOverlayViewModelHostExtractOverlay .ytReelPlayerOverlayViewModelMetadataContainer,
    :root[data-ytt-shorts-tweaks="true"] body ytd-shorts #shorts-container .ytReelPlayerOverlayViewModelMetadataContainer,
    :root[data-ytt-shorts-tweaks="true"] body ytd-shorts .ytReelPlayerOverlayViewModelMetadataContainer,
    :root[data-ytt-shorts-tweaks="true"] body ytd-shorts .ytReelPlayerOverlayViewModelMetadataContainerMetapanel,
    :root[data-ytt-shorts-tweaks="true"] body ytd-shorts yt-reel-metapanel-view-model,
    :root[data-ytt-shorts-tweaks="true"] body ytd-shorts ytd-reel-player-header-renderer,
    :root[data-ytt-shorts-tweaks="true"] body ytd-shorts #metapanel {
      visibility: hidden !important;
      opacity: 0 !important;
      pointer-events: none !important;
      background: none !important;
      filter: none !important;
      box-shadow: none !important;
    }

    :root[data-ytt-shorts-tweaks="true"] body ytd-shorts .ytReelPlayerOverlayViewModelMetadataContainer *,
    :root[data-ytt-shorts-tweaks="true"] body ytd-shorts yt-reel-metapanel-view-model * {
      visibility: hidden !important;
      pointer-events: none !important;
    }

    ytd-shorts[data-yt-shorts-tabs]:not([small-screen-persistent-panel]) {
      --yt-shorts-tabs-height: 44px;
      --ytd-comments-engagement-panel-content-height: calc(max(var(--ytd-shorts-player-height), var(--ytd-reels-min-height, 576px)) - var(--yt-shorts-tabs-height));
      --ytd-engagement-panel-content-min-height: calc(var(--ytd-reels-min-height, 576px) - var(--yt-shorts-tabs-height));
      --ytd-engagement-panel-content-height: calc(max(var(--ytd-shorts-player-height), var(--ytd-reels-min-height, 576px)) + 56px - var(--yt-shorts-tabs-height));
    }

    #anchored-panel[data-yt-shorts-tabs] {
      display: flex !important;
      flex-direction: column !important;
    }

    #anchored-panel[data-yt-shorts-tabs] > :not(#yt-shorts-panel-tabs) {
      order: 0 !important;
    }

    #anchored-panel[data-yt-shorts-tabs] > ytd-engagement-panel-section-list-renderer[visibility="ENGAGEMENT_PANEL_VISIBILITY_EXPANDED"] {
      flex: 1 1 auto !important;
      min-height: 0 !important;
      max-height: calc(100% - var(--yt-shorts-tabs-height, 44px)) !important;
      width: 100% !important;
      border-radius: 0 0 12px 12px !important;
    }

    #anchored-panel[data-yt-shorts-tabs] ytd-engagement-panel-title-header-renderer #visibility-button,
    #anchored-panel[data-yt-shorts-tabs] yt-video-title-header-view-model .ytVideoTitleHeaderViewModelHeaderButton,
    #anchored-panel[data-yt-shorts-tabs] yt-floating-button-view-model.ytFloatingButtonViewModelHostSdDesktop {
      display: none !important;
    }

    #yt-shorts-panel-tabs {
      order: -1 !important;
      flex: 0 0 auto;
      box-sizing: border-box;
      height: var(--yt-shorts-tabs-height, 44px);
      display: flex;
      align-items: stretch;
      justify-content: space-between;
      padding: 0 8px 0 12px;
      background-color: var(--yt-spec-raised-background, #212121);
      color: var(--yt-spec-text-primary, #f1f1f1);
      border-bottom: 1px solid var(--yt-spec-10-percent-layer, rgba(255, 255, 255, 0.1));
      border-radius: 12px 12px 0 0;
    }

    html:not([dark]) #yt-shorts-panel-tabs {
      background-color: var(--yt-spec-raised-background, #fff);
      color: var(--yt-spec-text-primary, #0f0f0f);
      border-bottom-color: var(--yt-spec-10-percent-layer, rgba(0, 0, 0, 0.1));
    }

    #yt-shorts-panel-tabs[hidden],
    #anchored-panel:not([data-yt-shorts-tabs]) #yt-shorts-panel-tabs,
    ytd-shorts:not([is-watch-while-mode]):not([small-screen-persistent-panel]) #yt-shorts-panel-tabs {
      display: none !important;
    }

    .yt-shorts-panel-tablist {
      display: flex;
      flex: 1 1 auto;
      min-width: 0;
      align-items: stretch;
      flex-wrap: nowrap;
      overflow-x: auto;
      scrollbar-width: none;
      gap: 4px;
    }

    .yt-shorts-panel-tablist::-webkit-scrollbar {
      display: none;
    }

    .yt-shorts-panel-tab {
      position: relative;
      flex: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-inline-size: 64px;
      min-block-size: 44px;
      padding: 0 12px;
      border: 0;
      margin: 0;
      background: transparent;
      color: var(--yt-spec-text-secondary, #aaa);
      font-family: Roboto, Arial, sans-serif;
      font-size: 14px;
      font-weight: 500;
      line-height: 20px;
      white-space: nowrap;
      cursor: pointer;
    }

    html:not([dark]) .yt-shorts-panel-tab {
      color: var(--yt-spec-text-secondary, #606060);
    }

    .yt-shorts-panel-tab:hover {
      color: var(--yt-spec-text-primary, #f1f1f1);
    }

    html:not([dark]) .yt-shorts-panel-tab:hover {
      color: var(--yt-spec-text-primary, #0f0f0f);
    }

    .yt-shorts-panel-tab[aria-selected="true"] {
      color: var(--yt-spec-text-primary, #f1f1f1);
    }

    html:not([dark]) .yt-shorts-panel-tab[aria-selected="true"] {
      color: var(--yt-spec-text-primary, #0f0f0f);
    }

    .yt-shorts-panel-tab[aria-selected="true"]::after {
      content: "";
      position: absolute;
      inset: auto 8px 0;
      border-block-end: 2px solid currentColor;
    }

    .yt-shorts-panel-close {
      flex: none;
      align-self: center;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 36px;
      height: 36px;
      padding: 0;
      border: 0;
      margin: 0 0 0 8px;
      border-radius: 50%;
      background: transparent;
      color: var(--yt-spec-text-primary, #f1f1f1);
      cursor: pointer;
    }

    html:not([dark]) .yt-shorts-panel-close {
      color: var(--yt-spec-text-primary, #0f0f0f);
    }

    .yt-shorts-panel-close:hover {
      background: var(--yt-spec-10-percent-layer, rgba(255, 255, 255, 0.1));
    }

    html:not([dark]) .yt-shorts-panel-close:hover {
      background: var(--yt-spec-10-percent-layer, rgba(0, 0, 0, 0.08));
    }

    .yt-shorts-panel-tab:focus-visible,
    .yt-shorts-panel-close:focus-visible {
      outline: 2px solid currentColor;
      outline-offset: -2px;
    }

    :root[data-ytt-hide-clutter="true"] #voice-search-button,
    :root[data-ytt-hide-clutter="true"] button.ytp-autonav-toggle,
    :root[data-ytt-hide-clutter="true"] button.ytp-subtitles-button,
    :root[data-ytt-hide-clutter="true"] button.ytp-remote-button,
    :root[data-ytt-hide-clutter="true"] .html5-endscreen,
    :root[data-ytt-hide-clutter="true"] .ytp-ce-element-show,
    :root[data-ytt-hide-clutter="true"] .ytp-fullscreen-grid,
    :root[data-ytt-hide-clutter="true"] #below ytd-merch-shelf-renderer {
      display: none !important;
    }

    #yt-player-tweaks-float-bar {
      position: absolute;
      top: 0;
      left: 0;
      z-index: 70;
      display: none;
      width: 100%;
      height: 25px;
      color: #fff;
      background-color: rgba(0, 0, 0, 0.5);
      text-align: center;
      font-size: 16px;
      line-height: 25px;
      opacity: 0.9;
      pointer-events: none;
    }

    #yt-player-tweaks-tooltip {
      display: none;
      pointer-events: none;
      z-index: 80;
    }

    #yt-player-tweaks-tooltip[data-visible="true"] {
      display: block;
      pointer-events: auto;
    }

    #yt-player-tweaks-tooltip[data-has-key="false"]
      .ytp-tooltip-bottom-text > .ytp-tooltip-keyboard-shortcut {
      display: none !important;
    }
  `)
  }
  if (playerStyleEl) {
    playerStyleEl.disabled = getExtConfig().playerEnabled === false
  }

  const isWatchPage = () =>
    location.pathname === '/watch' ||
    location.pathname.startsWith('/live/')

  const isShortsPage = () =>
    location.pathname === '/shorts' ||
    location.pathname.startsWith('/shorts/')

  const eventTarget = (event) => event?.composedPath?.()[0] || event?.target

  const isEditableTarget = (target) =>
    target instanceof HTMLElement &&
    (
      target.isContentEditable ||
      target.matches('input, textarea, select, [role="textbox"], [contenteditable="true"], [contenteditable=""]')
    )

  const twoDigit = (num) => num.toString().padStart(2, '0')

  const timeFormat = (time) => {
    const totalSeconds = Math.max(0, Math.floor(Number(time) || 0))
    const second = totalSeconds % 60
    const minute = Math.floor((totalSeconds / 60) % 60)
    const hour = Math.floor(totalSeconds / 3600)

    if (hour > 0) return `${hour}h${twoDigit(minute)}m${twoDigit(second)}s`
    if (minute > 0) return `${minute}m${twoDigit(second)}s`
    return `${twoDigit(second)}s`
  }

  const getFloatingBar = () => {
    if (!moviePlayer) return null
    let element = moviePlayer.querySelector('#yt-player-tweaks-float-bar')

    if (!element) {
      element = document.createElement('div')
      element.id = 'yt-player-tweaks-float-bar'
      moviePlayer.appendChild(element)
    }

    return element
  }

  const showFloatingBar = (timer, text) => {
    if (timer) clearTimeout(timer)
    if (!floatingBar) return 0

    floatingBar.textContent = text
    floatingBar.style.display = 'block'

    return setTimeout(() => {
      if (!floatingBar) return
      if (persistentFloatingBarText) {
        floatingBar.textContent = persistentFloatingBarText
        floatingBar.style.display = 'block'
        return
      }

      floatingBar.style.display = 'none'
    }, FEEDBACK_DURATION)
  }

  const showPersistentFloatingBar = (text) => {
    if (floatingBarTimer) {
      clearTimeout(floatingBarTimer)
      floatingBarTimer = 0
    }
    if (!floatingBar) return

    persistentFloatingBarText = text
    floatingBar.textContent = text
    floatingBar.style.display = 'block'
  }

  const hidePersistentFloatingBar = () => {
    persistentFloatingBarText = ''
    if (floatingBar) floatingBar.style.display = 'none'
  }

  const TOOLTIP_HOVER_GRACE = 100

  const getTooltip = () => {
    let element = $('#yt-player-tweaks-tooltip')

    if (!element && moviePlayer) {
      element = document.createElement('div')
      element.id = 'yt-player-tweaks-tooltip'
      element.className = 'ytp-tooltip ytp-bottom'
      element.setAttribute('role', 'tooltip')
      element.dataset.visible = 'false'
      element.dataset.hasKey = 'false'

      const wrapper = document.createElement('div')
      wrapper.className = 'ytp-tooltip-text-wrapper'

      const bottomText = document.createElement('div')
      bottomText.className = 'ytp-tooltip-bottom-text'

      const text = document.createElement('span')
      text.className = 'ytp-tooltip-text'

      const key = document.createElement('div')
      key.className = 'ytp-tooltip-keyboard-shortcut'

      bottomText.append(text, key)
      wrapper.appendChild(bottomText)
      element.appendChild(wrapper)
      moviePlayer.appendChild(element)
    }

    if (!element) return null
    tooltipText = element.querySelector('.ytp-tooltip-text')
    tooltipKey = element.querySelector('.ytp-tooltip-bottom-text > .ytp-tooltip-keyboard-shortcut')

    return element
  }

  const positionTooltip = (button) => {
    if (!moviePlayer || !tooltip) return
    const playerRect = moviePlayer.getBoundingClientRect()
    const buttonRect = button.getBoundingClientRect()
    const tooltipRect = tooltip.getBoundingClientRect()

    const centeredLeft =
      buttonRect.left -
      playerRect.left +
      buttonRect.width / 2 -
      tooltipRect.width / 2

    const left = Math.max(
      8,
      Math.min(centeredLeft, playerRect.width - tooltipRect.width - 8)
    )

    const top = Math.max(
      8,
      buttonRect.top - playerRect.top - tooltipRect.height - TOOLTIP_VERTICAL_GAP
    )

    tooltip.style.left = `${left}px`
    tooltip.style.top = `${top}px`
  }

  const showTooltip = (button, text, key = '') => {
    if (!tooltip || !tooltipText || !tooltipKey) return
    clearTimeout(tooltipHideTimer)
    tooltipHideTimer = 0
    if (tooltipButton && tooltipButton !== button) {
      tooltipButton.removeAttribute?.('aria-describedby')
    }
    tooltipButton = button
    if (tooltip.id) button?.setAttribute?.('aria-describedby', tooltip.id)

    tooltipText.textContent = text
    tooltipKey.textContent = key
    tooltip.dataset.hasKey = String(Boolean(key))
    tooltip.dataset.visible = 'true'

    if (tooltipFrame) cancelAnimationFrame(tooltipFrame)
    tooltipFrame = requestAnimationFrame(() => {
      tooltipFrame = 0
      if (!tooltip || tooltip.dataset.visible !== 'true') return
      positionTooltip(button)
    })
  }

  const hideTooltip = () => {
    clearTimeout(tooltipHideTimer)
    tooltipHideTimer = 0
    if (tooltipFrame) {
      cancelAnimationFrame(tooltipFrame)
      tooltipFrame = 0
    }
    if (tooltipButton) {
      tooltipButton.removeAttribute?.('aria-describedby')
      tooltipButton = null
    }
    if (tooltip) tooltip.dataset.visible = 'false'
  }

  const scheduleHideTooltip = () => {
    clearTimeout(tooltipHideTimer)
    tooltipHideTimer = setTimeout(() => {
      tooltipHideTimer = 0
      hideTooltip()
    }, TOOLTIP_HOVER_GRACE)
  }

  const clearScreenshotWorkerIdleTimer = () => {
    if (screenshotWorkerIdleTimer) {
      clearTimeout(screenshotWorkerIdleTimer)
      screenshotWorkerIdleTimer = 0
    }
  }

  const stopScreenshotWorker = (error, disable = false) => {
    clearScreenshotWorkerIdleTimer()
    screenshotWorker?.terminate()
    screenshotWorker = null
    if (disable) screenshotWorkerAvailable = false

    for (const { reject, timer } of screenshotWorkerJobs.values()) {
      clearTimeout(timer)
      reject(error)
    }
    screenshotWorkerJobs.clear()
  }

  const scheduleScreenshotWorkerIdleStop = () => {
    clearScreenshotWorkerIdleTimer()
    if (!screenshotWorker || screenshotInFlight || screenshotWorkerJobs.size > 0) return
    screenshotWorkerIdleTimer = setTimeout(() => {
      screenshotWorkerIdleTimer = 0
      if (!screenshotInFlight && screenshotWorkerJobs.size === 0 && screenshotWorker) {
        stopScreenshotWorker(new Error('Screenshot worker idle timeout'))
      }
    }, SCREENSHOT_WORKER_IDLE_MS)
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
      let queue = Promise.resolve()

      const encode = async ({ id, frame, width, height }) => {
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
        }
      }

      self.onmessage = ({ data }) => {
        queue = queue.then(() => encode(data))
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
        if (screenshotWorkerJobs.size === 0) scheduleScreenshotWorkerIdleStop()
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
    clearScreenshotWorkerIdleTimer()
    const id = ++screenshotWorkerJobId

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        stopScreenshotWorker(new Error('Screenshot worker timed out'), true)
      }, SCREENSHOT_WORKER_TIMEOUT)
      screenshotWorkerJobs.set(id, { resolve, reject, timer })

      try {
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

  const encodeScreenshot = async () => {
    const source = videoPlayer
    const width = source.videoWidth
    const height = source.videoHeight
    let frame

    try {
      const worker = getScreenshotWorker()
      if (!worker) {
        return encodeScreenshotOnMainThread(source, width, height)
      }

      if (typeof VideoFrame === 'function') {
        try {
          frame = new VideoFrame(source)
        } catch (_) {}
      }
      if (!frame) frame = await createImageBitmap(source)

      return await encodeScreenshotInWorker(worker, frame, width, height)
    } catch (_) {
      return encodeScreenshotOnMainThread(frame || source, width, height)
    } finally {
      frame?.close()
    }
  }

  const buildScreenshotFilename = (rawTitle, currentTime) => {
    const cleanedTitle = String(rawTitle || '')
      .replace(/[\x00-\x1f\x7f\/\\:*?"<>|]/g, '_')
      .replace(/^[.\s]+|[.\s]+$/g, '')
    const stem = [...(cleanedTitle || 'YouTube')].slice(0, 120).join('').replace(/[.\s]+$/g, '') || 'YouTube'
    return `${stem} - ${timeFormat(currentTime)}.png`
  }

  const screenShot = () => {
    const cfg = getExtConfig()
    if (
      !cfg.playerEnabled ||
      !cfg.screenshotEnabled ||
      screenshotInFlight ||
      !videoPlayer ||
      !videoPlayer.videoWidth ||
      !videoPlayer.videoHeight
    ) {
      return
    }

    screenshotInFlight = true

    const currentTime =
      Number(progressBar?.getAttribute('aria-valuenow')) ||
      Number(videoPlayer.currentTime) ||
      0

    const rawTitle =
      videoTitle?.textContent?.trim() ||
      document.title.replace(/\s*-\s*YouTube$/, '') ||
      'YouTube'

    const downloadName = buildScreenshotFilename(rawTitle, currentTime)

    const blobPromise = encodeScreenshot().finally(() => {
      screenshotInFlight = false
      if (screenshotWorker && screenshotWorkerJobs.size === 0) {
        scheduleScreenshotWorkerIdleStop()
      }
    })

    try {
      navigator.clipboard
        .write([new ClipboardItem({ 'image/png': blobPromise })])
        .catch(() => {})
    } catch (_) {}

    blobPromise.then(async (blob) => {
      if (!blob) return

      const latestCfg = getExtConfig()
      if (
        latestCfg.screenshotUseSubfolder &&
        latestCfg.screenshotSubfolder &&
        typeof ext?.prepareScreenshotDownload === 'function'
      ) {
        try {
          await ext.prepareScreenshotDownload(downloadName, latestCfg.screenshotSubfolder)
        } catch (_) {}
      }

      const objectUrl = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = objectUrl
      link.download = downloadName
      link.hidden = true

      try {
        ;(document.body || document.documentElement).appendChild(link)
        link.click()
      } finally {
        link.remove()
        setTimeout(() => URL.revokeObjectURL(objectUrl), 10000)
      }
    }).catch((error) => {
      console.warn('[YouTube Player Tweaks] Screenshot failed:', error)
      if (floatingBar?.isConnected) {
        floatingBarTimer = showFloatingBar(floatingBarTimer, '截圖失敗，請再試一次')
      }
    })
  }

  const isLivePlayback = () =>
    Boolean(moviePlayer?.getVideoData?.()?.isLive)

  const getBufferedRangeHealth = () => {
    if (!videoPlayer?.buffered?.length) return null

    const currentTime = videoPlayer.currentTime

    for (let index = videoPlayer.buffered.length - 1; index >= 0; index--) {
      const start = videoPlayer.buffered.start(index)
      const end = videoPlayer.buffered.end(index)

      if (start <= currentTime && currentTime <= end) {
        return Math.max(0, end - currentTime)
      }
    }

    return null
  }

  const getProgressBufferHealth = () => {
    const progressState = moviePlayer?.getProgressState?.()

    if (
      Number.isFinite(progressState?.loaded) &&
      Number.isFinite(progressState?.current)
    ) {
      return Math.max(0, progressState.loaded - progressState.current)
    }

    return null
  }

  const getLiveBufferHealth = () => {
    const bufferedHealth = getBufferedRangeHealth()

    if (Number.isFinite(bufferedHealth)) return bufferedHealth

    return getProgressBufferHealth()
  }

  const getPlaybackRate = () => {
    const playerRate = Number(moviePlayer?.getPlaybackRate?.())

    if (Number.isFinite(playerRate)) return playerRate

    return Number(videoPlayer?.playbackRate)
  }

  const setPlaybackRate = (rate) => {
    if (!Number.isFinite(rate)) return

    try {
      moviePlayer?.setPlaybackRate?.(rate)
    } catch (_) {}

    if (videoPlayer) {
      videoPlayer.playbackRate = rate
    }
  }

  const restorePlaybackRate = (rate) => {
    setPlaybackRate(Number.isFinite(rate) ? rate : 1)
  }

  const updateLiveButtonState = () => {
    if (!liveBtn) return

    liveBtn.setAttribute('aria-pressed', String(Boolean(liveCatchupTimer)))
  }

  const stopLiveCatchup = (message = '', restoreRate = true) => {
    if (liveCatchupTimer) {
      clearInterval(liveCatchupTimer)
      liveCatchupTimer = 0
    }

    if (
      restoreRate &&
      Number.isFinite(liveCatchupPreviousRate)
    ) {
      restorePlaybackRate(liveCatchupPreviousRate)
    }

    liveCatchupPreviousRate = null
    updateLiveButtonState()
    hidePersistentFloatingBar()

    if (message) {
      floatingBarTimer = showFloatingBar(floatingBarTimer, message)
    }
  }

  const runLiveCatchupStep = () => {
    const cfg = getExtConfig()
    if (
      !cfg.playerEnabled ||
      !cfg.liveCatchupEnabled ||
      !isLivePlayback() ||
      !videoPlayer ||
      videoPlayer.paused ||
      videoPlayer.ended
    ) {
      stopLiveCatchup('', true)
      return
    }

    const bufferHealth = getLiveBufferHealth()
    if (!Number.isFinite(bufferHealth)) return

    if (bufferHealth <= cfg.liveCatchupTargetBuffer) {
      stopLiveCatchup('最低延遲', true)
      return
    }

    if (Number(videoPlayer.playbackRate) !== cfg.liveCatchupRate) {
      setPlaybackRate(cfg.liveCatchupRate)
    }
  }

  const toggleLiveCatchup = () => {
    const cfg = getExtConfig()
    if (!cfg.playerEnabled || !cfg.liveCatchupEnabled || !isLivePlayback()) return

    if (liveCatchupTimer) {
      stopLiveCatchup('停止追直播', true)
      return
    }

    const bufferHealth = getLiveBufferHealth()
    if (!Number.isFinite(bufferHealth)) return

    if (bufferHealth <= cfg.liveCatchupTargetBuffer) {
      floatingBarTimer = showFloatingBar(floatingBarTimer, '已是最低延遲')
      return
    }

    liveCatchupPreviousRate = getPlaybackRate()
    liveCatchupTimer = setInterval(runLiveCatchupStep, LIVE_CATCHUP_INTERVAL)

    updateLiveButtonState()
    runLiveCatchupStep()
    if (liveCatchupTimer) showPersistentFloatingBar('追直播中')
  }

  const syncVolumeGain = () => {
    if (!volumeGain) return
    const cfg = getExtConfig()
    if (!cfg.playerEnabled || !cfg.wheelVolumeEnabled) {
      volumeGain.gain.value = 1
      return
    }

    const rawVolume = typeof moviePlayer?.getVolume === 'function'
      ? Number(moviePlayer.getVolume())
      : videoPlayer
        ? Math.round(Number(videoPlayer.volume) * 100)
        : NaN
    if (!Number.isFinite(rawVolume)) return

    const volume = Math.max(0, Math.min(100, rawVolume))
    volumeGain.gain.value = cfg.maxVolumeGain * volume / 100
  }

  const bindVolumeActivation = () => {
    if (volumeActivationBound) return
    volumeActivationBound = true
    const activate = () => {
      if (!volumeAudioContext) return
      const resumeAndApply = () => {
        if (volumeAudioContext?.state !== 'running') return
        const cfg = getExtConfig()
        if (cfg.playerEnabled && cfg.wheelVolumeEnabled && volumeGainEnabled && (pendingVolumeTarget || videoPlayer)) {
          pendingVolumeTarget = null
          ensureVolumeGain()
        }
        document.removeEventListener?.('pointerdown', activate, true)
        document.removeEventListener?.('keydown', activate, true)
        volumeActivationBound = false
      }
      if (volumeAudioContext.state === 'suspended') {
        volumeAudioContext.resume().then(resumeAndApply).catch(() => {})
      } else {
        resumeAndApply()
      }
    }
    document.addEventListener('pointerdown', activate, { capture: true, passive: true })
    document.addEventListener('keydown', activate, { capture: true, passive: true })
  }

  const ensureVolumeGain = () => {
    const cfg = getExtConfig()
    if (!cfg.playerEnabled || !cfg.wheelVolumeEnabled) {
      if (volumeGain) volumeGain.gain.value = 1
      return
    }
    volumeGainEnabled = true
    const AudioContextClass = pageWindow.AudioContext || pageWindow.webkitAudioContext
    if (!AudioContextClass || !videoPlayer || failedVolumeVideos.has(videoPlayer)) return

    let source
    try {
      const sourceUrl = videoPlayer.currentSrc
      const pageLocation = pageWindow.location || location
      if (sourceUrl && pageLocation && new URL(sourceUrl, pageLocation.href).origin !== pageLocation.origin) return

      if (!volumeAudioContext) {
        volumeAudioContext = new AudioContextClass()
        volumeGain = volumeAudioContext.createGain()
        volumeGain.connect(volumeAudioContext.destination)
      }

      if (volumeAudioContext.state === 'suspended') {
        volumeAudioContext.resume().then(() => {
          const latestCfg = getExtConfig()
          if (
            latestCfg.playerEnabled &&
            latestCfg.wheelVolumeEnabled &&
            volumeAudioContext?.state === 'running' &&
            volumeGainEnabled &&
            videoPlayer
          ) {
            pendingVolumeTarget = null
            ensureVolumeGain()
          }
        }).catch(() => {})
      }

      if (volumeAudioContext.state !== 'running') {
        pendingVolumeTarget = videoPlayer
        bindVolumeActivation()
        return
      }

      const cachedSource = volumeSources.get(videoPlayer)
      if (!cachedSource || volumeSource !== cachedSource) {
        volumeSource?.disconnect()
        volumeSource = cachedSource
        if (!volumeSource) {
          source = volumeAudioContext.createMediaElementSource(videoPlayer)
          volumeSource = source
          volumeSources.set(videoPlayer, volumeSource)
        }
        volumeSource.connect(volumeGain)
      }

      syncVolumeGain()
    } catch (_) {
      if (source) {
        try {
          source.disconnect()
          source.connect(volumeAudioContext.destination)
        } catch (_) {}
      }
      if (!volumeSources.has(videoPlayer)) failedVolumeVideos.add(videoPlayer)
    }
  }

  const changeVolume = (event) => {
    event.preventDefault()

    let volume = moviePlayer.getVolume()
    moviePlayer.unMute(true)

    volume = event.deltaY < 0 ? volume + 5 : volume - 5
    volume = Math.max(0, Math.min(100, volume))

    moviePlayer.setVolume(volume, true)
    ensureVolumeGain()
    floatingBarTimer = showFloatingBar(floatingBarTimer, String(volume))
  }

  const changeSpeed = (event) => {
    event.preventDefault()
    event.stopPropagation()

    if (liveCatchupTimer) {
      stopLiveCatchup('', false)
    }

    let playbackRate = getPlaybackRate()
    playbackRate =
      event.deltaY < 0
        ? Math.min(16, playbackRate + 0.1)
        : Math.max(0.1, playbackRate - 0.1)

    playbackRate = Number(playbackRate.toFixed(1))
    setPlaybackRate(playbackRate)

    floatingBarTimer = showFloatingBar(floatingBarTimer, `${playbackRate}x`)
  }

  const resetSpeed = () => {
    if (liveCatchupTimer) {
      stopLiveCatchup('', false)
    }

    setPlaybackRate(1)
    floatingBarTimer = showFloatingBar(floatingBarTimer, '1x')
  }

  const createIconButton = ({ className, ariaLabel, path, viewBox }) => {
    const button = document.createElement('button')
    button.className = `${className} ytp-button`
    button.setAttribute('aria-label', ariaLabel)

    const svg = document.createElementNS(SVG_NS, 'svg')
    svg.setAttribute('height', '24')
    svg.setAttribute('viewBox', viewBox)
    svg.setAttribute('width', '24')

    const svgPath = document.createElementNS(SVG_NS, 'path')
    svgPath.setAttribute('d', path)
    svgPath.setAttribute('fill', 'white')

    svg.appendChild(svgPath)
    button.appendChild(svg)

    return button
  }

  const updateLiveButtonVisibility = () => {
    if (!liveBtn) return

    const shouldShow = isLivePlayback()
    liveBtn.hidden = !shouldShow

    if (!shouldShow && liveCatchupTimer) {
      stopLiveCatchup('', true)
    }
  }

  const getLiveTooltipText = () =>
    liveCatchupTimer ? '停止追直播' : '最低延遲'

  const bindTooltipEvents = (button, getLabel, shortcut, signal) => {
    const show = (event) => showTooltip(event.currentTarget, getLabel(), shortcut)
    button.addEventListener('mouseenter', show, { signal })
    button.addEventListener('mouseleave', scheduleHideTooltip, { signal })
    button.addEventListener('focus', show, { signal })
    button.addEventListener('blur', hideTooltip, { signal })
  }

  const bindControlButton = (button, type, signal) => {
    if (button.dataset.yttBound === 'true') return
    button.dataset.yttBound = 'true'
    if (type === 'live') {
      button.addEventListener('click', toggleLiveCatchup, { signal })
      bindTooltipEvents(button, getLiveTooltipText, '', signal)
    } else if (type === 'photo') {
      button.addEventListener('click', screenShot, { signal })
      bindTooltipEvents(button, () => '截圖', 'S', signal)
    } else if (type === 'speed') {
      button.addEventListener('click', resetSpeed, { signal })
      button.addEventListener('wheel', changeSpeed, { passive: false, signal })
      bindTooltipEvents(button, () => '播放速度', '', signal)
    }
  }

  const syncControlButtons = () => {
    const cfg = getExtConfig()
    const buttonGroup = sizeBtn?.parentElement
    if (!buttonGroup) return

    liveBtn = $('button.ytp-live-catchup-button')
    speedBtn = $('button.ytp-speed-button')
    photoBtn = $('button.ytp-photo-button')

    if (!cfg.playerEnabled || !cfg.liveCatchupEnabled) {
      if (liveCatchupTimer) stopLiveCatchup('', true)
      if (tooltipButton && tooltipButton === liveBtn) hideTooltip()
      liveBtn?.remove()
      liveBtn = null
    } else {
      if (!liveBtn) {
        liveBtn = createIconButton({
          className: 'ytp-live-catchup-button',
          ariaLabel: '最低延遲',
          path: data.svg.live,
          viewBox: '3 3 18 18',
        })
      }
      if (watchButtonsSignal) bindControlButton(liveBtn, 'live', watchButtonsSignal)
    }

    if (!cfg.playerEnabled || !cfg.speedButtonEnabled) {
      if (tooltipButton && tooltipButton === speedBtn) hideTooltip()
      speedBtn?.remove()
      speedBtn = null
    } else {
      if (!speedBtn) {
        speedBtn = createIconButton({
          className: 'ytp-speed-button',
          ariaLabel: '播放速度',
          path: data.svg.speed,
          viewBox: '55 -905 850 850',
        })
      }
      if (watchButtonsSignal) bindControlButton(speedBtn, 'speed', watchButtonsSignal)
    }

    if (!cfg.playerEnabled || !cfg.screenshotEnabled) {
      if (tooltipButton && tooltipButton === photoBtn) hideTooltip()
      photoBtn?.remove()
      photoBtn = null
    } else {
      if (!photoBtn) {
        photoBtn = createIconButton({
          className: 'ytp-photo-button',
          ariaLabel: '截圖',
          path: data.svg.photo,
          viewBox: '30 -930 900 900',
        })
      }
      if (watchButtonsSignal) bindControlButton(photoBtn, 'photo', watchButtonsSignal)
    }

    // Desired order before sizeBtn: [liveBtn, speedBtn, photoBtn]
    for (const btn of [liveBtn, speedBtn, photoBtn]) {
      if (!btn) continue
      if (btn.parentElement !== buttonGroup || btn.nextElementSibling !== sizeBtn) {
        buttonGroup.insertBefore(btn, sizeBtn)
      }
    }

    if (liveBtn) updateLiveButtonVisibility()
  }

  const handleWheelCapture = (event) => {
    const cfg = getExtConfig()
    if (!cfg.playerEnabled || !cfg.wheelVolumeEnabled) return
    if (!container || !moviePlayer || event.ctrlKey || event.deltaY === 0) return

    const target = event.target
    if (!(target instanceof Node)) return

    if (container.contains(target)) {
      event.stopImmediatePropagation()
      changeVolume(event)
    }
  }

  const SHORTS_REEL_SELECTOR = 'ytd-reel-video-renderer, ytd-reel-video-renderer-cow'
  const SHORTS_ACTIVE_REEL_SELECTOR =
    'ytd-reel-video-renderer[is-active], ytd-reel-video-renderer-cow[is-active]'

  const handleShortsWheel = (event) => {
    const cfg = getExtConfig()
    if (!cfg.playerEnabled || !cfg.wheelVolumeEnabled) return
    if (!isShortsPage() || event.ctrlKey || event.deltaY === 0) return
    if (!(event.target instanceof Node) || isEditableTarget(eventTarget(event))) return

    const shorts = event.target.closest?.('ytd-shorts')
    if (!shorts) return

    for (const player of shorts.querySelectorAll('.html5-video-player')) {
      const reel = player.closest(SHORTS_REEL_SELECTOR)
      const area = reel?.querySelector('#short-video-container') || player
      const rect = area.getBoundingClientRect()
      if (
        rect.width <= 0 || rect.height <= 0 ||
        event.clientX < rect.left || event.clientX >= rect.right ||
        event.clientY < rect.top || event.clientY >= rect.bottom
      ) continue

      const activeVideo = player.querySelector('video')
      if (
        !activeVideo ||
        typeof player.getVolume !== 'function' ||
        typeof player.setVolume !== 'function' ||
        typeof player.unMute !== 'function'
      ) continue

      if (moviePlayer !== player) {
        if (floatingBarTimer) clearTimeout(floatingBarTimer)
        floatingBarTimer = 0
        if (floatingBar) floatingBar.style.display = 'none'
      }

      moviePlayer = player
      videoPlayer = activeVideo
      floatingBar = getFloatingBar()
      event.stopImmediatePropagation()
      changeVolume(event)
      return
    }
  }

  const SHORTS_PANEL_COMMENTS = 'engagement-panel-comments-section'
  const SHORTS_PANEL_DESCRIPTION = 'engagement-panel-structured-description'
  const SHORTS_PANEL_EXPANDED = 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED'
  const SHORTS_MIN_SIDE_PANEL_WIDTH = 960
  const SHORTS_AUTO_OPEN_MAX_ATTEMPTS = 12
  const SHORTS_MISSING_POLL_MAX = 24
  const SHORTS_AUTO_OPEN_RETRY_MS = 250
  const SHORTS_DESC_FALLBACK_MS = 180
  const SHORTS_AUTO_TITLE_RETRY_MS = 250
  const SHORTS_DESC_MENU_POLL_MS = 50
  const SHORTS_DESC_MENU_MAX_POLLS = 8
  const SHORTS_PENDING_GRACE_MS = 900

  const SHORTS_COMMENT_PATH_RE = /^(?:M1 6a4 4 0 014-4h14|M20 2H4|M8 7h8|M18 4H6)/
  const SHORTS_COMMENT_LABEL_RE = /comment|留言|コメント|评论|댓글/i
  const SHORTS_MORE_ACTIONS_LABEL_RE = /more actions|其他動作|その他の操作|更多操作|더보기/i
  const SHORTS_THREE_DOTS_PATH_RE = /^(?:M12 16\.5|M12 4a2|M12 8c1\.1)/
  const SHORTS_DESC_PATH_RE = /^M4 5a1 1 0 000 2h16/
  const SHORTS_DESC_TEXT_RE = /^(description|說明|説明|简介|설명)$/i

  let shortsPanelDismissed = false
  let activeShortsSession = null

  const getShortKey = () => {
    const match = location.pathname.match(/^\/shorts\/([^/?#]+)/)
    return match ? match[1] : location.pathname
  }

  const getActiveShortsReel = (shorts) => {
    if (!shorts) return null
    const explicit = shorts.querySelector(SHORTS_ACTIVE_REEL_SELECTOR)
    if (explicit) return explicit
    const reels = shorts.querySelectorAll(SHORTS_REEL_SELECTOR)
    if (reels.length === 1) return reels[0]
    if (!reels.length) return null
    const bounds = shorts.querySelector('#shorts-container')?.getBoundingClientRect?.()
    if (!bounds || bounds.width <= 0 || bounds.height <= 0) return reels[0]

    let bestReel = reels[0]
    let bestOverlap = -1
    for (const reel of reels) {
      const target = reel.querySelector('#short-video-container') || reel
      const rect = target.getBoundingClientRect?.()
      if (!rect) continue
      const overlapX = Math.max(0, Math.min(rect.right, bounds.right) - Math.max(rect.left, bounds.left))
      const overlapY = Math.max(0, Math.min(rect.bottom, bounds.bottom) - Math.max(rect.top, bounds.top))
      const overlap = overlapX * overlapY
      if (overlap > bestOverlap) {
        bestOverlap = overlap
        bestReel = reel
      }
    }
    return bestReel
  }

  const getExpandedShortsPanel = (shorts) => {
    const root = shorts?.querySelector('#anchored-panel') || shorts
    if (!root) return null
    for (const panel of root.querySelectorAll('ytd-engagement-panel-section-list-renderer')) {
      if (panel.getAttribute('visibility') === SHORTS_PANEL_EXPANDED) return panel
    }
    return null
  }

  const isControlDisabled = (element) =>
    !element ||
    Boolean(element.disabled) ||
    element.hasAttribute?.('disabled') ||
    element.getAttribute?.('aria-disabled') === 'true'

  const findShortsCommentsButton = (reel, shorts) => {
    const scope = reel || shorts
    if (!scope) return null
    const legacy = scope.querySelector('#comments-button button') || scope.querySelector('#comments-button')
    if (legacy) return legacy

    const actionBar =
      reel?.querySelector('reel-action-bar-view-model') ||
      shorts?.querySelector('reel-action-bar-view-model')
    if (!actionBar) return null

    const candidates = []
    for (const button of actionBar.querySelectorAll('button')) {
      if (!button.closest?.('button-view-model')) continue
      if (button.closest?.('like-button-view-model, dislike-button-view-model, pivot-button-view-model')) {
        continue
      }
      candidates.push(button)
    }

    for (const button of candidates) {
      for (const path of button.querySelectorAll('path')) {
        const d = path.getAttribute?.('d') || ''
        if (SHORTS_COMMENT_PATH_RE.test(d)) return button
      }
    }

    for (const button of candidates) {
      const label = button.getAttribute?.('aria-label') || ''
      if (SHORTS_COMMENT_LABEL_RE.test(label)) return button
    }

    return candidates[0] || null
  }

  const findShortsDescriptionTitleTarget = (reel, shorts) => {
    const scope = reel || shorts
    if (!scope) return null
    return (
      scope.querySelector('yt-shorts-video-title-view-model h1[role="link"]') ||
      scope.querySelector('.ytShortsVideoTitleViewModelShortsVideoTitle') ||
      scope.querySelector('yt-shorts-video-title-view-model')
    )
  }

  const SHORTS_PLAYER_CHROME_SELECTOR =
    '.html5-video-player, #shorts-player, .ytp-overlays-container, .ytp-chrome-top, .ytp-chrome-bottom'

  const isPlayerChromeButton = (button) =>
    !button ||
    Boolean(button.closest?.(SHORTS_PLAYER_CHROME_SELECTOR)) ||
    /\bytp-/.test(button.className || '')

  const isElementHiddenAttrOrStyle = (element) =>
    !element ||
    Boolean(element.hidden) ||
    Boolean(element.hasAttribute?.('hidden')) ||
    element.getAttribute?.('aria-hidden') === 'true' ||
    element.style?.display === 'none' ||
    element.style?.visibility === 'hidden'

  const isElementVisible = (element) => {
    if (isElementHiddenAttrOrStyle(element)) return false
    const rect = element.getBoundingClientRect?.()
    return Boolean(rect && rect.width > 0 && rect.height > 0)
  }

  const pickBestButton = (candidates) => {
    for (const button of candidates) {
      if (isElementVisible(button)) return button
    }
    for (const button of candidates) {
      if (!isElementHiddenAttrOrStyle(button)) return button
    }
    return null
  }

  const findShortsMoreActionsButton = (reel, shorts) => {
    const scope = reel || shorts
    if (!scope) return null

    const excludedSelector =
      'reel-action-bar-view-model, .ytReelPlayerOverlayViewModelMetadataContainer, #anchored-panel'

    const menuButtons = []
    for (const button of scope.querySelectorAll(
      'ytd-shorts-player-controls #menu-button button, .ytdReelVideoRendererPlayerControls #menu-button button, #menu-button button'
    )) {
      if (isPlayerChromeButton(button) || button.closest?.(excludedSelector)) continue
      menuButtons.push(button)
    }
    const preferred = pickBestButton(menuButtons)
    if (preferred) return preferred

    const fallbackButtons = []
    for (const button of scope.querySelectorAll('button')) {
      if (isPlayerChromeButton(button) || button.closest?.(excludedSelector)) continue
      const label = button.getAttribute?.('aria-label') || ''
      const hasDotsPath = [...button.querySelectorAll('path')].some((path) =>
        SHORTS_THREE_DOTS_PATH_RE.test(path.getAttribute?.('d') || '')
      )
      if (SHORTS_MORE_ACTIONS_LABEL_RE.test(label) || hasDotsPath) {
        fallbackButtons.push(button)
      }
    }
    return pickBestButton(fallbackButtons)
  }

  const isDropdownVisible = (dropdown) => {
    if (!dropdown || dropdown.hasAttribute?.('hidden')) return false
    if (dropdown.getAttribute?.('aria-hidden') === 'true') return false
    if (dropdown.style?.display === 'none') return false
    return true
  }

  const findDescriptionMenuItem = ({ allowFirstFallback = true } = {}) => {
    const menus = []
    const dropdowns = [...document.querySelectorAll('tp-yt-iron-dropdown')]
    for (const dropdown of dropdowns) {
      if (!isDropdownVisible(dropdown)) continue
      const menu = dropdown.querySelector('yt-list-view-model[role="menu"]')
      if (menu) menus.push(menu)
    }
    if (!dropdowns.length) {
      const fallbackMenu = document.querySelector('yt-list-view-model[role="menu"]')
      if (fallbackMenu && isDropdownVisible(fallbackMenu)) menus.push(fallbackMenu)
    }

    for (const menu of menus) {
      const items = menu.querySelectorAll('yt-list-item-view-model')
      if (!items.length) continue
      for (const item of items) {
        for (const path of item.querySelectorAll('path')) {
          const d = path.getAttribute?.('d') || ''
          if (SHORTS_DESC_PATH_RE.test(d)) {
            return item.querySelector('button, [role="menuitem"]') || item
          }
        }
      }
      for (const item of items) {
        const text = (item.textContent || '').trim()
        if (SHORTS_DESC_TEXT_RE.test(text)) {
          return item.querySelector('button, [role="menuitem"]') || item
        }
      }
      if (allowFirstFallback) {
        const first = items[0]
        return first.querySelector('button, [role="menuitem"]') || first
      }
    }
    return null
  }

  const findNativePanelCloseButton = (panel) => {
    if (!panel) return null
    return (
      panel.querySelector('#visibility-button button') ||
      panel.querySelector('yt-video-title-header-view-model .ytVideoTitleHeaderViewModelHeaderButton button') ||
      panel.querySelector('yt-floating-button-view-model button')
    )
  }

  const canAutoOpenShortsPanel = (shorts, reel) => {
    if (!shorts || !shorts.querySelector('#anchored-panel')) return false
    if (document.visibilityState === 'hidden') return false
    if (shortsPanelDismissed) return false
    if (
      document.fullscreenElement ||
      shorts.hasAttribute('is-fullscreen') ||
      reel?.hasAttribute('is-fullscreen')
    ) {
      return false
    }
    if (
      shorts.hasAttribute('small-screen-persistent-panel') ||
      isElementVisible(shorts.querySelector('#anchored-panel-scrim'))
    ) {
      return false
    }
    const width = window.innerWidth
    if (Number.isFinite(width) && width > 0 && width < SHORTS_MIN_SIDE_PANEL_WIDTH) {
      return false
    }
    return true
  }

  const startShortsPanelController = (signal) => {
    let frame = 0
    let currentShortKey = getShortKey()
    let currentActiveReel = null
    let desiredTab = 'description'
    let pendingTarget = null
    let pendingUntil = 0
    let autoOpenAttempts = 0
    let missingButtonPolls = 0
    let autoOpenExhausted = false
    let autoOpenMenuFallbackUsed = false
    let waitingAutoRetry = false
    let autoOpenTimer = 0
    let menuFallbackTimer = 0
    let menuPollTimer = 0
    let internalClick = false
    let lastActiveTab = null

    const tabBar = document.createElement('div')
    tabBar.id = 'yt-shorts-panel-tabs'
    tabBar.hidden = true

    const tablist = document.createElement('div')
    tablist.className = 'yt-shorts-panel-tablist'
    tablist.setAttribute('role', 'tablist')
    tablist.setAttribute('focusgroup', 'tablist nomemory')
    tablist.setAttribute('aria-label', 'Shorts 面板')

    const makeTab = (id, label, selected) => {
      const tab = document.createElement('button')
      tab.type = 'button'
      tab.className = 'yt-shorts-panel-tab'
      tab.setAttribute('role', 'tab')
      tab.dataset.tab = id
      tab.setAttribute('aria-selected', String(selected))
      tab.setAttribute('tabindex', selected ? '0' : '-1')
      if (selected) tab.setAttribute('focusgroupstart', '')
      tab.textContent = label
      return tab
    }

    const descTab = makeTab('description', '影片資訊', true)
    const commentsTab = makeTab('comments', '留言', false)
    const tabs = [descTab, commentsTab]
    tablist.append(descTab, commentsTab)

    const closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.className = 'yt-shorts-panel-close'
    closeBtn.setAttribute('aria-label', '關閉')

    const closeSvg = document.createElementNS(SVG_NS, 'svg')
    closeSvg.setAttribute('width', '20')
    closeSvg.setAttribute('height', '20')
    closeSvg.setAttribute('viewBox', '0 0 24 24')
    closeSvg.setAttribute('aria-hidden', 'true')
    closeSvg.setAttribute('focusable', 'false')

    const closePath = document.createElementNS(SVG_NS, 'path')
    closePath.setAttribute('d', data.svg.close)
    closePath.setAttribute('fill', 'currentColor')
    closeSvg.appendChild(closePath)
    closeBtn.appendChild(closeSvg)

    tabBar.append(tablist, closeBtn)

    const updateTabSelection = (activeTab) => {
      if (lastActiveTab === activeTab) return
      lastActiveTab = activeTab
      const fallbackTab = activeTab === 'comments' ? commentsTab : descTab
      for (const tab of tabs) {
        const selected = tab.dataset.tab === activeTab
        const focusable = activeTab ? selected : tab === fallbackTab
        const selectedStr = String(selected)
        if (tab.getAttribute('aria-selected') !== selectedStr) {
          tab.setAttribute('aria-selected', selectedStr)
        }
        const nextTabIndex = focusable ? '0' : '-1'
        if (tab.getAttribute('tabindex') !== nextTabIndex) {
          tab.setAttribute('tabindex', nextTabIndex)
        }
        if (selected) {
          if (!tab.hasAttribute('focusgroupstart')) tab.setAttribute('focusgroupstart', '')
        } else if (tab.hasAttribute('focusgroupstart')) {
          tab.removeAttribute('focusgroupstart')
        }
      }
    }

    const clearAutoOpenTimer = () => {
      if (autoOpenTimer) {
        clearTimeout(autoOpenTimer)
        autoOpenTimer = 0
      }
    }

    const clearMenuTimers = () => {
      if (menuFallbackTimer) {
        clearTimeout(menuFallbackTimer)
        menuFallbackTimer = 0
      }
      if (menuPollTimer) {
        clearInterval(menuPollTimer)
        menuPollTimer = 0
      }
    }

    const clearAllTimers = () => {
      clearAutoOpenTimer()
      clearMenuTimers()
    }

    const clearShortsTabsState = (shorts, anchoredPanel) => {
      if (!tabBar.hidden) tabBar.hidden = true
      if (shorts?.hasAttribute('data-yt-shorts-tabs')) {
        shorts.removeAttribute('data-yt-shorts-tabs')
      }
      if (anchoredPanel?.hasAttribute('data-yt-shorts-tabs')) {
        anchoredPanel.removeAttribute('data-yt-shorts-tabs')
      }
    }

    const triggerInternalClick = (element) => {
      if (!element) return
      internalClick = true
      try {
        element.click()
      } finally {
        internalClick = false
      }
    }

    const openComments = (reel, shorts) => {
      const btn = findShortsCommentsButton(reel, shorts)
      if (!btn) return 'missing'
      if (isControlDisabled(btn)) {
        autoOpenExhausted = true
        return 'disabled'
      }
      triggerInternalClick(btn)
      return 'clicked'
    }

    const openDescription = (shorts, reel, { isAuto = false } = {}) => {
      clearMenuTimers()
      if (getExpandedShortsPanel(shorts)?.getAttribute('target-id') === SHORTS_PANEL_DESCRIPTION) {
        return 'expanded'
      }

      const startMenuFallback = () => {
        menuFallbackTimer = 0
        if (signal.aborted || desiredTab !== 'description' || shortsPanelDismissed) return
        const latestShorts = $('ytd-shorts')
        const latestReel = getActiveShortsReel(latestShorts)
        if (getExpandedShortsPanel(latestShorts)?.getAttribute('target-id') === SHORTS_PANEL_DESCRIPTION) {
          sync()
          return
        }
        if (isAuto && autoOpenMenuFallbackUsed) {
          autoOpenExhausted = true
          waitingAutoRetry = false
          return
        }
        const moreBtn = findShortsMoreActionsButton(latestReel, latestShorts)
        if (!moreBtn || isControlDisabled(moreBtn)) {
          if (isAuto) {
            waitingAutoRetry = false
            if (moreBtn) autoOpenExhausted = true
            else scheduleAutoOpenRetry(true)
          }
          return
        }
        if (isAuto) autoOpenMenuFallbackUsed = true
        triggerInternalClick(moreBtn)

        const firstTry = findDescriptionMenuItem({ allowFirstFallback: !isAuto })
        if (firstTry) {
          triggerInternalClick(firstTry)
          if (getExpandedShortsPanel(latestShorts)?.getAttribute('target-id') === SHORTS_PANEL_DESCRIPTION) {
            sync()
            return
          }
          if (isAuto) {
            waitingAutoRetry = true
            scheduleAutoOpenRetry(true)
          }
          return
        }

        let polls = 0
        menuPollTimer = setInterval(() => {
          polls++
          if (
            signal.aborted ||
            desiredTab !== 'description' ||
            shortsPanelDismissed ||
            getExpandedShortsPanel($('ytd-shorts'))?.getAttribute('target-id') === SHORTS_PANEL_DESCRIPTION
          ) {
            clearMenuTimers()
            return
          }
          const item = findDescriptionMenuItem({ allowFirstFallback: !isAuto })
          if (item) {
            clearMenuTimers()
            triggerInternalClick(item)
            if (getExpandedShortsPanel($('ytd-shorts'))?.getAttribute('target-id') === SHORTS_PANEL_DESCRIPTION) {
              sync()
            } else if (isAuto) {
              waitingAutoRetry = true
              scheduleAutoOpenRetry(true)
            }
            return
          }
          if (polls >= SHORTS_DESC_MENU_MAX_POLLS) {
            clearMenuTimers()
            if (isAuto) {
              autoOpenExhausted = true
              waitingAutoRetry = false
            }
          }
        }, SHORTS_DESC_MENU_POLL_MS)
      }

      const titleTarget = findShortsDescriptionTitleTarget(reel, shorts)
      if (titleTarget) {
        triggerInternalClick(titleTarget)
        if (getExpandedShortsPanel(shorts)?.getAttribute('target-id') === SHORTS_PANEL_DESCRIPTION) {
          return 'expanded'
        }
        if (isAuto) {
          menuFallbackTimer = setTimeout(() => {
            menuFallbackTimer = 0
            if (signal.aborted || desiredTab !== 'description' || shortsPanelDismissed) return
            const latestShorts = $('ytd-shorts')
            const latestReel = getActiveShortsReel(latestShorts)
            if (getExpandedShortsPanel(latestShorts)?.getAttribute('target-id') === SHORTS_PANEL_DESCRIPTION) {
              sync()
              return
            }
            const latestTitle = findShortsDescriptionTitleTarget(latestReel, latestShorts)
            if (latestTitle) {
              triggerInternalClick(latestTitle)
              if (getExpandedShortsPanel(latestShorts)?.getAttribute('target-id') === SHORTS_PANEL_DESCRIPTION) {
                sync()
                return
              }
              menuFallbackTimer = setTimeout(startMenuFallback, SHORTS_DESC_FALLBACK_MS)
              return
            }
            startMenuFallback()
          }, SHORTS_AUTO_TITLE_RETRY_MS)
        } else {
          menuFallbackTimer = setTimeout(startMenuFallback, SHORTS_DESC_FALLBACK_MS)
        }
        return 'pending'
      }

      if (
        isAuto &&
        (!reel ||
          !reel.querySelector(
            '.ytReelPlayerOverlayViewModelMetadataContainer, yt-reel-metapanel-view-model'
          ))
      ) {
        return 'missing'
      }

      const moreBtn = findShortsMoreActionsButton(reel, shorts)
      if (!moreBtn) return 'missing'
      if (isControlDisabled(moreBtn)) {
        if (isAuto) autoOpenExhausted = true
        return 'disabled'
      }
      if (isAuto && autoOpenMenuFallbackUsed) {
        autoOpenExhausted = true
        return 'exhausted'
      }

      startMenuFallback()
      return getExpandedShortsPanel(shorts)?.getAttribute('target-id') === SHORTS_PANEL_DESCRIPTION
        ? 'expanded'
        : 'pending'
    }

    const scheduleAutoOpenRetry = (countAttempt) => {
      if (autoOpenTimer || autoOpenExhausted || signal.aborted) return
      if (countAttempt) {
        if (autoOpenAttempts >= SHORTS_AUTO_OPEN_MAX_ATTEMPTS) {
          autoOpenExhausted = true
          waitingAutoRetry = false
          return
        }
        autoOpenAttempts++
      } else {
        if (missingButtonPolls >= SHORTS_MISSING_POLL_MAX) return
        missingButtonPolls++
      }
      autoOpenTimer = setTimeout(() => {
        autoOpenTimer = 0
        waitingAutoRetry = false
        if (!signal.aborted) sync()
      }, SHORTS_AUTO_OPEN_RETRY_MS)
    }

    const ensureDesiredPanel = (shorts, reel) => {
      if (
        desiredTab !== 'description' ||
        autoOpenExhausted ||
        waitingAutoRetry ||
        menuFallbackTimer ||
        menuPollTimer
      ) {
        return
      }
      const status = openDescription(shorts, reel, { isAuto: true })
      if (status === 'expanded') {
        clearAllTimers()
        waitingAutoRetry = false
        autoOpenAttempts = 0
        missingButtonPolls = 0
        return
      }
      if (status === 'disabled' || status === 'exhausted') {
        clearAutoOpenTimer()
        waitingAutoRetry = false
        return
      }
      if (status === 'pending') {
        missingButtonPolls = 0
        waitingAutoRetry = true
        if (!menuFallbackTimer && !menuPollTimer) {
          scheduleAutoOpenRetry(true)
        }
        return
      }
      scheduleAutoOpenRetry(false)
    }

    const sync = () => {
      frame = 0
      if (signal.aborted) return

      const shorts = $('ytd-shorts')
      const activeReel = shorts?.querySelector(SHORTS_ACTIVE_REEL_SELECTOR) || null
      const nextShortKey = getShortKey()
      const reelChanged = Boolean(currentActiveReel && activeReel && activeReel !== currentActiveReel)
      if (activeReel) currentActiveReel = activeReel

      if (nextShortKey !== currentShortKey || reelChanged) {
        currentShortKey = nextShortKey
        desiredTab = 'description'
        pendingTarget = null
        pendingUntil = 0
        autoOpenAttempts = 0
        missingButtonPolls = 0
        autoOpenExhausted = false
        autoOpenMenuFallbackUsed = false
        waitingAutoRetry = false
        clearAllTimers()
      }

      const anchoredPanel = shorts?.querySelector('#anchored-panel')
      if (!shorts || !anchoredPanel) {
        clearShortsTabsState(shorts, anchoredPanel || tabBar.parentElement)
        return
      }

      const reel = getActiveShortsReel(shorts)
      let expandedPanel = getExpandedShortsPanel(shorts)
      let expandedId = expandedPanel?.getAttribute('target-id') || ''

      if (
        desiredTab === 'description' &&
        expandedId !== SHORTS_PANEL_DESCRIPTION &&
        !pendingTarget &&
        canAutoOpenShortsPanel(shorts, reel) &&
        !autoOpenExhausted
      ) {
        ensureDesiredPanel(shorts, reel)
        expandedPanel = getExpandedShortsPanel(shorts)
        expandedId = expandedPanel?.getAttribute('target-id') || ''
      }

      if (!expandedId) {
        clearShortsTabsState(shorts, anchoredPanel)
        return
      }

      if (tabBar.parentElement !== anchoredPanel || anchoredPanel.firstChild !== tabBar) {
        anchoredPanel.insertBefore(tabBar, anchoredPanel.firstChild || null)
      }
      if (!shorts.hasAttribute('data-yt-shorts-tabs')) {
        shorts.setAttribute('data-yt-shorts-tabs', '')
      }
      if (!anchoredPanel.hasAttribute('data-yt-shorts-tabs')) {
        anchoredPanel.setAttribute('data-yt-shorts-tabs', '')
      }
      if (tabBar.hidden) tabBar.hidden = false

      const actualTab =
        expandedId === SHORTS_PANEL_COMMENTS
          ? 'comments'
          : expandedId === SHORTS_PANEL_DESCRIPTION
            ? 'description'
            : ''

      if (actualTab === desiredTab) {
        clearAllTimers()
        waitingAutoRetry = false
        autoOpenAttempts = 0
        missingButtonPolls = 0
      }
      if (pendingTarget && (pendingTarget === actualTab || Date.now() >= pendingUntil)) {
        pendingTarget = null
        pendingUntil = 0
      }

      const displayTab = pendingTarget && Date.now() < pendingUntil ? pendingTarget : actualTab
      updateTabSelection(displayTab)
    }

    const schedule = () => {
      if (!frame && !signal.aborted) frame = requestAnimationFrame(sync)
    }

    tablist.addEventListener('keydown', (event) => {
      const index = tabs.indexOf(event.target)
      if (index === -1) return
      let nextIndex = -1
      if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length
      else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length
      else if (event.key === 'Home') nextIndex = 0
      else if (event.key === 'End') nextIndex = tabs.length - 1
      if (nextIndex === -1) return

      event.preventDefault()
      event.stopPropagation()
      const nextTab = tabs[nextIndex]
      for (const tab of tabs) {
        tab.setAttribute('tabindex', tab === nextTab ? '0' : '-1')
      }
      nextTab.focus?.()
      nextTab.scrollIntoView?.({ block: 'nearest', inline: 'nearest', container: 'nearest' })
    }, { signal })

    commentsTab.addEventListener('click', () => {
      shortsPanelDismissed = false
      desiredTab = 'comments'
      autoOpenExhausted = false
      autoOpenMenuFallbackUsed = false
      waitingAutoRetry = false
      clearAllTimers()
      const shorts = $('ytd-shorts')
      if (getExpandedShortsPanel(shorts)?.getAttribute('target-id') === SHORTS_PANEL_COMMENTS) {
        pendingTarget = null
        pendingUntil = 0
        updateTabSelection('comments')
        commentsTab.scrollIntoView?.({ block: 'nearest', inline: 'nearest', container: 'nearest' })
        sync()
        return
      }
      const reel = getActiveShortsReel(shorts)
      const status = openComments(reel, shorts)
      if (status === 'disabled') {
        pendingTarget = null
        pendingUntil = 0
        sync()
        return
      }
      pendingTarget = 'comments'
      pendingUntil = Date.now() + SHORTS_PENDING_GRACE_MS
      updateTabSelection('comments')
      commentsTab.scrollIntoView?.({ block: 'nearest', inline: 'nearest', container: 'nearest' })
      sync()
    }, { signal })

    descTab.addEventListener('click', () => {
      shortsPanelDismissed = false
      desiredTab = 'description'
      autoOpenExhausted = false
      autoOpenMenuFallbackUsed = false
      waitingAutoRetry = false
      clearAllTimers()
      const shorts = $('ytd-shorts')
      if (getExpandedShortsPanel(shorts)?.getAttribute('target-id') === SHORTS_PANEL_DESCRIPTION) {
        pendingTarget = null
        pendingUntil = 0
        updateTabSelection('description')
        descTab.scrollIntoView?.({ block: 'nearest', inline: 'nearest', container: 'nearest' })
        sync()
        return
      }
      pendingTarget = 'description'
      pendingUntil = Date.now() + SHORTS_PENDING_GRACE_MS
      updateTabSelection('description')
      descTab.scrollIntoView?.({ block: 'nearest', inline: 'nearest', container: 'nearest' })
      const reel = getActiveShortsReel(shorts)
      openDescription(shorts, reel, { isAuto: false })
      sync()
    }, { signal })

    closeBtn.addEventListener('click', () => {
      shortsPanelDismissed = true
      pendingTarget = null
      pendingUntil = 0
      waitingAutoRetry = false
      clearAllTimers()
      const expanded = getExpandedShortsPanel($('ytd-shorts'))
      const nativeClose = findNativePanelCloseButton(expanded)
      if (nativeClose) triggerInternalClick(nativeClose)
      sync()
    }, { signal })

    const onDocumentClick = (event) => {
      if (internalClick) return
      const target = eventTarget(event)
      if (!(target instanceof Node) || tabBar.contains?.(target)) return

      const nativeCloseHost = target.closest?.(
        '#anchored-panel #visibility-button, #anchored-panel .ytVideoTitleHeaderViewModelHeaderButton, #anchored-panel yt-floating-button-view-model'
      )
      if (nativeCloseHost || target.id === 'anchored-panel-scrim') {
        shortsPanelDismissed = true
        pendingTarget = null
        pendingUntil = 0
        waitingAutoRetry = false
        clearAllTimers()
        return
      }

      const shorts = $('ytd-shorts')
      const reel = getActiveShortsReel(shorts)
      const commentsBtn = findShortsCommentsButton(reel, shorts)
      if (commentsBtn && (target === commentsBtn || commentsBtn.contains?.(target))) {
        shortsPanelDismissed = false
        desiredTab = 'comments'
        pendingTarget = 'comments'
        pendingUntil = Date.now() + SHORTS_PENDING_GRACE_MS
        autoOpenExhausted = false
        autoOpenMenuFallbackUsed = false
        waitingAutoRetry = false
        clearAllTimers()
        schedule()
        return
      }

      const dropdownItem = target.closest?.(
        'tp-yt-iron-dropdown yt-list-item-view-model, yt-list-view-model[role="menu"] yt-list-item-view-model'
      )
      if (dropdownItem) {
        const descItem = findDescriptionMenuItem()
        if (descItem && (dropdownItem === descItem || dropdownItem.contains?.(descItem))) {
          shortsPanelDismissed = false
          desiredTab = 'description'
          pendingTarget = 'description'
          pendingUntil = Date.now() + SHORTS_PENDING_GRACE_MS
          autoOpenExhausted = false
          autoOpenMenuFallbackUsed = false
          waitingAutoRetry = false
          clearAutoOpenTimer()
          schedule()
        }
      }
    }

    const isSelfTabBarMutation = (mutation) => {
      if (mutation.type === 'attributes' && mutation.attributeName === 'data-yt-shorts-tabs') {
        return true
      }
      if (mutation.type === 'childList') {
        const nodes = [...(mutation.addedNodes || []), ...(mutation.removedNodes || [])]
        if (
          nodes.length > 0 &&
          nodes.every((node) => node === tabBar || node?.id === 'yt-shorts-panel-tabs' || node?.closest?.('#yt-shorts-panel-tabs'))
        ) {
          return true
        }
      }
      return false
    }

    const isRelevantShortsMutation = (mutations) => {
      if (!mutations?.length) return true
      const hasShortsRoot = Boolean($('ytd-shorts'))
      for (const mutation of mutations) {
        if (isSelfTabBarMutation(mutation)) continue
        const target = mutation.target?.nodeType === 1
          ? mutation.target
          : mutation.target?.parentElement
        if (target?.closest?.('#yt-shorts-panel-tabs')) continue
        if (target?.closest?.('ytd-shorts')) return true
        for (const list of [mutation.addedNodes, mutation.removedNodes]) {
          for (const node of list || []) {
            if (node?.nodeType !== 1) continue
            if (node === tabBar || node.id === 'yt-shorts-panel-tabs' || node.closest?.('#yt-shorts-panel-tabs')) {
              continue
            }
            if (node.matches?.('ytd-shorts, ytd-reel-video-renderer, ytd-reel-video-renderer-cow, #anchored-panel')) return true
            if (!hasShortsRoot && node.querySelector?.('ytd-shorts, ytd-reel-video-renderer, ytd-reel-video-renderer-cow, #anchored-panel')) {
              return true
            }
          }
        }
      }
      return false
    }

    const observer = new MutationObserver((mutations) => {
      if (isRelevantShortsMutation(mutations)) schedule()
    })
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        'visibility',
        'target-id',
        'is-watch-while-mode',
        'small-screen-persistent-panel',
        'is-fullscreen',
        'is-active',
        'disabled',
        'aria-disabled',
      ],
    })

    const onScroll = (event) => {
      const target = event?.target
      if (
        target &&
        target !== window &&
        target !== document &&
        target !== document.documentElement &&
        target !== document.body &&
        target.nodeType === 1 &&
        target.closest?.('#anchored-panel, #yt-shorts-panel-tabs')
      ) {
        return
      }
      const shorts = $('ytd-shorts')
      const activeReel = shorts?.querySelector(SHORTS_ACTIVE_REEL_SELECTOR) || null
      if (getShortKey() !== currentShortKey || (currentActiveReel && activeReel && activeReel !== currentActiveReel)) {
        schedule()
      }
    }

    window.addEventListener('resize', schedule, { signal })
    window.addEventListener('popstate', schedule, { signal })
    document.addEventListener('fullscreenchange', schedule, { signal })
    document.addEventListener('visibilitychange', schedule, { signal })
    document.addEventListener('yt-page-data-updated', schedule, { signal })
    document.addEventListener('click', onDocumentClick, { capture: true, signal })
    document.addEventListener('scroll', onScroll, { capture: true, passive: true, signal })
    document.addEventListener('scrollend', onScroll, { capture: true, passive: true, signal })

    signal.addEventListener('abort', () => {
      cancelAnimationFrame(frame)
      clearAllTimers()
      observer.disconnect()
      const shorts = $('ytd-shorts')
      const anchoredPanel = shorts?.querySelector('#anchored-panel') || tabBar.parentElement
      clearShortsTabsState(shorts, anchoredPanel)
      tabBar.remove()
    }, { once: true })

    schedule()

    return {
      onNavigate: sync,
    }
  }

  const startShortsVolumeControl = () => {
    const controller = new AbortController()
    const { signal } = controller
    let panelAbort = null
    let panelController = null

    const syncShortsPanel = () => {
      const cfg = getExtConfig()
      if (cfg.playerEnabled && cfg.shortsTweaksEnabled) {
        if (!panelController) {
          panelAbort = new AbortController()
          panelController = startShortsPanelController(panelAbort.signal)
        }
      } else if (panelAbort) {
        panelAbort.abort()
        panelAbort = null
        panelController = null
      }
    }

    syncShortsPanel()

    document.addEventListener('wheel', handleShortsWheel, {
      capture: true,
      passive: false,
      signal,
    })
    const syncShortsAudio = (event, requireActive = false) => {
      const cfg = getExtConfig()
      if (!cfg.playerEnabled || !cfg.wheelVolumeEnabled || !volumeGainEnabled) return
      const target = event.target
      if (!target || target.tagName?.toLowerCase?.() !== 'video') return
      const shorts = target.closest?.('ytd-shorts')
      const player = target.closest?.('.html5-video-player')
      if (!shorts || !player || typeof player.getVolume !== 'function') return
      if (requireActive) {
        const reel = target.closest?.(SHORTS_REEL_SELECTOR)
        const active = reel?.hasAttribute?.('is-active') ||
          (!shorts.querySelector?.(SHORTS_ACTIVE_REEL_SELECTOR) && target.paused === false)
        if (!active) return
      }
      moviePlayer = player
      videoPlayer = target
      ensureVolumeGain()
    }
    document.addEventListener('playing', (event) => syncShortsAudio(event, false), { capture: true, signal })
    document.addEventListener('volumechange', (event) => {
      if (event.target === videoPlayer) syncVolumeGain()
      else syncShortsAudio(event, true)
    }, { capture: true, signal })

    return {
      onNavigate: () => {
        syncShortsPanel()
        panelController?.onNavigate?.()
      },
      syncConfig: () => {
        syncShortsPanel()
      },
      dispose: () => {
        panelAbort?.abort()
        panelAbort = null
        panelController = null
        controller.abort()
        if (floatingBarTimer) clearTimeout(floatingBarTimer)
        floatingBarTimer = 0
        if (floatingBar) floatingBar.style.display = 'none'
        moviePlayer = null
        videoPlayer = null
        floatingBar = null
      },
    }
  }

  const MUSIC_VOLUME_CONTROL_SELECTOR = [
    '.ytMusicMiniPlayerVolumeWrapper',
    '.ytMusicMiniPlayerMuteButton',
    'ytmusic-player-bar .volume',
    'ytmusic-player-bar #volume-slider',
    'ytmusic-player-bar #expand-volume-slider',
  ].join(', ')

  const MUSIC_VOLUME_SLIDER_AREA_SELECTOR = [
    '.ytMusicMiniPlayerVolumePopup',
    'ytmusic-player-bar #volume-slider',
    'ytmusic-player-bar #expand-volume-slider',
  ].join(', ')

  const makeDomEvent = (type, init = { bubbles: true, composed: true }) =>
    typeof Event === 'function' ? new Event(type, init) : { type, ...init }

  const normalizeSavedMusicVolume = (raw) => {
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return {
        volume: Math.round(Math.min(100, Math.max(0, raw))),
        muted: false,
      }
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const num = Number(raw.volume)
    if (!Number.isFinite(num)) return null
    return {
      volume: Math.round(Math.min(100, Math.max(0, num))),
      muted: raw.muted === true,
    }
  }

  const isRememberMusicVolumeEnabled = () => {
    const cfg = getExtConfig()
    return cfg.playerEnabled !== false && cfg.rememberMusicVolume !== false
  }

  let musicVolumeStateCache = null
  let musicVolumeCacheLoaded = false
  let musicVolumeSaveTimer = 0
  let pendingMusicVolumeState = null
  let lastKnownNonZeroMusicVolume = 0
  let userAdjustedMusicVolume = false
  let isApplyingMusicVolume = false
  let applySavedMusicVolumeHook = null

  const loadSavedMusicVolume = ({ refresh = false } = {}) => {
    if (!refresh && musicVolumeCacheLoaded) {
      return musicVolumeStateCache ? { ...musicVolumeStateCache } : null
    }
    const rawSynced = typeof ext?.getMusicVolume === 'function'
      ? ext.getMusicVolume()
      : ext?.getSyncedData?.()?.musicVolume
    const synced = normalizeSavedMusicVolume(rawSynced)
    if (synced) {
      musicVolumeStateCache = synced
      musicVolumeCacheLoaded = true
      if (synced.volume > 0) lastKnownNonZeroMusicVolume = synced.volume
      return { ...synced }
    }
    try {
      const raw = pageWindow.localStorage?.getItem(MUSIC_VOLUME_LOCAL_KEY)
      if (raw) {
        const parsed = normalizeSavedMusicVolume(JSON.parse(raw))
        if (parsed) {
          musicVolumeStateCache = parsed
          musicVolumeCacheLoaded = true
          if (parsed.volume > 0) lastKnownNonZeroMusicVolume = parsed.volume
          return { ...parsed }
        }
      }
    } catch (_) {}
    musicVolumeCacheLoaded = true
    return musicVolumeStateCache ? { ...musicVolumeStateCache } : null
  }

  const flushPendingMusicVolumeSave = () => {
    if (musicVolumeSaveTimer) {
      clearTimeout(musicVolumeSaveTimer)
      musicVolumeSaveTimer = 0
    }
    if (!pendingMusicVolumeState) return
    const toSave = pendingMusicVolumeState
    pendingMusicVolumeState = null
    ext?.saveMusicVolume?.(toSave)
  }

  const persistUserMusicVolume = (rawState, { immediate = false } = {}) => {
    const state = normalizeSavedMusicVolume(rawState)
    if (!state || !isRememberMusicVolumeEnabled()) return
    musicVolumeStateCache = { ...state }
    musicVolumeCacheLoaded = true
    if (state.volume > 0) lastKnownNonZeroMusicVolume = state.volume
    try {
      pageWindow.localStorage?.setItem(MUSIC_VOLUME_LOCAL_KEY, JSON.stringify(state))
    } catch (_) {}
    pendingMusicVolumeState = { ...state }
    if (immediate) {
      flushPendingMusicVolumeSave()
      return
    }
    if (musicVolumeSaveTimer) clearTimeout(musicVolumeSaveTimer)
    musicVolumeSaveTimer = setTimeout(() => {
      musicVolumeSaveTimer = 0
      const latest = pendingMusicVolumeState
      pendingMusicVolumeState = null
      if (latest) ext?.saveMusicVolume?.(latest)
    }, 200)
  }

  const getMusicPlayerApis = () => {
    const apis = new Set()
    const add = (candidate) => {
      if (candidate && typeof candidate.setVolume === 'function') apis.add(candidate)
    }
    add($('#movie_player'))
    const bar = $('ytmusic-player-bar')
    add(bar?.playerApi)
    add(bar?.playerApi_)
    const app = $('ytmusic-app')
    add(app?.playerApi)
    add(app?.playerApi_)
    return [...apis]
  }

  const getMusicPlayer = () => {
    const player = $('#movie_player')
    if (
      typeof player?.getVolume === 'function' &&
      typeof player?.setVolume === 'function'
    ) {
      return player
    }
    const bar = $('ytmusic-player-bar')
    const barApi = bar?.playerApi_ || bar?.playerApi
    if (
      typeof barApi?.getVolume === 'function' &&
      typeof barApi?.setVolume === 'function'
    ) {
      return barApi
    }
    return player || null
  }

  const getMusicVideo = (player) =>
    player?.querySelector?.('video') ||
    $('#movie_player')?.querySelector?.('video') ||
    $('#movie_player video') ||
    $('video') ||
    null

  const setNativeInputValue = (input, value) => {
    const setter = typeof HTMLInputElement === 'function'
      ? Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      : null
    if (setter && typeof HTMLInputElement === 'function' && input instanceof HTMLInputElement) {
      setter.call(input, String(value))
    } else {
      input.value = String(value)
    }
  }

  const getMusicVolumeBadge = () => {
    if (!musicVolumeBadge) {
      musicVolumeBadge = $('#yt-player-tweaks-music-volume-badge')
    }
    if (!musicVolumeBadge) {
      musicVolumeBadge = document.createElement('div')
      musicVolumeBadge.id = 'yt-player-tweaks-music-volume-badge'
      musicVolumeBadge.setAttribute('aria-hidden', 'true')
    }
    if (!musicVolumeBadge.isConnected) {
      ;(document.body || document.documentElement).appendChild(musicVolumeBadge)
    }
    return musicVolumeBadge
  }

  const showMusicVolumeBadge = (anchor, volume) => {
    const badge = getMusicVolumeBadge()
    if (musicVolumeBadgeTimer) clearTimeout(musicVolumeBadgeTimer)

    badge.textContent = `${volume}%`
    badge.style.display = 'block'

    const anchorRect = anchor?.getBoundingClientRect?.()
    const badgeRect = badge.getBoundingClientRect?.()
    const badgeWidth = badgeRect?.width || 44
    const badgeHeight = badgeRect?.height || 26
    const centeredLeft =
      (anchorRect?.left || 0) + (anchorRect?.width || 0) / 2 - badgeWidth / 2
    const viewportWidth = Number(window.innerWidth) || 0
    const viewportHeight = Number(window.innerHeight) || 0
    const left = viewportWidth > 0
      ? Math.max(8, Math.min(centeredLeft, viewportWidth - badgeWidth - 8))
      : Math.max(8, centeredLeft)
    const rawTop = (anchorRect?.top || 0) - badgeHeight - 8
    const top = viewportHeight > 0
      ? Math.max(8, Math.min(rawTop, viewportHeight - badgeHeight - 8))
      : Math.max(8, rawTop)

    badge.style.left = `${left}px`
    badge.style.top = `${top}px`

    musicVolumeBadgeTimer = setTimeout(() => {
      musicVolumeBadgeTimer = 0
      if (musicVolumeBadge) musicVolumeBadge.style.display = 'none'
    }, FEEDBACK_DURATION)
  }

  const getMusicVolumeAnchor = (control, wizWrapper) => {
    const popup = wizWrapper?.querySelector?.('.ytMusicMiniPlayerVolumePopup')
    const rect = popup?.getBoundingClientRect?.()
    if (rect && rect.width > 0 && rect.height > 0) return popup
    return wizWrapper?.querySelector?.('.ytMusicMiniPlayerMuteButton') || control
  }

  const handleMusicWheel = (event) => {
    const cfg = getExtConfig()
    if (!cfg.playerEnabled || !cfg.wheelVolumeEnabled) return
    if (event.ctrlKey || event.deltaY === 0) return

    const rawTarget = eventTarget(event)
    if (!(rawTarget instanceof Node)) return
    const element = rawTarget?.closest ? rawTarget : rawTarget?.parentElement
    const control = element?.closest?.(MUSIC_VOLUME_CONTROL_SELECTOR)
    if (!control) return

    const player = getMusicPlayer()
    const video = getMusicVideo(player)
    const wizWrapper =
      control.closest?.('.ytMusicMiniPlayerVolumeWrapper') ||
      $('.ytMusicMiniPlayerVolumeWrapper')
    const wizSlider = wizWrapper?.querySelector?.('input[type="range"]') || null
    const legacyBar =
      control.closest?.('ytmusic-player-bar') ||
      $('ytmusic-player-bar')
    const legacySliders = legacyBar
      ? [
          legacyBar.querySelector?.('#volume-slider'),
          legacyBar.querySelector?.('#expand-volume-slider'),
        ].filter(Boolean)
      : []

    let currentVolume = typeof player?.getVolume === 'function'
      ? Number(player.getVolume())
      : NaN
    if (!Number.isFinite(currentVolume) && wizSlider) {
      currentVolume = Number(wizSlider.value)
    }
    if (!Number.isFinite(currentVolume) && legacySliders[0]) {
      currentVolume = Number(legacySliders[0].value)
    }
    if (!Number.isFinite(currentVolume) && video && Number.isFinite(video.volume)) {
      currentVolume = Math.round(video.volume * 100)
    }
    if (!Number.isFinite(currentVolume)) return

    event.preventDefault()
    event.stopImmediatePropagation()

    const nextVolume = Math.max(
      0,
      Math.min(100, currentVolume + (event.deltaY < 0 ? 5 : -5))
    )
    moviePlayer = player
    videoPlayer = video

    if (wizSlider) {
      setNativeInputValue(wizSlider, nextVolume)
      wizSlider.dispatchEvent?.(makeDomEvent('input'))
      wizSlider.dispatchEvent?.(makeDomEvent('change'))
      if (nextVolume > 0 && (!player?.isMuted || player.isMuted())) {
        player?.unMute?.(true)
      }
      if (
        typeof player?.getVolume === 'function' &&
        Number(player.getVolume()) !== nextVolume
      ) {
        player.setVolume?.(nextVolume, true)
      }
    } else {
      if (nextVolume > 0) {
        player?.unMute?.(true)
      }
      if (typeof player?.setVolume === 'function') {
        player.setVolume(nextVolume, true)
      } else if (video) {
        video.volume = nextVolume / 100
        if (nextVolume > 0) video.muted = false
      }
      for (const slider of legacySliders) {
        slider.value = nextVolume
        slider.dispatchEvent?.(makeDomEvent('value-change'))
        slider.dispatchEvent?.(makeDomEvent('change'))
      }
    }

    for (const api of getMusicPlayerApis()) {
      if (api === player) continue
      if (nextVolume > 0 && api.isMuted?.()) {
        api.unMute?.(true)
      }
      const cur = typeof api.getVolume === 'function' ? Number(api.getVolume()) : NaN
      if (!Number.isFinite(cur) || Math.round(cur) !== nextVolume) {
        api.setVolume(nextVolume, true)
      }
    }

    const resultingMuted = nextVolume === 0
      ? Boolean(player?.isMuted?.() ?? video?.muted)
      : false
    if (videoPlayer) ensureVolumeGain()
    if (isRememberMusicVolumeEnabled()) {
      userAdjustedMusicVolume = true
      persistUserMusicVolume({ volume: nextVolume, muted: resultingMuted }, { immediate: false })
    }
    showMusicVolumeBadge(getMusicVolumeAnchor(control, wizWrapper), nextVolume)
  }

  const startMusicVolumeControl = () => {
    const controller = new AbortController()
    const { signal } = controller
    let musicVolumePointerActive = false
    let lastMusicVolumeGestureAt = 0
    let lastSkippedHoverTarget = null
    let lastMusicTimeupdateCheckAt = 0
    let forcedPlayingVideo = null
    let forcedPlayingTicks = 0

    const readAuthoritativePlayerVolumeState = () => {
      const apis = getMusicPlayerApis()
      const primary = apis[0] || getMusicPlayer()
      const video = getMusicVideo(primary)
      for (const api of apis) {
        if (typeof api.getVolume === 'function') {
          const vol = Number(api.getVolume())
          if (Number.isFinite(vol)) {
            const muted = typeof api.isMuted === 'function' ? Boolean(api.isMuted()) : Boolean(video?.muted)
            const clamped = Math.round(Math.min(100, Math.max(0, vol)))
            if (muted && clamped === 0 && lastKnownNonZeroMusicVolume > 0) {
              return { volume: lastKnownNonZeroMusicVolume, muted: true }
            }
            return { volume: clamped, muted }
          }
        }
      }
      if (video && Number.isFinite(video.volume)) {
        const muted = Boolean(video.muted)
        const clamped = Math.round(Math.min(100, Math.max(0, video.volume * 100)))
        if (muted && clamped === 0 && lastKnownNonZeroMusicVolume > 0) {
          return { volume: lastKnownNonZeroMusicVolume, muted: true }
        }
        return { volume: clamped, muted }
      }
      return null
    }

    const readCurrentMusicVolumeState = () => {
      const auth = readAuthoritativePlayerVolumeState()
      if (auth) return auth
      const wizSlider = $('.ytMusicMiniPlayerVolumeWrapper input[type="range"]')
      const legacySlider = $('ytmusic-player-bar #volume-slider')
      let vol = wizSlider ? Number(wizSlider.value) : NaN
      if (!Number.isFinite(vol) && legacySlider) vol = Number(legacySlider.value)
      if (!Number.isFinite(vol)) return null
      return { volume: Math.round(Math.min(100, Math.max(0, vol))), muted: false }
    }

    const applyMusicVolumeState = (targetState, { forcePlayer = false, activateGain = false } = {}) => {
      if (!targetState || isApplyingMusicVolume) return false
      isApplyingMusicVolume = true
      try {
        const apis = getMusicPlayerApis()
        const primaryPlayer = apis[0] || getMusicPlayer()
        const video = getMusicVideo(primaryPlayer)
        const wizSlider = $('.ytMusicMiniPlayerVolumeWrapper input[type="range"]')
        const legacyBar = $('ytmusic-player-bar')
        const legacySliders = legacyBar
          ? [
              legacyBar.querySelector?.('#volume-slider'),
              legacyBar.querySelector?.('#expand-volume-slider'),
            ].filter(Boolean)
          : []
        const vol = targetState.volume
        const wantMuted = Boolean(targetState.muted)

        for (const api of apis) {
          const cur = typeof api.getVolume === 'function' ? Number(api.getVolume()) : NaN
          if (wantMuted) {
            api.mute?.()
          }
          if (forcePlayer || !Number.isFinite(cur) || Math.round(cur) !== vol) {
            if (!wantMuted && vol > 0 && Number.isFinite(cur) && Math.round(cur) === vol) {
              api.setVolume(vol - 1, false)
            }
            api.setVolume(vol, true)
          }
          if (wantMuted) {
            api.mute?.()
          } else if (vol > 0) {
            if (typeof api.isMuted !== 'function' || api.isMuted()) {
              api.unMute?.(true)
            }
          }
        }
        if (!apis.length && video) {
          video.volume = vol / 100
        }
        if (video) {
          if (wantMuted && !video.muted) video.muted = true
          else if (!wantMuted && vol > 0 && video.muted) video.muted = false
        }

        if (wizSlider && Number(wizSlider.value) !== vol) {
          setNativeInputValue(wizSlider, vol)
          wizSlider.dispatchEvent?.(makeDomEvent('input'))
          wizSlider.dispatchEvent?.(makeDomEvent('change'))
        }
        for (const slider of legacySliders) {
          if (Number(slider.value) !== vol) {
            slider.value = vol
            slider.dispatchEvent?.(makeDomEvent('value-change'))
            slider.dispatchEvent?.(makeDomEvent('change'))
          }
        }
        if (activateGain && video) {
          const cfg = getExtConfig()
          if (cfg.playerEnabled && cfg.wheelVolumeEnabled) {
            moviePlayer = primaryPlayer
            videoPlayer = video
            ensureVolumeGain()
          }
        }
        return Boolean(apis.length || video || wizSlider || legacySliders.length)
      } finally {
        isApplyingMusicVolume = false
      }
    }

    const applySavedMusicVolume = ({ forcePlayer = false, activateGain = false, refresh = false } = {}) => {
      if (!isRememberMusicVolumeEnabled()) return false
      const saved = loadSavedMusicVolume({ refresh })
      if (!saved) return false
      return applyMusicVolumeState(saved, { forcePlayer, activateGain })
    }
    applySavedMusicVolumeHook = applySavedMusicVolume

    const unlockMusicAudioContext = () => {
      const cfg = getExtConfig()
      if (userAdjustedMusicVolume || !isRememberMusicVolumeEnabled() || !cfg.wheelVolumeEnabled) return
      const video = getMusicVideo(getMusicPlayer())
      if (!video) return
      if (volumeAudioContext?.state === 'running' && volumeSources.has(video) && volumeGainEnabled) return
      const saved = loadSavedMusicVolume()
      if (!saved) return
      const AudioContextClass = pageWindow.AudioContext || pageWindow.webkitAudioContext
      if (AudioContextClass) {
        try {
          if (!volumeAudioContext) {
            volumeAudioContext = new AudioContextClass()
            volumeGain = volumeAudioContext.createGain()
            volumeGain.connect(volumeAudioContext.destination)
          }
          if (volumeAudioContext.state === 'suspended') {
            volumeAudioContext.resume?.().catch(() => {})
          }
        } catch (_) {}
      }
      if (!userAdjustedMusicVolume) {
        applyMusicVolumeState(saved, { forcePlayer: false, activateGain: true })
      }
    }

    const initialSaved = isRememberMusicVolumeEnabled() ? loadSavedMusicVolume() : null
    if (initialSaved) {
      applyMusicVolumeState(initialSaved, { forcePlayer: true, activateGain: false })
    }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => {
        if (!userAdjustedMusicVolume) {
          applySavedMusicVolume({ forcePlayer: true, activateGain: false })
        }
      }, { once: true, signal })
    }

    const unsubMusicStorage = ext?.onStorageSync?.(({ changedKeys }) => {
      if (signal.aborted) return
      if (Array.isArray(changedKeys) && changedKeys.includes('musicVolume')) {
        musicVolumeCacheLoaded = false
        lastMusicTimeupdateCheckAt = 0
        if (!userAdjustedMusicVolume) {
          applySavedMusicVolume({ forcePlayer: true, activateGain: false, refresh: true })
        }
      }
    })

    const syncLazyWizSlider = (event) => {
      const directTarget = event?.target
      const isLightDomElement = Boolean(directTarget && directTarget.nodeType === 1 && !directTarget.shadowRoot)
      if (event.type === 'pointerover' && isLightDomElement && directTarget === lastSkippedHoverTarget) return
      if (musicVolumePointerActive || isApplyingMusicVolume || !isRememberMusicVolumeEnabled()) return
      const rawTarget = isLightDomElement ? directTarget : eventTarget(event)
      if (!(rawTarget instanceof Node)) return
      const element = rawTarget?.closest ? rawTarget : rawTarget?.parentElement
      if (!element?.closest?.(MUSIC_VOLUME_CONTROL_SELECTOR)) {
        if (event.type === 'pointerover' && isLightDomElement) lastSkippedHoverTarget = directTarget
        return
      }
      lastSkippedHoverTarget = null
      const wizSlider = $('.ytMusicMiniPlayerVolumeWrapper input[type="range"]')
      if (!wizSlider) return
      const saved = !userAdjustedMusicVolume ? loadSavedMusicVolume() : null
      const player = getMusicPlayer()
      const targetVol = saved
        ? saved.volume
        : typeof player?.getVolume === 'function'
          ? Math.round(Number(player.getVolume()))
          : NaN
      if (Number.isFinite(targetVol) && Number(wizSlider.value) !== targetVol) {
        isApplyingMusicVolume = true
        try {
          setNativeInputValue(wizSlider, targetVol)
        } finally {
          isApplyingMusicVolume = false
        }
      }
    }
    document.addEventListener('pointerover', syncLazyWizSlider, { capture: true, passive: true, signal })
    document.addEventListener('focusin', syncLazyWizSlider, { capture: true, passive: true, signal })

    document.addEventListener('wheel', handleMusicWheel, {
      capture: true,
      passive: false,
      signal,
    })
    document.addEventListener('pointerdown', (event) => {
      const cfg = getExtConfig()
      if (!cfg.playerEnabled) return
      unlockMusicAudioContext()
      const rawTarget = eventTarget(event)
      if (!(rawTarget instanceof Node)) return
      const element = rawTarget?.closest ? rawTarget : rawTarget?.parentElement
      if (element?.closest?.(MUSIC_VOLUME_CONTROL_SELECTOR)) {
        musicVolumePointerActive = true
        lastMusicVolumeGestureAt = Date.now()
      }
      if (!cfg.wheelVolumeEnabled) return
      if (!element?.closest?.(MUSIC_VOLUME_SLIDER_AREA_SELECTOR)) return
      moviePlayer = getMusicPlayer()
      videoPlayer = getMusicVideo(moviePlayer)
      if (videoPlayer) ensureVolumeGain()
    }, { capture: true, passive: true, signal })

    const endVolumePointer = () => {
      if (!musicVolumePointerActive) return
      musicVolumePointerActive = false
      lastMusicVolumeGestureAt = Date.now()
    }
    pageWindow.addEventListener?.('pointerup', endVolumePointer, { capture: true, passive: true, signal })
    pageWindow.addEventListener?.('pointercancel', endVolumePointer, { capture: true, passive: true, signal })

    document.addEventListener('click', (event) => {
      const rawTarget = eventTarget(event)
      if (!(rawTarget instanceof Node)) return
      const element = rawTarget?.closest ? rawTarget : rawTarget?.parentElement
      if (element?.closest?.(MUSIC_VOLUME_CONTROL_SELECTOR)) {
        lastMusicVolumeGestureAt = Date.now()
      }
    }, { capture: true, passive: true, signal })

    document.addEventListener('keydown', (event) => {
      unlockMusicAudioContext()
      if (event.ctrlKey || event.altKey || event.metaKey) return
      const rawTarget = eventTarget(event)
      if (isEditableTarget(rawTarget)) return
      if (['m', 'M', '-', '_', '=', '+'].includes(event.key)) {
        lastMusicVolumeGestureAt = Date.now()
        return
      }
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End'].includes(event.key)) {
        const element = rawTarget?.closest ? rawTarget : rawTarget?.parentElement
        if (element?.closest?.(MUSIC_VOLUME_CONTROL_SELECTOR)) {
          lastMusicVolumeGestureAt = Date.now()
        }
      }
    }, { capture: true, passive: true, signal })

    const handleSliderInputEvent = (event) => {
      if (event.isTrusted === false) return
      if (isApplyingMusicVolume || !isRememberMusicVolumeEnabled()) return
      const rawTarget = eventTarget(event)
      if (!(rawTarget instanceof Node)) return
      const element = rawTarget?.closest ? rawTarget : rawTarget?.parentElement
      if (!element?.closest?.(MUSIC_VOLUME_CONTROL_SELECTOR)) return
      userAdjustedMusicVolume = true
      const rawVal = rawTarget?.value !== undefined ? Number(rawTarget.value) : NaN
      const nextState = Number.isFinite(rawVal)
        ? { volume: Math.round(Math.min(100, Math.max(0, rawVal))), muted: false }
        : readCurrentMusicVolumeState()
      if (nextState) {
        persistUserMusicVolume(nextState, { immediate: event.type !== 'input' })
      }
    }
    document.addEventListener('input', handleSliderInputEvent, { capture: true, signal })
    document.addEventListener('change', handleSliderInputEvent, { capture: true, signal })
    document.addEventListener('value-change', handleSliderInputEvent, { capture: true, signal })

    const handleMediaStart = (event) => {
      const target = eventTarget(event)
      if (!target || target.tagName?.toLowerCase?.() !== 'video') return
      if (!userAdjustedMusicVolume && isRememberMusicVolumeEnabled()) {
        applySavedMusicVolume({ forcePlayer: true, activateGain: true })
      }
    }
    document.addEventListener('loadstart', handleMediaStart, { capture: true, signal })
    document.addEventListener('loadedmetadata', handleMediaStart, { capture: true, signal })
    document.addEventListener('canplay', handleMediaStart, { capture: true, signal })
    document.addEventListener('play', handleMediaStart, { capture: true, signal })

    document.addEventListener('playing', (event) => {
      const target = eventTarget(event)
      if (!target || target.tagName?.toLowerCase?.() !== 'video') return
      if (forcedPlayingVideo !== target) {
        forcedPlayingVideo = target
        forcedPlayingTicks = 0
      }
      if (!userAdjustedMusicVolume && isRememberMusicVolumeEnabled()) {
        applySavedMusicVolume({ forcePlayer: true, activateGain: true })
      }
      const cfg = getExtConfig()
      if (!cfg.playerEnabled || !cfg.wheelVolumeEnabled || !volumeGainEnabled) return
      moviePlayer = getMusicPlayer()
      videoPlayer = target
      ensureVolumeGain()
    }, { capture: true, signal })

    document.addEventListener('timeupdate', (event) => {
      if (userAdjustedMusicVolume || !isRememberMusicVolumeEnabled()) return
      const target = eventTarget(event)
      if (!target || target.tagName?.toLowerCase?.() !== 'video' || target.paused) return
      if (forcedPlayingVideo !== target) {
        forcedPlayingVideo = target
        forcedPlayingTicks = 0
        lastMusicTimeupdateCheckAt = 0
      }
      if (forcedPlayingTicks < 2) {
        forcedPlayingTicks++
        applySavedMusicVolume({ forcePlayer: true, activateGain: true })
        return
      }
      const now = Date.now()
      if (now - lastMusicTimeupdateCheckAt < 2000) return
      lastMusicTimeupdateCheckAt = now
      const saved = loadSavedMusicVolume()
      const cur = readAuthoritativePlayerVolumeState()
      if (saved && cur && (cur.volume !== saved.volume || cur.muted !== saved.muted)) {
        applyMusicVolumeState(saved, { forcePlayer: true, activateGain: true })
      }
    }, { capture: true, signal })

    document.addEventListener('volumechange', (event) => {
      const target = eventTarget(event)
      if (!target || target.tagName?.toLowerCase?.() !== 'video') return
      const cfg = getExtConfig()
      if (target === videoPlayer) {
        syncVolumeGain()
      } else if (cfg.playerEnabled && cfg.wheelVolumeEnabled && volumeGainEnabled) {
        moviePlayer = getMusicPlayer()
        videoPlayer = target
        ensureVolumeGain()
      }

      if (isApplyingMusicVolume) return
      const isUserGesture = musicVolumePointerActive || (Date.now() - lastMusicVolumeGestureAt < 1000)
      if (isUserGesture) {
        userAdjustedMusicVolume = true
        if (isRememberMusicVolumeEnabled()) {
          const cur = readCurrentMusicVolumeState()
          if (cur) persistUserMusicVolume(cur, { immediate: !musicVolumePointerActive })
        }
      } else if (!userAdjustedMusicVolume && isRememberMusicVolumeEnabled()) {
        const saved = loadSavedMusicVolume()
        const cur = readAuthoritativePlayerVolumeState()
        if (saved && (!cur || cur.volume !== saved.volume || cur.muted !== saved.muted)) {
          applyMusicVolumeState(saved, { forcePlayer: true, activateGain: true })
        }
      }
    }, { capture: true, signal })

    pageWindow.addEventListener?.('pagehide', flushPendingMusicVolumeSave, { signal })

    return () => {
      controller.abort()
      unsubMusicStorage?.()
      applySavedMusicVolumeHook = null
      lastSkippedHoverTarget = null
      flushPendingMusicVolumeSave()
      if (musicVolumeBadgeTimer) {
        clearTimeout(musicVolumeBadgeTimer)
        musicVolumeBadgeTimer = 0
      }
      if (musicVolumeBadge) musicVolumeBadge.style.display = 'none'
    }
  }

  const handleKeydown = (event) => {
    if (event.key === 'Escape' && tooltip?.dataset?.visible === 'true') {
      hideTooltip()
      return
    }
    const cfg = getExtConfig()
    if (!cfg.playerEnabled || !cfg.screenshotEnabled) return
    if (
      event.key?.toLowerCase() === SCREENSHOT_KEY &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      !event.repeat &&
      !isEditableTarget(eventTarget(event))
    ) {
      event.preventDefault()
      screenShot()
    }
  }

  const collectPlayerElements = () => {
    moviePlayer = $('#movie_player')
    const pick = (selector, globalSelector = selector) => {
      const scoped = moviePlayer?.querySelector?.(selector)
      if (scoped) return scoped
      const candidate = $(globalSelector)
      const owner = candidate?.closest?.('.html5-video-player')
      return !owner || owner === moviePlayer ? candidate : null
    }
    container = pick('.html5-video-container')
    sizeBtn = pick('button.ytp-size-button')
    videoTitle = pick('a.ytp-title-link')
    progressBar = pick('.ytp-progress-bar')
    videoPlayer = pick('video', '#movie_player video')

    return Boolean(container && sizeBtn && moviePlayer && progressBar && videoPlayer)
  }

  const waitElements = () => {
    return new Promise((resolve) => {
      if (collectPlayerElements()) {
        resolve(true)
        return
      }

      const observer = new MutationObserver(() => {
        if (collectPlayerElements()) finish(true)
      })

      let settled = false
      let fallbackTimer = 0
      let pollTimer = 0
      const cancel = () => finish(false)
      const finish = (ready) => {
        if (settled) return
        settled = true
        clearTimeout(fallbackTimer)
        clearInterval(pollTimer)
        observer.disconnect()
        if (pendingWaitCancel === cancel) pendingWaitCancel = null
        resolve(ready)
      }

      observer.observe(document.documentElement, {
        attributes: false,
        childList: true,
        subtree: true,
      })
      pendingWaitCancel = cancel

      fallbackTimer = setTimeout(() => {
        observer.disconnect()
        let pollTicks = 0
        pollTimer = setInterval(() => {
          if (collectPlayerElements()) {
            finish(true)
            return
          }
          if (++pollTicks >= 60) finish(false)
        }, 1000)
      }, 10000)
    })
  }

  const main = async (token) => {
    const ready = await waitElements()
    if (!ready || token !== navigationToken || !getExtConfig().playerEnabled) return null

    const controller = new AbortController()
    const { signal } = controller
    watchButtonsSignal = signal
    watchButtonsBound = true

    floatingBar = getFloatingBar()
    tooltip = getTooltip()
    tooltip?.addEventListener('mouseenter', () => {
      clearTimeout(tooltipHideTimer)
      tooltipHideTimer = 0
    }, { signal })
    tooltip?.addEventListener('mouseleave', scheduleHideTooltip, { signal })

    const cfg = getExtConfig()
    if (cfg.wheelVolumeEnabled && (volumeGainEnabled || volumeAudioContext)) {
      ensureVolumeGain()
    }

    syncControlButtons()

    videoPlayer.addEventListener('loadedmetadata', updateLiveButtonVisibility, { signal })
    videoPlayer.addEventListener('playing', updateLiveButtonVisibility, { signal })
    videoPlayer.addEventListener('volumechange', syncVolumeGain, { signal })
    moviePlayer.addEventListener('pointerdown', (event) => {
      const latestCfg = getExtConfig()
      if (!latestCfg.playerEnabled || !latestCfg.wheelVolumeEnabled) return
      if (event.target?.closest?.('.ytp-volume-area')) ensureVolumeGain()
    }, { capture: true, signal })

    document.addEventListener('wheel', handleWheelCapture, {
      capture: true,
      passive: false,
      signal,
    })

    document.addEventListener('keydown', handleKeydown, { signal })

    return () => {
      watchButtonsBound = false
      watchButtonsSignal = null
      stopLiveCatchup('', true)
      controller.abort()
      hideTooltip()
      liveBtn?.remove()
      speedBtn?.remove()
      photoBtn?.remove()
      liveBtn = null
      speedBtn = null
      photoBtn = null
      if (floatingBarTimer) {
        clearTimeout(floatingBarTimer)
        floatingBarTimer = 0
      }
      floatingBar?.remove()
      tooltip?.remove()
      floatingBar = null
      tooltip = null
      tooltipText = null
      tooltipKey = null
      if (!screenshotInFlight && screenshotWorkerJobs.size === 0 && screenshotWorker) {
        stopScreenshotWorker(new Error('Left watch page'))
      }
    }
  }

  let cleanup = null
  let navigationToken = 0
  let pendingWaitCancel = null
  let wasPlayerEnabled = getExtConfig().playerEnabled !== false

  const handleNavigation = async () => {
    const token = ++navigationToken
    const cfg = getExtConfig()

    if (!cfg.playerEnabled) {
      pendingWaitCancel?.()
      cleanup?.()
      cleanup = null
      shortsPanelDismissed = false
      return
    }

    if (isShortsPage()) {
      if (activeShortsSession) {
        activeShortsSession.onNavigate()
        return
      }
      pendingWaitCancel?.()
      cleanup?.()
      cleanup = null
      const session = startShortsVolumeControl()
      activeShortsSession = session
      cleanup = () => {
        if (activeShortsSession === session) activeShortsSession = null
        session.dispose()
      }
      return
    }

    pendingWaitCancel?.()
    cleanup?.()
    cleanup = null
    shortsPanelDismissed = false

    if (!isWatchPage()) return

    const dispose = await main(token)

    if (token !== navigationToken || !getExtConfig().playerEnabled) {
      dispose?.()
      return
    }

    cleanup = dispose
  }

  const syncShortsRoute = () => {
    if (!getExtConfig().playerEnabled) return
    if (isShortsPage() && !activeShortsSession) handleNavigation()
    else if (!isShortsPage() && activeShortsSession) handleNavigation()
  }

  const applyExtensionConfig = () => {
    const cfg = getExtConfig()
    syncRootAttrs()
    if (playerStyleEl) {
      playerStyleEl.disabled = !cfg.playerEnabled
    }

    if (isMusicHost()) {
      if (cfg.playerEnabled && cfg.wheelVolumeEnabled) {
        syncVolumeGain()
      } else {
        if (volumeGain) volumeGain.gain.value = 1
        if (musicVolumeBadgeTimer) {
          clearTimeout(musicVolumeBadgeTimer)
          musicVolumeBadgeTimer = 0
        }
        if (musicVolumeBadge) musicVolumeBadge.style.display = 'none'
      }
      if (isRememberMusicVolumeEnabled() && !userAdjustedMusicVolume) {
        applySavedMusicVolumeHook?.({ forcePlayer: true, activateGain: false })
      }
      return
    }

    if (cfg.playerEnabled && cfg.dvrUnlockEnabled) {
      liftDvrCapOnYtcfg()
    }

    if (!cfg.playerEnabled) {
      if (wasPlayerEnabled) {
        wasPlayerEnabled = false
        navigationToken++
        pendingWaitCancel?.()
        cleanup?.()
        cleanup = null
        shortsPanelDismissed = false
      }
      if (volumeGain) volumeGain.gain.value = 1
      if (!screenshotInFlight && screenshotWorkerJobs.size === 0 && screenshotWorker) {
        stopScreenshotWorker(new Error('Player disabled'))
      }
      return
    }

    const becameEnabled = !wasPlayerEnabled
    wasPlayerEnabled = true
    if (becameEnabled) {
      if (isWatchPage() || isShortsPage()) {
        handleNavigation()
      }
      return
    }

    if (watchButtonsBound) {
      syncControlButtons()
    }
    if (liveCatchupTimer) {
      runLiveCatchupStep()
    }
    if (cfg.wheelVolumeEnabled) {
      syncVolumeGain()
    } else {
      if (volumeGain) volumeGain.gain.value = 1
      if (floatingBarTimer) {
        clearTimeout(floatingBarTimer)
        floatingBarTimer = 0
      }
      if (floatingBar) {
        if (persistentFloatingBarText && cfg.liveCatchupEnabled) {
          floatingBar.textContent = persistentFloatingBarText
          floatingBar.style.display = 'block'
        } else {
          floatingBar.style.display = 'none'
        }
      }
    }
    if (activeShortsSession) {
      activeShortsSession.syncConfig()
    }
  }

  ext?.onConfigChange?.(() => applyExtensionConfig())

  if (isMusicHost()) {
    cleanup = startMusicVolumeControl()
  } else {
    document.addEventListener('yt-navigate-finish', handleNavigation)
    document.addEventListener('yt-page-data-updated', syncShortsRoute)
    window.addEventListener('popstate', syncShortsRoute)

    if (wasPlayerEnabled && (isWatchPage() || isShortsPage())) {
      handleNavigation()
    }
  }
})()
