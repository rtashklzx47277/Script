// YouTube Tweaks Extension — Default Max Quality (MAIN world)
// Adapted from YouTubeDefaultMaxQuality.user.js for MV3 extension runtime.

(() => {
  'use strict'

  if (window.__youtubeTweaksExtQuality) return
  window.__youtubeTweaksExtQuality = true

  const ext = window.__youtubeTweaksExt || null
  const isMaxQualityEnabled = () => !ext || ext.getConfig().defaultMaxQualityEnabled !== false

  const $ = (element) => document.querySelector(element)

  const CHECK_INTERVAL = 250
  const MAX_WAIT = 5000

  let cleanup = null
  let navigationToken = 0
  let pendingWaitCancel = null
  let wasEnabled = isMaxQualityEnabled()

  const isWatchPage = () =>
    location.pathname === '/watch' ||
    location.pathname.startsWith('/live/')

  const findReadyPlayer = () => {
    const player = $('#movie_player')
    if (
      typeof player?.getAvailableQualityLevels !== 'function' ||
      typeof player?.setPlaybackQualityRange !== 'function'
    ) return null

    try {
      const levels = player.getAvailableQualityLevels()
      return Array.isArray(levels) && levels.length > 0 ? player : null
    } catch (_) {
      return null
    }
  }

  const waitForMoviePlayer = () =>
    new Promise((resolve) => {
      const currentPlayer = findReadyPlayer()

      if (currentPlayer) {
        resolve(currentPlayer)
        return
      }

      const observer = new MutationObserver(() => {
        const moviePlayer = findReadyPlayer()

        if (!moviePlayer) return

        finish(moviePlayer)
      })

      let fallbackTimer = 0
      let pollTimer = 0
      let settled = false
      const cancel = () => finish(null)
      const finish = (moviePlayer) => {
        if (settled) return
        settled = true
        clearTimeout(fallbackTimer)
        clearInterval(pollTimer)
        observer.disconnect()
        if (pendingWaitCancel === cancel) pendingWaitCancel = null
        resolve(moviePlayer)
      }

      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
      })

      pendingWaitCancel = cancel
      const checkPlayer = () => {
        const moviePlayer = findReadyPlayer()
        if (moviePlayer) finish(moviePlayer)
      }
      pollTimer = setInterval(checkPlayer, CHECK_INTERVAL)
      fallbackTimer = setTimeout(() => {
        observer.disconnect()
        clearInterval(pollTimer)
        let pollTicks = 0
        pollTimer = setInterval(() => {
          const moviePlayer = findReadyPlayer()
          if (moviePlayer) {
            finish(moviePlayer)
            return
          }
          if (++pollTicks >= 60) finish(null)
        }, 1000)
      }, 10000)
    })

  const main = async (token) => {
    const moviePlayer = await waitForMoviePlayer()
    if (!moviePlayer || token !== navigationToken || !isMaxQualityEnabled()) return null

    let appliedQuality = null

    const applyMaxQuality = () => {
      if (!isMaxQualityEnabled()) return
      if (
        typeof moviePlayer.getAvailableQualityLevels !== 'function' ||
        typeof moviePlayer.setPlaybackQualityRange !== 'function'
      ) {
        return
      }

      try {
        const qualityLevels = moviePlayer.getAvailableQualityLevels()

        if (!Array.isArray(qualityLevels) || qualityLevels.length === 0) return

        const maxQuality = qualityLevels[0]
        if (!maxQuality || maxQuality === appliedQuality) return

        moviePlayer.setPlaybackQualityRange(maxQuality)
        appliedQuality = maxQuality
      } catch (_) {}
    }

    let interval = 0
    let timeout = 0

    const stop = () => {
      if (interval) {
        clearInterval(interval)
        interval = 0
      }

      if (timeout) {
        clearTimeout(timeout)
        timeout = 0
      }
    }

    applyMaxQuality()

    interval = setInterval(() => {
      if (!isMaxQualityEnabled()) {
        stop()
        return
      }
      applyMaxQuality()
    }, CHECK_INTERVAL)
    timeout = setTimeout(stop, MAX_WAIT)

    return stop
  }

  const run = async () => {
    const token = ++navigationToken

    pendingWaitCancel?.()
    cleanup?.()
    cleanup = null

    if (!isMaxQualityEnabled() || !isWatchPage()) return

    const stop = await main(token)

    if (token !== navigationToken || !isMaxQualityEnabled()) {
      stop?.()
      return
    }

    cleanup = stop
  }

  ext?.onConfigChange?.(() => {
    const enabled = isMaxQualityEnabled()
    if (enabled === wasEnabled) return
    wasEnabled = enabled
    if (!enabled) {
      navigationToken++
      pendingWaitCancel?.()
      cleanup?.()
      cleanup = null
      return
    }
    if (isWatchPage()) {
      run()
    }
  })

  document.addEventListener('yt-navigate-finish', run)

  if (wasEnabled && isWatchPage()) {
    run()
  }
})()
