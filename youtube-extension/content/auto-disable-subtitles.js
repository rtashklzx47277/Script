// YouTube Tweaks Extension — Auto Disable Subtitles (MAIN world)
// Adapted from YouTubeAutoDisableSubtitles.user.js for MV3 extension runtime.

(() => {
  'use strict'

  if (window.__youtubeTweaksExtSubtitles) return
  window.__youtubeTweaksExtSubtitles = true

  const ext = window.__youtubeTweaksExt || null
  const isSubtitlesDisableEnabled = () => !ext || ext.getConfig().autoDisableSubtitlesEnabled !== false

  const $ = (element) => document.querySelector(element)

  const CHECK_INTERVAL = 250
  const MAX_WAIT = 5000

  let cleanup = null
  let navigationToken = 0
  let pendingWaitCancel = null
  let wasEnabled = isSubtitlesDisableEnabled()

  const isWatchPage = () =>
    location.pathname === '/watch' ||
    location.pathname.startsWith('/live/')

  const findReadyPlayer = () => {
    const player = $('#movie_player')
    return (
      typeof player?.isSubtitlesOn === 'function' &&
      typeof player?.toggleSubtitles === 'function'
    ) ? player : null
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

  const disableSubtitlesIfNeeded = (moviePlayer) => {
    if (!isSubtitlesDisableEnabled()) return false
    if (
      typeof moviePlayer.isSubtitlesOn !== 'function' ||
      typeof moviePlayer.toggleSubtitles !== 'function'
    ) {
      return false
    }

    try {
      if (!moviePlayer.isSubtitlesOn()) {
        return false
      }

      moviePlayer.toggleSubtitles()
      return true
    } catch (_) {
      return false
    }
  }

  const main = async (token) => {
    const moviePlayer = await waitForMoviePlayer()
    if (!moviePlayer || token !== navigationToken || !isSubtitlesDisableEnabled()) return null

    if (disableSubtitlesIfNeeded(moviePlayer)) {
      return null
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

    interval = setInterval(() => {
      if (!isSubtitlesDisableEnabled()) {
        stop()
        return
      }
      if (disableSubtitlesIfNeeded(moviePlayer)) {
        stop()
      }
    }, CHECK_INTERVAL)

    timeout = setTimeout(stop, MAX_WAIT)

    return stop
  }

  const run = async () => {
    const token = ++navigationToken

    pendingWaitCancel?.()
    cleanup?.()
    cleanup = null

    if (!isSubtitlesDisableEnabled() || !isWatchPage()) return

    const stop = await main(token)

    if (token !== navigationToken || !isSubtitlesDisableEnabled()) {
      stop?.()
      return
    }

    cleanup = stop
  }

  ext?.onConfigChange?.(() => {
    const enabled = isSubtitlesDisableEnabled()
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
