// YouTube Tweaks Extension — Live Layout (MAIN world)
// Adapted from YouTubeLiveLayout.user.js for MV3 extension runtime.

(() => {
  'use strict'

  if (window.__youtubeTweaksExtLayout) return
  window.__youtubeTweaksExtLayout = true

  const ext = window.__youtubeTweaksExt || null
  const isLayoutEnabled = () => !ext || ext.getConfig().liveLayoutEnabled !== false

  const PRIMARY_RATIO = 0.75
  const SECONDARY_RATIO = 1 - PRIMARY_RATIO
  const PRIMARY_WIDTH = `calc(var(--yt-live-layout-viewport-width, 100%) * ${PRIMARY_RATIO})`
  const SECONDARY_WIDTH = `calc(var(--yt-live-layout-viewport-width, 100%) * ${SECONDARY_RATIO})`
  const MIN_SIDE_CHAT_WIDTH = 400
  const MAX_STACKED_VIEWPORT_RATIO = 0.75
  const FALLBACK_ASPECT_RATIO = 16 / 9
  const AUTO_THEATER_WINDOW = 5000

  const $ = (selector) => document.querySelector(selector)

  let watchFlexy
  let chat
  let moviePlayer
  let video
  let sizeButton

  let cleanup = null
  let navigationToken = 0
  let autoTheaterAttempted = false
  let autoTheaterWindowOpen = false
  let autoTheaterTimer = 0
  let currentLayout = ''
  let lastChatTheaterPlayerHeight = ''
  let lastViewportWidth = ''
  let layoutSyncFrame = 0
  let pendingWaitCancel = null
  let ensureChatObserver = () => {}
  let wasEnabled = isLayoutEnabled()

  const getViewportWidth = () => {
    const clientWidth = document.documentElement?.clientWidth
    return Number.isFinite(clientWidth) && clientWidth > 0
      ? clientWidth
      : window.innerWidth
  }

  const theaterFillCSS = `
    html,
    body {
      overflow-x: clip !important;
    }

    #masthead-container {
      display: none !important;
    }

    ytd-page-manager,
    #content > #page-manager {
      margin: 0 !important;
    }

    #full-bleed-container,
    #player-full-bleed-container {
      width: 100% !important;
      min-width: 100% !important;
      max-width: 100% !important;
      min-height: 100vh !important;
    }
  `

  const chatTheaterCSS = `
    html,
    body {
      overflow-x: clip !important;
    }

    #masthead-container {
      display: none !important;
    }

    ytd-page-manager,
    #content > #page-manager {
      margin: 0 !important;
    }

    #full-bleed-container,
    #player-full-bleed-container,
    #movie_player {
      width: ${PRIMARY_WIDTH} !important;
      min-width: ${PRIMARY_WIDTH} !important;
      max-width: ${PRIMARY_WIDTH} !important;
      height: var(--yt-live-layout-player-height) !important;
      min-height: var(--yt-live-layout-player-height) !important;
      max-height: var(--yt-live-layout-player-height) !important;
    }

    #chat {
      position: fixed !important;
      top: 0 !important;
      right: 0 !important;
      bottom: auto !important;
      left: ${PRIMARY_WIDTH} !important;
      width: ${SECONDARY_WIDTH} !important;
      min-width: ${SECONDARY_WIDTH} !important;
      max-width: ${SECONDARY_WIDTH} !important;
      height: 100vh !important;
      min-height: 100vh !important;
    }

    iframe#chatframe {
      width: 100% !important;
      min-width: 100% !important;
      height: 100% !important;
      min-height: 100% !important;
    }

    #columns {
      display: block !important;
      width: ${PRIMARY_WIDTH} !important;
      min-width: ${PRIMARY_WIDTH} !important;
      max-width: ${PRIMARY_WIDTH} !important;
      margin: 0 !important;
      padding-right: 0 !important;
      box-sizing: border-box !important;
      overflow-x: clip !important;
    }

    #columns > #primary {
      width: 100% !important;
      min-width: 0 !important;
      max-width: 100% !important;
      margin: 0 !important;
      padding: 0 !important;
      overflow-x: clip !important;
    }

    #columns > #secondary {
      position: absolute !important;
      width: 0 !important;
      min-width: 0 !important;
      max-width: 0 !important;
      margin: 0 !important;
      padding: 0 !important;
    }

    #primary #below {
      width: 100% !important;
      max-width: 100% !important;
      box-sizing: border-box !important;
      padding: 0 24px !important;
      overflow-x: clip !important;
    }

    #primary #below #above-the-fold #top-row {
      display: flex !important;
      flex-direction: row !important;
      flex-wrap: wrap !important;
      min-width: 0 !important;
    }

    #primary #below #above-the-fold #top-row > #owner {
      width: auto !important;
      min-width: 0 !important;
      max-width: none !important;
      flex: 1 1 auto !important;
    }

    #primary #below #above-the-fold #top-row > #actions {
      width: auto !important;
      min-width: 0 !important;
      max-width: none !important;
      flex: 0 0 auto !important;
    }

    .ytp-chrome-bottom,
    .ytp-progress-bar-container {
      min-width: calc(${PRIMARY_WIDTH} - 24px) !important;
    }

    #related,
    ytd-watch-next-secondary-results-renderer {
      display: none !important;
    }
  `

  const stackedChatTheaterCSS = `
    #full-bleed-container,
    #player-full-bleed-container,
    #movie_player {
      width: 100% !important;
      min-width: 100% !important;
      max-width: 100% !important;
    }

    #columns {
      position: relative !important;
      display: block !important;
      width: 100% !important;
      min-width: 100% !important;
      max-width: 100% !important;
      padding-top: clamp(360px, 70vh, 720px) !important;
    }

    #columns > #secondary {
      position: static !important;
      width: 100% !important;
      min-width: 0 !important;
      max-width: 100% !important;
      margin: 0 !important;
      padding: 0 !important;
    }

    #columns > #secondary > #secondary-inner,
    #columns > #secondary #chat-container {
      position: static !important;
      width: 100% !important;
      min-width: 0 !important;
      max-width: 100% !important;
    }

    #chat {
      position: absolute !important;
      inset: 0 auto auto 0 !important;
      width: 100% !important;
      min-width: 100% !important;
      max-width: 100% !important;
      height: clamp(360px, 70vh, 720px) !important;
      min-height: 360px !important;
      margin: 0 !important;
      box-sizing: border-box !important;
    }

    .ytp-chrome-bottom,
    .ytp-progress-bar-container {
      min-width: calc(100% - 24px) !important;
    }
  `

  const fullscreenCSS = `
    #masthead-container,
    #chat-container,
    #chat,
    iframe#chatframe,
    #panels,
    #panels-full-bleed-container {
      display: none !important;
    }

    ytd-page-manager,
    #content,
    #page-manager,
    #full-bleed-container,
    #player-full-bleed-container,
    #movie_player,
    .html5-video-player,
    .html5-video-container {
      width: 100vw !important;
      min-width: 100vw !important;
      max-width: 100vw !important;
      height: 100vh !important;
      min-height: 100vh !important;
      max-height: 100vh !important;
      margin: 0 !important;
      padding: 0 !important;
    }

    #movie_player video {
      width: 100% !important;
      height: 100% !important;
    }
  `

  const waitingThumbnailCSS = `
    #movie_player .ytp-offline-slate-background {
      background-size: contain !important;
      background-position: center !important;
      background-repeat: no-repeat !important;
      background-color: #000 !important;
    }
  `

  const isWatchPage = () =>
    location.pathname === '/watch' || location.pathname.startsWith('/live/')

  const hasVisibleChat = () =>
    Boolean(chat && chat.isConnected && !chat.hasAttribute('collapsed'))

  const isFullscreen = () =>
    Boolean(
      document.fullscreenElement ||
      moviePlayer?.classList.contains('ytp-fullscreen')
    )

  const getVideoAspectRatio = () => {
    const slate = moviePlayer?.querySelector('.ytp-offline-slate')
    const background = slate?.querySelector('.ytp-offline-slate-background')

    if (background) {
      const slateStyle = getComputedStyle(slate)
      if (
        slateStyle.display !== 'none' &&
        slateStyle.visibility === 'visible'
      ) {
        const backgroundStyle = getComputedStyle(background)
        if (
          backgroundStyle.display !== 'none' &&
          backgroundStyle.visibility === 'visible'
        ) {
          return FALLBACK_ASPECT_RATIO
        }
      }
    }

    if (video?.videoWidth && video?.videoHeight) {
      return video.videoWidth / video.videoHeight
    }

    return FALLBACK_ASPECT_RATIO
  }

  const shouldStackChat = () =>
    getViewportWidth() * SECONDARY_RATIO < MIN_SIDE_CHAT_WIDTH &&
    window.innerWidth < screen.availWidth * MAX_STACKED_VIEWPORT_RATIO

  const updateChatTheaterMetrics = (stackChat) => {
    const viewportWidth = getViewportWidth()
    const width = viewportWidth * (stackChat ? 1 : PRIMARY_RATIO)
    const height = Math.min(
      window.innerHeight,
      width / getVideoAspectRatio()
    )

    const nextViewportWidth = `${viewportWidth}px`
    const nextHeight = `${height}px`
    const widthChanged = nextViewportWidth !== lastViewportWidth
    const heightChanged = nextHeight !== lastChatTheaterPlayerHeight

    if (!widthChanged && !heightChanged) {
      return false
    }

    if (widthChanged) {
      lastViewportWidth = nextViewportWidth
      document.documentElement.style.setProperty(
        '--yt-live-layout-viewport-width',
        nextViewportWidth
      )
    }

    if (heightChanged) {
      lastChatTheaterPlayerHeight = nextHeight
      document.documentElement.style.setProperty(
        '--yt-live-layout-player-height',
        nextHeight
      )
    }

    return true
  }

  const clearChatTheaterMetrics = () => {
    lastChatTheaterPlayerHeight = ''
    lastViewportWidth = ''

    document.documentElement.style.removeProperty(
      '--yt-live-layout-player-height'
    )
    document.documentElement.style.removeProperty(
      '--yt-live-layout-viewport-width'
    )
  }

  const collectElements = () => {
    if (!watchFlexy?.isConnected) watchFlexy = $('ytd-watch-flexy')
    if (!chat?.isConnected) chat = $('#chat')
    if (!moviePlayer?.isConnected) moviePlayer = $('#movie_player')
    if (!video?.isConnected) video = moviePlayer?.querySelector?.('video') || $('#movie_player video')
    if (!sizeButton?.isConnected) sizeButton = moviePlayer?.querySelector?.('.ytp-size-button') || $('.ytp-size-button')

    return Boolean(watchFlexy && moviePlayer && video)
  }

  const waitElements = () =>
    new Promise((resolve) => {
      if (collectElements()) {
        resolve(true)
        return
      }

      const observer = new MutationObserver(() => {
        if (collectElements()) finish(true)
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
        childList: true,
        subtree: true
      })

      pendingWaitCancel = cancel

      fallbackTimer = setTimeout(() => {
        observer.disconnect()
        let pollTicks = 0
        pollTimer = setInterval(() => {
          if (collectElements()) {
            finish(true)
            return
          }
          if (++pollTicks >= 60) finish(false)
        }, 1000)
      }, 10000)
    })

  const setStyle = (id, css) => {
    let styleElement = $(`#${id}`)

    if (!styleElement) {
      styleElement = document.createElement('style')
      styleElement.id = id
      document.head.appendChild(styleElement)
    }

    if (styleElement.textContent !== css) styleElement.textContent = css
  }

  const removeStyle = (id) => {
    $(`#${id}`)?.remove()
  }

  const dispatchResize = () => {
    requestAnimationFrame(() => {
      window.dispatchEvent(new Event('resize'))
    })
  }

  const beginAutoTheaterWindow = () => {
    autoTheaterAttempted = false
    autoTheaterWindowOpen = true

    if (autoTheaterTimer) clearTimeout(autoTheaterTimer)

    autoTheaterTimer = setTimeout(() => {
      autoTheaterWindowOpen = false
    }, AUTO_THEATER_WINDOW)
  }

  const maybeAutoSwitchToTheater = () => {
    if (
      !autoTheaterWindowOpen ||
      autoTheaterAttempted ||
      !hasVisibleChat() ||
      watchFlexy.theater ||
      !sizeButton
    ) {
      return
    }

    autoTheaterAttempted = true
    autoTheaterWindowOpen = false

    const targetButton = sizeButton
    const token = navigationToken
    requestAnimationFrame(() => {
      if (token === navigationToken && targetButton.isConnected && isLayoutEnabled()) {
        targetButton.click()
      }
    })
  }

  const applyLayout = (layout, forceResize = false) => {
    if (currentLayout !== layout) {
      currentLayout = layout

      removeStyle('yt-theater-fill')
      removeStyle('yt-chat-theater')
      removeStyle('yt-video-only-fullscreen')

      if (layout === 'theater-fill') {
        setStyle('yt-theater-fill', theaterFillCSS)
      }

      if (layout === 'chat-theater') {
        setStyle('yt-chat-theater', chatTheaterCSS)
        window.scrollTo({ left: 0, top: window.scrollY })
      }

      if (layout === 'chat-theater-stacked') {
        setStyle(
          'yt-chat-theater',
          `${chatTheaterCSS}\n${stackedChatTheaterCSS}`
        )
        window.scrollTo({ left: 0, top: window.scrollY })
      }

      if (layout === 'fullscreen') {
        setStyle('yt-video-only-fullscreen', fullscreenCSS)
      }
    } else if (!forceResize) {
      return
    }

    dispatchResize()
  }

  const syncLayout = () => {
    if (!isLayoutEnabled()) return
    collectElements()
    ensureChatObserver()
    if (!watchFlexy || !moviePlayer || !video) return

    if (isFullscreen()) {
      clearChatTheaterMetrics()
      applyLayout('fullscreen')
      return
    }

    maybeAutoSwitchToTheater()

    if (hasVisibleChat() && watchFlexy.theater) {
      const stackChat = shouldStackChat()
      const layout = stackChat ? 'chat-theater-stacked' : 'chat-theater'
      const metricsChanged = updateChatTheaterMetrics(stackChat)
      applyLayout(layout, metricsChanged)
      return
    }

    clearChatTheaterMetrics()

    if (!hasVisibleChat() && watchFlexy.theater) {
      applyLayout('theater-fill')
      return
    }

    applyLayout('default')
  }

  const queueLayoutSync = () => {
    if (!isLayoutEnabled() || document.hidden || layoutSyncFrame) return

    layoutSyncFrame = requestAnimationFrame(() => {
      layoutSyncFrame = 0
      if (isLayoutEnabled()) syncLayout()
    })
  }

  const monitorLayout = () => {
    const flexyObserver = new MutationObserver(queueLayoutSync)
    const chatObserver = new MutationObserver(queueLayoutSync)
    const playerObserver = new MutationObserver(queueLayoutSync)
    const monitoredVideo = video
    let observedChat = null

    const syncChatObserver = () => {
      const nextChat = chat && chat.isConnected ? chat : null
      if (nextChat === observedChat) return
      chatObserver.disconnect()
      observedChat = nextChat
      if (nextChat) {
        chatObserver.observe(nextChat, {
          attributes: true,
          attributeFilter: ['collapsed']
        })
      }
    }

    ensureChatObserver = syncChatObserver

    flexyObserver.observe(watchFlexy, {
      attributes: true,
      attributeFilter: ['theater']
    })

    syncChatObserver()

    playerObserver.observe(moviePlayer, {
      attributes: true,
      attributeFilter: ['class']
    })

    const heartbeat = setInterval(queueLayoutSync, 2500)

    const onLoadedMetadata = queueLayoutSync
    const onPlaybackState = queueLayoutSync
    const onVisibilityChange = () => {
      if (!document.hidden) queueLayoutSync()
    }

    document.addEventListener('fullscreenchange', queueLayoutSync)
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('resize', queueLayoutSync)
    monitoredVideo.addEventListener('loadedmetadata', onLoadedMetadata)
    monitoredVideo.addEventListener('play', onPlaybackState)
    monitoredVideo.addEventListener('ended', onPlaybackState)

    return () => {
      ensureChatObserver = () => {}
      flexyObserver.disconnect()
      chatObserver.disconnect()
      playerObserver.disconnect()
      clearInterval(heartbeat)
      document.removeEventListener('fullscreenchange', queueLayoutSync)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('resize', queueLayoutSync)
      monitoredVideo.removeEventListener('loadedmetadata', onLoadedMetadata)
      monitoredVideo.removeEventListener('play', onPlaybackState)
      monitoredVideo.removeEventListener('ended', onPlaybackState)

      if (layoutSyncFrame) {
        cancelAnimationFrame(layoutSyncFrame)
        layoutSyncFrame = 0
      }
    }
  }

  const main = async (token) => {
    const ready = await waitElements()

    if (!ready || token !== navigationToken || !isLayoutEnabled()) return null

    beginAutoTheaterWindow()
    setStyle('yt-waiting-thumbnail', waitingThumbnailCSS)
    syncLayout()

    const stopMonitoring = monitorLayout()

    return () => {
      stopMonitoring()
      currentLayout = ''
      watchFlexy = null
      chat = null
      moviePlayer = null
      video = null
      sizeButton = null

      if (autoTheaterTimer) {
        clearTimeout(autoTheaterTimer)
        autoTheaterTimer = 0
      }

      autoTheaterAttempted = false
      autoTheaterWindowOpen = false

      clearChatTheaterMetrics()

      removeStyle('yt-theater-fill')
      removeStyle('yt-chat-theater')
      removeStyle('yt-video-only-fullscreen')
      removeStyle('yt-waiting-thumbnail')
    }
  }

  const run = async () => {
    const token = ++navigationToken

    pendingWaitCancel?.()
    cleanup?.()
    cleanup = null

    if (!isLayoutEnabled() || !isWatchPage()) return

    const dispose = await main(token)

    if (token !== navigationToken || !isLayoutEnabled()) {
      dispose?.()
      return
    }

    cleanup = dispose
  }

  ext?.onConfigChange?.(() => {
    const enabled = isLayoutEnabled()
    if (enabled === wasEnabled) return
    wasEnabled = enabled
    if (!enabled) {
      navigationToken++
      pendingWaitCancel?.()
      cleanup?.()
      cleanup = null
      dispatchResize()
      return
    }
    run()
  })

  if (wasEnabled) {
    run()
  }

  document.addEventListener('yt-navigate-finish', () => {
    run()
  })
})()
