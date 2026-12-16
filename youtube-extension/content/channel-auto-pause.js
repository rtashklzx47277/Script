// YouTube Tweaks Extension — Channel Auto Pause (MAIN world)
// Adapted from YouTubeChannelAutoPause.user.js for MV3 extension runtime.

(() => {
  'use strict'

  if (window.__youtubeTweaksExtChannelPause) return
  window.__youtubeTweaksExtChannelPause = true

  const ext = window.__youtubeTweaksExt || null
  const isChannelAutoPauseEnabled = () => !ext || ext.getConfig().channelAutoPauseEnabled !== false

  const $ = (element) => document.querySelector(element)

  const MAX_WAIT = 5000

  let cleanup = null
  let navigationToken = 0
  let pendingWaitCancel = null
  let wasEnabled = isChannelAutoPauseEnabled()

  const isChannelPage = () =>
    /^\/(?:@[^/]+|channel\/[^/]+|user\/[^/]+|c\/[^/]+)(?:\/featured)?\/?$/i.test(location.pathname)

  const findChannelVideo = () => {
    const visible = $('ytd-browse:not([hidden]) video')
    if (visible) return visible

    const cached = $('ytd-browse video')
    return cached && !cached.closest?.('ytd-browse[hidden]') ? cached : null
  }

  const waitForChannelVideo = () =>
    new Promise((resolve) => {
      const currentVideo = findChannelVideo()

      if (currentVideo) {
        resolve(currentVideo)
        return
      }

      const observer = new MutationObserver(() => {
        const video = findChannelVideo()

        if (!video) return

        finish(video)
      })

      let settled = false
      let fallbackTimer = 0
      let pollTimer = 0
      const cancel = () => finish(null)
      const finish = (video) => {
        if (settled) return
        settled = true
        clearTimeout(fallbackTimer)
        clearInterval(pollTimer)
        observer.disconnect()
        if (pendingWaitCancel === cancel) pendingWaitCancel = null
        resolve(video)
      }

      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
      })

      pendingWaitCancel = cancel
      fallbackTimer = setTimeout(() => {
        observer.disconnect()
        let pollTicks = 0
        pollTimer = setInterval(() => {
          const video = findChannelVideo()
          if (video) {
            finish(video)
            return
          }
          if (++pollTicks >= 60) finish(null)
        }, 1000)
      }, 10000)
    })

  const main = async (token) => {
    const video = await waitForChannelVideo()
    if (!video || token !== navigationToken || !isChannelAutoPauseEnabled()) return null

    if (!video.paused) {
      video.pause()
      return null
    }

    let timeout = 0

    const handlePlay = () => {
      if (!isChannelAutoPauseEnabled()) {
        stop()
        return
      }
      video.pause()
      stop()
    }

    const stop = () => {
      video.removeEventListener('play', handlePlay)

      if (timeout) {
        clearTimeout(timeout)
        timeout = 0
      }
    }

    video.addEventListener('play', handlePlay)
    timeout = setTimeout(stop, MAX_WAIT)

    return stop
  }

  const run = async () => {
    const token = ++navigationToken

    pendingWaitCancel?.()
    cleanup?.()
    cleanup = null

    if (!isChannelAutoPauseEnabled() || !isChannelPage()) return

    const stop = await main(token)

    if (token !== navigationToken || !isChannelAutoPauseEnabled()) {
      stop?.()
      return
    }

    cleanup = stop
  }

  ext?.onConfigChange?.(() => {
    const enabled = isChannelAutoPauseEnabled()
    if (enabled === wasEnabled) return
    wasEnabled = enabled
    if (!enabled) {
      navigationToken++
      pendingWaitCancel?.()
      cleanup?.()
      cleanup = null
      return
    }
    if (isChannelPage()) {
      run()
    }
  })

  document.addEventListener('yt-navigate-finish', run)

  if (wasEnabled && isChannelPage()) {
    run()
  }
})()
