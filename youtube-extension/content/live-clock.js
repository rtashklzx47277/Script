// YouTube Tweaks Extension — Live Clock (MAIN world)
// Adapted from YouTubeLiveClock.user.js for MV3 extension runtime.

(() => {
  'use strict'

  if (window.__youtubeTweaksExtClock) return
  window.__youtubeTweaksExtClock = true

  const ext = window.__youtubeTweaksExt || null
  const readExtConfig = () => {
    const raw = ext?.getConfig?.()
    if (!raw || typeof raw !== 'object') {
      return { liveClockEnabled: true, liveClockFormat: 1 }
    }
    return raw
  }
  let cachedConfig = readExtConfig()
  const getExtConfig = () => cachedConfig
  const isClockEnabled = () => getExtConfig().liveClockEnabled !== false

  const $ = (element) => document.querySelector(element)
  const addStyle = (css) => {
    const styleElement = document.createElement('style')
    styleElement.id = 'ytt-live-clock-style'
    styleElement.textContent = css
    ;(document.head || document.documentElement).appendChild(styleElement)
    return styleElement
  }

  const WEEK_SHORT_FORMAT = new Intl.DateTimeFormat('en-US', { weekday: 'short' })
  const WEEK_FULL_FORMAT = new Intl.DateTimeFormat('en-US', { weekday: 'long' })
  const MONTH_FULL_FORMAT = new Intl.DateTimeFormat('en-US', { month: 'long' })

  let currentVideoId = null
  let timeContent
  let timeWrapper
  let progressBar
  let progressObserver = null
  let currentClock = null
  let refreshClockText = null
  let lifecycleTimer = 0
  let visibilityCleanup = null
  let pendingWaitCancel = null
  let navigationToken = 0

  const clockStyleEl = addStyle(`
    .ytp-chrome-bottom .ytp-time-display,
    .ytp-chrome-bottom .ytp-right-controls {
      display: flex !important;
    }

    #yt-live-clock-absolute,
    #yt-live-clock-elapsed {
      margin-left: 1em !important;
      font-weight: normal !important;
      white-space: nowrap !important;
    }
  `)
  clockStyleEl.disabled = !isClockEnabled()

  const twoDigit = (num) =>
    String(num).padStart(2, '0')

  const timeFormat = (time) => {
    const totalSeconds = Math.max(0, Math.floor(Number(time) || 0))
    const second = totalSeconds % 60
    const minute = Math.floor((totalSeconds / 60) % 60)
    const hour = Math.floor(totalSeconds / 3600)

    return hour > 0
      ? `${hour}:${twoDigit(minute)}:${twoDigit(second)}`
      : `${minute}:${twoDigit(second)}`
  }

  const dateFormat = (date) => {
    const year = date.getFullYear()
    const month = twoDigit(date.getMonth() + 1)
    const day = twoDigit(date.getDate())
    const time = `${twoDigit(date.getHours())}:${twoDigit(date.getMinutes())}:${twoDigit(date.getSeconds())}`
    const format = Number(getExtConfig().liveClockFormat)

    switch (format) {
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

  const removeClocks = () => {
    $('#yt-live-clock-absolute')?.remove()
    $('#yt-live-clock-elapsed')?.remove()
  }

  const cleanup = () => {
    if (lifecycleTimer) clearInterval(lifecycleTimer)
    lifecycleTimer = 0
    visibilityCleanup?.()
    visibilityCleanup = null
    progressObserver?.disconnect()
    progressObserver = null
    currentClock = null
    refreshClockText = null
    removeClocks()
  }

  const getVideoIdFromUrl = (rawUrl) => {
    try {
      const url = new URL(rawUrl, location.origin)

      if (url.pathname === '/watch') {
        return url.searchParams.get('v')
      }

      if (url.pathname.startsWith('/live/')) {
        return url.pathname.split('/')[2] || null
      }
    } catch (_) {
      return null
    }

    return null
  }

  const parseMicroformat = (microformatScript, videoId) => {
    try {
      const data = JSON.parse(microformatScript?.textContent ?? '')
      const embedUrl = new URL(data?.embedUrl, location.origin)
      const embeddedVideoId = embedUrl.pathname.startsWith('/embed/')
        ? embedUrl.pathname.split('/')[2]
        : null

      return embeddedVideoId === videoId ? data : null
    } catch (_) {
      return null
    }
  }

  const waitElements = (videoId) => {
    return new Promise((resolve) => {
      const check = () => {
        const nextTimeContent = $('.ytp-chrome-bottom .ytp-time-contents')
        const nextTimeWrapper = $('.ytp-chrome-bottom .ytp-time-wrapper')
        const nextProgressBar = $('.ytp-chrome-bottom .ytp-progress-bar')

        const microformatScript = $('#microformat script')
        const microformatData = parseMicroformat(microformatScript, videoId)

        if (!nextTimeContent || !nextTimeWrapper || !nextProgressBar || !microformatData) {
          return null
        }

        return {
          timeContent: nextTimeContent,
          timeWrapper: nextTimeWrapper,
          progressBar: nextProgressBar,
          microformatData,
        }
      }

      const initialResult = check()

      if (initialResult) {
        resolve(initialResult)
        return
      }

      let microformatObserver = null
      let observedMicroformat = null
      let settled = false
      let fallbackTimer = 0
      let pollTimer = 0

      const finish = (result) => {
        if (settled) return
        settled = true
        clearTimeout(fallbackTimer)
        clearInterval(pollTimer)
        observer.disconnect()
        microformatObserver?.disconnect()
        if (pendingWaitCancel === cancel) pendingWaitCancel = null
        resolve(result)
      }

      const cancel = () => finish(null)

      const watchMicroformat = () => {
        const microformat = $('#microformat')
        if (microformat === observedMicroformat) return

        microformatObserver?.disconnect()
        observedMicroformat = microformat
        if (!microformat) return

        microformatObserver = new MutationObserver(() => {
          const result = check()
          if (result) finish(result)
        })
        microformatObserver.observe(microformat, {
          childList: true,
          characterData: true,
          subtree: true,
        })
      }

      const observer = new MutationObserver(() => {
        watchMicroformat()
        const result = check()
        if (result) finish(result)
      })

      observer.observe(document.body, {
        childList: true,
        subtree: true,
      })

      watchMicroformat()
      pendingWaitCancel = cancel

      fallbackTimer = setTimeout(() => {
        observer.disconnect()
        let pollTicks = 0
        pollTimer = setInterval(() => {
          watchMicroformat()
          const result = check()
          if (result) {
            finish(result)
            return
          }
          if (++pollTicks >= 60) finish(null)
        }, 1000)
      }, 10000)
    })
  }

  const getPublication = (microformatData) => {
    const publications = Array.isArray(microformatData?.publication)
      ? microformatData.publication
      : microformatData?.publication
        ? [microformatData.publication]
        : []

    return publications.find((item) => item?.startDate) ?? null
  }

  const getClock = (publication) => {
    const isArchived = Boolean(publication.endDate)
    const clockId = isArchived
      ? 'yt-live-clock-absolute'
      : 'yt-live-clock-elapsed'

    const staleClockId = isArchived
      ? 'yt-live-clock-elapsed'
      : 'yt-live-clock-absolute'

    $(`#${staleClockId}`)?.remove()

    let clock = $(`#${clockId}`)

    if (!clock) {
      clock = document.createElement('span')
      clock.id = clockId

      const targetNode = isArchived
        ? timeContent
        : timeWrapper

      targetNode.appendChild(clock)
    }

    return clock
  }

  const getClockText = (publication) => {
    const progressTime = Number(progressBar.getAttribute('aria-valuenow')) || 0

    if (publication.endDate) {
      const startTime = Date.parse(publication.startDate)

      if (Number.isFinite(startTime)) {
        return dateFormat(new Date(startTime + progressTime * 1000))
      }
    }

    return timeFormat(progressTime)
  }

  const main = async (videoId) => {
    if (!isClockEnabled()) return
    if (
      currentVideoId === videoId &&
      progressObserver &&
      progressBar?.isConnected &&
      currentClock?.isConnected &&
      $('.ytp-chrome-bottom .ytp-progress-bar') === progressBar
    ) return

    const token = ++navigationToken

    pendingWaitCancel?.()
    currentVideoId = videoId
    cleanup()

    const result = await waitElements(videoId)

    if (!result || token !== navigationToken || videoId !== currentVideoId || !isClockEnabled()) return

    timeContent = result.timeContent
    timeWrapper = result.timeWrapper
    progressBar = result.progressBar

    const publication = getPublication(result.microformatData)

    if (!publication) {
      removeClocks()
      return
    }

    const liveClock = getClock(publication)
    currentClock = liveClock
    const updateClock = () => {
      if (!isClockEnabled() || document.hidden) return
      const nextText = getClockText(publication)

      if (liveClock.textContent !== nextText) {
        liveClock.textContent = nextText
      }
    }
    refreshClockText = updateClock

    updateClock()

    progressObserver = new MutationObserver(updateClock)
    progressObserver.observe(progressBar, {
      attributes: true,
      attributeFilter: ['aria-valuenow'],
    })

    const checkClockLifecycle = () => {
      if (!isClockEnabled() || document.hidden) return false
      if (
        !progressBar?.isConnected ||
        !currentClock?.isConnected ||
        $('.ytp-chrome-bottom .ytp-progress-bar') !== progressBar
      ) {
        main(videoId)
        return true
      }
      return false
    }

    const onVisibilityChange = () => {
      if (document.hidden) return
      if (!checkClockLifecycle()) updateClock()
    }

    document.addEventListener?.('visibilitychange', onVisibilityChange)
    visibilityCleanup = () => {
      document.removeEventListener?.('visibilitychange', onVisibilityChange)
    }

    lifecycleTimer = setInterval(checkClockLifecycle, 2500)
  }

  const handleNavigation = (rawUrl) => {
    if (!isClockEnabled()) {
      navigationToken++
      pendingWaitCancel?.()
      currentVideoId = null
      cleanup()
      return
    }

    const videoId = getVideoIdFromUrl(rawUrl)

    if (!videoId) {
      navigationToken++
      pendingWaitCancel?.()
      currentVideoId = null
      cleanup()
      return
    }

    main(videoId)
  }

  ext?.onConfigChange?.(() => {
    cachedConfig = readExtConfig()
    const enabled = isClockEnabled()
    clockStyleEl.disabled = !enabled
    if (!enabled) {
      navigationToken++
      pendingWaitCancel?.()
      currentVideoId = null
      cleanup()
      return
    }
    if (!currentClock?.isConnected) {
      handleNavigation(location.href)
    } else {
      refreshClockText?.()
    }
  })

  document.addEventListener('yt-navigate-finish', (event) => {
    const url =
      event?.detail?.endpoint?.commandMetadata?.webCommandMetadata?.url ??
      location.href

    handleNavigation(url)
  })

  if (isClockEnabled()) {
    handleNavigation(location.href)
  }
})()
