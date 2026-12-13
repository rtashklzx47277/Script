;(() => {
  'use strict'

  if (globalThis.__twitchTweaksBridgeLoaded) return
  globalThis.__twitchTweaksBridgeLoaded = true

  const configApi = globalThis.__TWITCH_TWEAKS_CONFIG__
  if (!configApi) return

  const {
    BRIDGE_CHANNEL,
    BRIDGE_DIR_TO_MAIN,
    BRIDGE_DIR_TO_BRIDGE,
    LOCAL_STORAGE_KEYS,
    STORAGE_KEYS,
    DEFAULT_EXT_CONFIG,
    normalizeExtConfig,
    normalizeChatSettings,
    normalizePinnedStreamers,
    normalizeFavoriteEmotes,
  } = configApi

  const snapshot = {
    extConfig: normalizeExtConfig(DEFAULT_EXT_CONFIG),
    chatSettings: null,
    pinnedStreamers: null,
    favoriteEmotes: null,
    hydrated: false,
  }

  const jsonEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b)

  const getTargetOrigin = () =>
    typeof location !== 'undefined' && location.origin && location.origin !== 'null'
      ? location.origin
      : '*'

  const sendToMain = (payload) => {
    try {
      window.postMessage(
        {
          __twitchTweaksBridge: BRIDGE_CHANNEL,
          direction: BRIDGE_DIR_TO_MAIN,
          payload,
        },
        getTargetOrigin()
      )
    } catch (_) {}
  }

  const readLocalStorageJson = (key) => {
    try {
      const raw = window.localStorage?.getItem(key)
      if (!raw) return null
      return JSON.parse(raw)
    } catch (_) {
      return null
    }
  }

  const mirrorToLocalStorage = (key, value) => {
    if (value === null || value === undefined) return
    try {
      const serialized = JSON.stringify(value)
      if (window.localStorage?.getItem(key) !== serialized) {
        window.localStorage?.setItem(key, serialized)
      }
    } catch (_) {}
  }

  const writeSyncWithFallback = async (syncKey, fallbackLocalKey, value) => {
    try {
      await chrome.storage.sync.set({ [syncKey]: value })
      try {
        await chrome.storage.local.remove(fallbackLocalKey)
      } catch (_) {}
      return 'sync'
    } catch (_) {
      try {
        await chrome.storage.local.set({ [fallbackLocalKey]: value })
        try {
          await chrome.storage.sync.remove(syncKey)
        } catch (_) {}
        return 'local'
      } catch (_) {
        return 'failed'
      }
    }
  }

  const readSyncWithFallback = (syncData, localData, syncKey, fallbackLocalKey) => {
    if (syncData && Object.prototype.hasOwnProperty.call(syncData, syncKey) && syncData[syncKey] !== undefined) {
      return { exists: true, value: syncData[syncKey] }
    }
    if (
      localData &&
      Object.prototype.hasOwnProperty.call(localData, fallbackLocalKey) &&
      localData[fallbackLocalKey] !== undefined
    ) {
      return { exists: true, value: localData[fallbackLocalKey] }
    }
    return { exists: false, value: undefined }
  }

  const hasNonEmptyChatSettings = (parsed) =>
    Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length > 0)

  const dispatchSyncState = (changedKeys) => {
    sendToMain({
      type: 'SYNC_STATE',
      changedKeys,
      extConfig: snapshot.extConfig,
      syncedData: {
        chatSettings: snapshot.chatSettings,
        pinnedStreamers: snapshot.pinnedStreamers,
        favoriteEmotes: snapshot.favoriteEmotes,
        hydrated: snapshot.hydrated,
      },
    })
  }

  const loadAndMigrateAll = async () => {
    let syncData = {}
    let localData = {}
    try {
      syncData = await chrome.storage.sync.get([
        STORAGE_KEYS.extConfig,
        STORAGE_KEYS.chatSettings,
        STORAGE_KEYS.pinnedStreamers,
      ])
    } catch (_) {}
    try {
      localData = await chrome.storage.local.get([
        STORAGE_KEYS.extConfigFallback,
        STORAGE_KEYS.chatSettingsFallback,
        STORAGE_KEYS.pinnedStreamersFallback,
        STORAGE_KEYS.favoriteEmotes,
        STORAGE_KEYS.migrationMeta,
      ])
    } catch (_) {}

    const migratedKeys = []
    const extEntry = readSyncWithFallback(
      syncData,
      localData,
      STORAGE_KEYS.extConfig,
      STORAGE_KEYS.extConfigFallback
    )
    snapshot.extConfig = normalizeExtConfig(extEntry.value)

    const chatEntry = readSyncWithFallback(
      syncData,
      localData,
      STORAGE_KEYS.chatSettings,
      STORAGE_KEYS.chatSettingsFallback
    )
    if (chatEntry.exists) {
      snapshot.chatSettings = normalizeChatSettings(chatEntry.value)
      mirrorToLocalStorage(LOCAL_STORAGE_KEYS.chatSettings, snapshot.chatSettings)
    } else {
      const legacyChat = readLocalStorageJson(LOCAL_STORAGE_KEYS.chatSettings)
      if (hasNonEmptyChatSettings(legacyChat)) {
        const normalized = normalizeChatSettings(legacyChat)
        snapshot.chatSettings = normalized
        await writeSyncWithFallback(
          STORAGE_KEYS.chatSettings,
          STORAGE_KEYS.chatSettingsFallback,
          normalized
        )
        migratedKeys.push('chatSettings')
      }
    }

    const pinnedEntry = readSyncWithFallback(
      syncData,
      localData,
      STORAGE_KEYS.pinnedStreamers,
      STORAGE_KEYS.pinnedStreamersFallback
    )
    if (pinnedEntry.exists) {
      snapshot.pinnedStreamers = normalizePinnedStreamers(pinnedEntry.value)
      mirrorToLocalStorage(LOCAL_STORAGE_KEYS.pinnedStreamers, snapshot.pinnedStreamers)
    } else {
      const legacyPinned = readLocalStorageJson(LOCAL_STORAGE_KEYS.pinnedStreamers)
      const normalizedPinned = Array.isArray(legacyPinned) ? normalizePinnedStreamers(legacyPinned) : []
      if (normalizedPinned.length > 0) {
        snapshot.pinnedStreamers = normalizedPinned
        await writeSyncWithFallback(
          STORAGE_KEYS.pinnedStreamers,
          STORAGE_KEYS.pinnedStreamersFallback,
          normalizedPinned
        )
        migratedKeys.push('pinnedStreamers')
      }
    }

    if (
      localData &&
      Object.prototype.hasOwnProperty.call(localData, STORAGE_KEYS.favoriteEmotes) &&
      localData[STORAGE_KEYS.favoriteEmotes] !== undefined
    ) {
      snapshot.favoriteEmotes = normalizeFavoriteEmotes(localData[STORAGE_KEYS.favoriteEmotes])
      mirrorToLocalStorage(LOCAL_STORAGE_KEYS.favoriteEmotes, snapshot.favoriteEmotes)
    } else {
      const legacyFavs = readLocalStorageJson(LOCAL_STORAGE_KEYS.favoriteEmotes)
      const normalizedFavs = Array.isArray(legacyFavs) ? normalizeFavoriteEmotes(legacyFavs) : []
      if (normalizedFavs.length > 0) {
        snapshot.favoriteEmotes = normalizedFavs
        try {
          await chrome.storage.local.set({ [STORAGE_KEYS.favoriteEmotes]: normalizedFavs })
        } catch (_) {}
        migratedKeys.push('favoriteEmotes')
      }
    }

    if (migratedKeys.length > 0) {
      try {
        const existingMeta = localData?.[STORAGE_KEYS.migrationMeta]
        const prevKeys = Array.isArray(existingMeta?.migratedKeys) ? existingMeta.migratedKeys : []
        await chrome.storage.local.set({
          [STORAGE_KEYS.migrationMeta]: {
            migratedFromLocalStorage: true,
            migratedAt: Date.now(),
            migratedKeys: [...new Set([...prevKeys, ...migratedKeys])],
          },
        })
      } catch (_) {}
    }

    snapshot.hydrated = true
    dispatchSyncState(['extConfig', 'chatSettings', 'pinnedStreamers', 'favoriteEmotes'])
  }

  const initPromise = loadAndMigrateAll()

  const safeSendMessage = async (msg) => {
    try {
      return await chrome.runtime.sendMessage(msg)
    } catch (error) {
      return { ok: false, error: error?.message || 'Extension context unavailable' }
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return
    const data = event.data
    if (
      !data ||
      data.__twitchTweaksBridge !== BRIDGE_CHANNEL ||
      data.direction !== BRIDGE_DIR_TO_BRIDGE
    ) {
      return
    }
    const payload = data.payload
    if (!payload || typeof payload !== 'object') return

    const { type, requestId } = payload

    if (type === 'MAIN_READY') {
      ;(async () => {
        await initPromise
        dispatchSyncState(['extConfig', 'chatSettings', 'pinnedStreamers', 'favoriteEmotes'])
      })()
      return
    }

    if (type === 'SAVE_CHAT_SETTINGS') {
      ;(async () => {
        await initPromise
        const normalized = normalizeChatSettings(payload.value)
        if (!jsonEqual(snapshot.chatSettings, normalized)) {
          snapshot.chatSettings = normalized
        }
        await writeSyncWithFallback(
          STORAGE_KEYS.chatSettings,
          STORAGE_KEYS.chatSettingsFallback,
          normalized
        )
      })()
      return
    }

    if (type === 'SAVE_FAVORITE_EMOTES') {
      ;(async () => {
        await initPromise
        const normalized = normalizeFavoriteEmotes(payload.value)
        if (!jsonEqual(snapshot.favoriteEmotes, normalized)) {
          snapshot.favoriteEmotes = normalized
        }
        try {
          await chrome.storage.local.set({ [STORAGE_KEYS.favoriteEmotes]: normalized })
        } catch (_) {}
      })()
      return
    }

    if (type === 'SAVE_PINNED_STREAMERS') {
      ;(async () => {
        await initPromise
        const normalized = normalizePinnedStreamers(payload.value)
        if (!jsonEqual(snapshot.pinnedStreamers, normalized)) {
          snapshot.pinnedStreamers = normalized
        }
        await writeSyncWithFallback(
          STORAGE_KEYS.pinnedStreamers,
          STORAGE_KEYS.pinnedStreamersFallback,
          normalized
        )
      })()
      return
    }

    if (type === 'PREPARE_SCREENSHOT_DOWNLOAD') {
      ;(async () => {
        const res = await safeSendMessage({
          type: 'PREPARE_SCREENSHOT_DOWNLOAD',
          filename: payload.filename,
          subfolder: payload.subfolder,
        })
        if (requestId) {
          sendToMain({
            type: 'BRIDGE_RESPONSE',
            requestId,
            ok: Boolean(res?.ok),
            error: res?.error || '',
          })
        }
      })()
      return
    }

    if (type === 'SHOW_WATCH_NOTIFICATION') {
      ;(async () => {
        const res = await safeSendMessage({
          type: 'SHOW_WATCH_NOTIFICATION',
          channel: payload.channel,
          title: payload.title,
          message: payload.message,
          tag: payload.tag,
        })
        if (requestId) {
          sendToMain({
            type: 'BRIDGE_RESPONSE',
            requestId,
            ok: Boolean(res?.ok),
            error: res?.error || '',
          })
        }
      })()
      return
    }

    if (type === 'WATCH_STATUS_UPDATE') {
      safeSendMessage({
        type: 'WATCH_STATUS_UPDATE',
        channel: payload.channel,
        onlineCount: payload.onlineCount,
      })
    }
  })

  try {
    chrome.storage?.onChanged?.addListener((changes, areaName) => {
      ;(async () => {
        await initPromise
        if (!changes || typeof changes !== 'object') return
        const changedKeys = []

        if (
          (areaName === 'sync' && Object.prototype.hasOwnProperty.call(changes, STORAGE_KEYS.extConfig)) ||
          (areaName === 'local' && Object.prototype.hasOwnProperty.call(changes, STORAGE_KEYS.extConfigFallback))
        ) {
          const change =
            areaName === 'sync'
              ? changes[STORAGE_KEYS.extConfig]
              : changes[STORAGE_KEYS.extConfigFallback]
          if (change && change.newValue !== undefined) {
            const next = normalizeExtConfig(change.newValue)
            if (!jsonEqual(snapshot.extConfig, next)) {
              snapshot.extConfig = next
              changedKeys.push('extConfig')
            }
          }
        }

        if (
          (areaName === 'sync' && Object.prototype.hasOwnProperty.call(changes, STORAGE_KEYS.chatSettings)) ||
          (areaName === 'local' && Object.prototype.hasOwnProperty.call(changes, STORAGE_KEYS.chatSettingsFallback))
        ) {
          const change =
            areaName === 'sync'
              ? changes[STORAGE_KEYS.chatSettings]
              : changes[STORAGE_KEYS.chatSettingsFallback]
          if (change && change.newValue !== undefined) {
            const next = normalizeChatSettings(change.newValue)
            if (!jsonEqual(snapshot.chatSettings, next)) {
              snapshot.chatSettings = next
              mirrorToLocalStorage(LOCAL_STORAGE_KEYS.chatSettings, next)
              changedKeys.push('chatSettings')
            }
          }
        }

        if (
          (areaName === 'sync' && Object.prototype.hasOwnProperty.call(changes, STORAGE_KEYS.pinnedStreamers)) ||
          (areaName === 'local' && Object.prototype.hasOwnProperty.call(changes, STORAGE_KEYS.pinnedStreamersFallback))
        ) {
          const change =
            areaName === 'sync'
              ? changes[STORAGE_KEYS.pinnedStreamers]
              : changes[STORAGE_KEYS.pinnedStreamersFallback]
          if (change && change.newValue !== undefined) {
            const next = normalizePinnedStreamers(change.newValue)
            if (!jsonEqual(snapshot.pinnedStreamers, next)) {
              snapshot.pinnedStreamers = next
              mirrorToLocalStorage(LOCAL_STORAGE_KEYS.pinnedStreamers, next)
              changedKeys.push('pinnedStreamers')
            }
          }
        }

        if (areaName === 'local' && Object.prototype.hasOwnProperty.call(changes, STORAGE_KEYS.favoriteEmotes)) {
          const change = changes[STORAGE_KEYS.favoriteEmotes]
          if (change && change.newValue !== undefined) {
            const next = normalizeFavoriteEmotes(change.newValue)
            if (!jsonEqual(snapshot.favoriteEmotes, next)) {
              snapshot.favoriteEmotes = next
              mirrorToLocalStorage(LOCAL_STORAGE_KEYS.favoriteEmotes, next)
              changedKeys.push('favoriteEmotes')
            }
          }
        }

        if (changedKeys.length > 0) {
          dispatchSyncState(changedKeys)
        }
      })()
    })
  } catch (_) {}
})()
