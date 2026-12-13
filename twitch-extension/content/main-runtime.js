;(() => {
  'use strict'

  if (window.__twitchTweaksExt) return

  const configApi = globalThis.__TWITCH_TWEAKS_CONFIG__
  if (!configApi) return

  const {
    BRIDGE_CHANNEL,
    BRIDGE_DIR_TO_MAIN,
    BRIDGE_DIR_TO_BRIDGE,
    DEFAULT_EXT_CONFIG,
    normalizeExtConfig,
    normalizeChatSettings,
    normalizePinnedStreamers,
    normalizeFavoriteEmotes,
  } = configApi

  let extConfig = normalizeExtConfig(DEFAULT_EXT_CONFIG)
  let syncedData = {
    chatSettings: null,
    pinnedStreamers: null,
    favoriteEmotes: null,
    hydrated: false,
  }

  const configListeners = new Set()
  const storageListeners = new Set()
  const pendingRequests = new Map()
  let nextRequestId = 0
  let lastWatchStatus = { channel: null, count: -1 }

  const jsonEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b)

  const getTargetOrigin = () =>
    typeof location !== 'undefined' && location.origin && location.origin !== 'null'
      ? location.origin
      : '*'

  const sendToBridge = (payload) => {
    try {
      window.postMessage(
        {
          __twitchTweaksBridge: BRIDGE_CHANNEL,
          direction: BRIDGE_DIR_TO_BRIDGE,
          payload,
        },
        getTargetOrigin()
      )
      return true
    } catch (_) {
      return false
    }
  }

  const resolvePendingRequest = (requestId, result) => {
    const entry = pendingRequests.get(requestId)
    if (!entry) return
    pendingRequests.delete(requestId)
    clearTimeout(entry.timer)
    entry.resolve(result)
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return
    const data = event.data
    if (
      !data ||
      data.__twitchTweaksBridge !== BRIDGE_CHANNEL ||
      data.direction !== BRIDGE_DIR_TO_MAIN
    ) {
      return
    }
    const payload = data.payload
    if (!payload || typeof payload !== 'object') return

    if (payload.type === 'BRIDGE_RESPONSE') {
      resolvePendingRequest(payload.requestId, {
        ok: Boolean(payload.ok),
        error: payload.error || '',
      })
      return
    }

    if (payload.type === 'SYNC_STATE') {
      const nextConfig = normalizeExtConfig(payload.extConfig)
      const configChanged = !jsonEqual(extConfig, nextConfig)
      extConfig = nextConfig

      const incoming = payload.syncedData || {}
      const nextChat =
        incoming.chatSettings && typeof incoming.chatSettings === 'object'
          ? normalizeChatSettings(incoming.chatSettings)
          : syncedData.chatSettings
      const nextPinned = Array.isArray(incoming.pinnedStreamers)
        ? normalizePinnedStreamers(incoming.pinnedStreamers)
        : syncedData.pinnedStreamers
      const nextFavs = Array.isArray(incoming.favoriteEmotes)
        ? normalizeFavoriteEmotes(incoming.favoriteEmotes)
        : syncedData.favoriteEmotes

      const storageChangedKeys = []
      if (!jsonEqual(syncedData.chatSettings, nextChat)) storageChangedKeys.push('chatSettings')
      if (!jsonEqual(syncedData.pinnedStreamers, nextPinned)) storageChangedKeys.push('pinnedStreamers')
      if (!jsonEqual(syncedData.favoriteEmotes, nextFavs)) storageChangedKeys.push('favoriteEmotes')

      syncedData = {
        chatSettings: nextChat,
        pinnedStreamers: nextPinned,
        favoriteEmotes: nextFavs,
        hydrated: Boolean(incoming.hydrated || syncedData.hydrated),
      }

      if (configChanged) {
        for (const fn of [...configListeners]) {
          try {
            fn(extConfig)
          } catch (_) {}
        }
      }

      if (storageChangedKeys.length > 0) {
        for (const fn of [...storageListeners]) {
          try {
            fn({ changedKeys: storageChangedKeys, syncedData })
          } catch (_) {}
        }
      }
    }
  })

  const api = {
    getConfig: () => ({ ...extConfig }),
    getSyncedData: () => ({
      chatSettings: syncedData.chatSettings
        ? {
            ...syncedData.chatSettings,
            users: [...syncedData.chatSettings.users],
            excludedUsers: [...syncedData.chatSettings.excludedUsers],
            watchUsers: [...syncedData.chatSettings.watchUsers],
          }
        : null,
      pinnedStreamers: syncedData.pinnedStreamers ? [...syncedData.pinnedStreamers] : null,
      favoriteEmotes: syncedData.favoriteEmotes
        ? syncedData.favoriteEmotes.map((item) => ({ ...item }))
        : null,
      hydrated: syncedData.hydrated,
    }),
    onConfigChange: (fn) => {
      if (typeof fn !== 'function') return () => {}
      configListeners.add(fn)
      return () => configListeners.delete(fn)
    },
    onStorageSync: (fn) => {
      if (typeof fn !== 'function') return () => {}
      storageListeners.add(fn)
      return () => storageListeners.delete(fn)
    },
    saveChatSettings: (next) => {
      const normalized = normalizeChatSettings(next)
      syncedData = { ...syncedData, chatSettings: normalized }
      sendToBridge({ type: 'SAVE_CHAT_SETTINGS', value: normalized })
    },
    saveFavoriteEmotes: (next) => {
      const normalized = normalizeFavoriteEmotes(next)
      syncedData = { ...syncedData, favoriteEmotes: normalized }
      sendToBridge({ type: 'SAVE_FAVORITE_EMOTES', value: normalized })
    },
    savePinnedStreamers: (next) => {
      const normalized = normalizePinnedStreamers(next)
      syncedData = { ...syncedData, pinnedStreamers: normalized }
      sendToBridge({ type: 'SAVE_PINNED_STREAMERS', value: normalized })
    },
    prepareScreenshotDownload: (filename, subfolder, timeoutMs = 1500) => {
      const requestId = `req-${++nextRequestId}`
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          resolvePendingRequest(requestId, { ok: false, error: 'timeout' })
        }, timeoutMs)
        pendingRequests.set(requestId, { resolve, timer })
        if (
          !sendToBridge({
            type: 'PREPARE_SCREENSHOT_DOWNLOAD',
            requestId,
            filename,
            subfolder,
          })
        ) {
          resolvePendingRequest(requestId, { ok: false, error: 'dispatch failed' })
        }
      })
    },
    canUseExtensionNotifications: () => extConfig.useExtensionNotifications !== false,
    showWatchNotification: ({ channel, title, message, tag } = {}) => {
      sendToBridge({
        type: 'SHOW_WATCH_NOTIFICATION',
        channel: String(channel || ''),
        title: String(title || ''),
        message: String(message || ''),
        tag: String(tag || ''),
      })
      return true
    },
    updateWatchStatus: (channel, onlineCount) => {
      const ch = String(channel || '')
      const count = Math.max(0, Math.floor(Number(onlineCount) || 0))
      if (lastWatchStatus.channel === ch && lastWatchStatus.count === count) return
      lastWatchStatus = { channel: ch, count }
      sendToBridge({
        type: 'WATCH_STATUS_UPDATE',
        channel: ch,
        onlineCount: count,
      })
    },
  }

  window.__twitchTweaksExt = api
  window.__TWITCH_TWEAKS_EXT_ACTIVE__ = true

  sendToBridge({ type: 'MAIN_READY' })
})()
