;(() => {
  'use strict'

  const isTopFrame = () => {
    try {
      return !window.top || window.top === window
    } catch (_) {
      return false
    }
  }
  const isLiveChatFrame = () =>
    location?.hostname === 'www.youtube.com' &&
    String(location?.pathname || '').startsWith('/live_chat')

  if (!isTopFrame() && !isLiveChatFrame()) return
  if (globalThis.__youtubeTweaksBridgeLoaded) return
  globalThis.__youtubeTweaksBridgeLoaded = true

  const configApi = globalThis.__YOUTUBE_TWEAKS_CONFIG__
  if (!configApi) return

  const {
    BRIDGE_CHANNEL,
    BRIDGE_DIR_TO_MAIN,
    BRIDGE_DIR_TO_BRIDGE,
    LOCAL_STORAGE_KEYS,
    STORAGE_KEYS,
    DEFAULT_EXT_CONFIG,
    normalizeExtConfig,
    normalizeMusicVolume,
    normalizeChatSettings,
    normalizeSupportFilter,
    normalizeTargetProfiles,
  } = configApi

  const isMainYouTubeHost = () => location?.hostname === 'www.youtube.com'
  const isMusicYouTubeHost = () => location?.hostname === 'music.youtube.com'

  const snapshot = {
    extConfig: normalizeExtConfig(DEFAULT_EXT_CONFIG),
    musicVolume: null,
    chatSettings: null,
    supportFilter: null,
    targetProfiles: null,
    hydrated: false,
  }
  const localOverride = new Set()
  const ackWriteSeq = {
    musicVolume: 0,
    chatSettings: 0,
    supportFilter: 0,
    targetProfiles: 0,
  }
  const saveSeq = {
    musicVolume: 0,
    chatSettings: 0,
    supportFilter: 0,
    targetProfiles: 0,
  }
  const writeQueues = {
    musicVolume: Promise.resolve(),
    chatSettings: Promise.resolve(),
    supportFilter: Promise.resolve(),
    targetProfiles: Promise.resolve(),
  }
  const inFlightSaves = {
    musicVolume: 0,
    chatSettings: 0,
    supportFilter: 0,
    targetProfiles: 0,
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
          __youtubeTweaksBridge: BRIDGE_CHANNEL,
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

  const hasNonEmptyObject = (parsed) =>
    Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length > 0)

  const getActiveChatUsers = () => [
    ...(snapshot.chatSettings?.users || []),
    ...(snapshot.chatSettings?.excludedUsers || []),
  ]

  const dispatchSyncState = (changedKeys) => {
    sendToMain({
      type: 'SYNC_STATE',
      changedKeys,
      ackWriteSeq: { ...ackWriteSeq },
      extConfig: snapshot.extConfig,
      syncedData: {
        musicVolume: snapshot.musicVolume,
        chatSettings: snapshot.chatSettings,
        supportFilter: snapshot.supportFilter,
        targetProfiles: snapshot.targetProfiles,
        hydrated: snapshot.hydrated,
      },
    })
  }

  const loadAndMigrateAll = async () => {
    const mainHost = isMainYouTubeHost()
    const musicHost = isMusicYouTubeHost()
    const syncKeys = [STORAGE_KEYS.extConfig]
    const localKeys = [STORAGE_KEYS.extConfigFallback, STORAGE_KEYS.migrationMeta]
    if (musicHost) {
      syncKeys.push(STORAGE_KEYS.musicVolume)
      localKeys.push(STORAGE_KEYS.musicVolumeFallback)
    }
    if (mainHost) {
      syncKeys.push(STORAGE_KEYS.chatSettings, STORAGE_KEYS.supportFilter)
      localKeys.push(
        STORAGE_KEYS.chatSettingsFallback,
        STORAGE_KEYS.supportFilterFallback,
        STORAGE_KEYS.targetProfiles
      )
    }
    let syncData = {}
    let localData = {}
    try {
      syncData = await chrome.storage.sync.get(syncKeys)
    } catch (_) {}
    try {
      localData = await chrome.storage.local.get(localKeys)
    } catch (_) {}

    const migratedKeys = []
    const extEntry = readSyncWithFallback(
      syncData,
      localData,
      STORAGE_KEYS.extConfig,
      STORAGE_KEYS.extConfigFallback
    )
    snapshot.extConfig = normalizeExtConfig(extEntry.value)
    mirrorToLocalStorage(LOCAL_STORAGE_KEYS.extConfig, snapshot.extConfig)

    if (musicHost && !localOverride.has('musicVolume')) {
      const musicEntry = readSyncWithFallback(
        syncData,
        localData,
        STORAGE_KEYS.musicVolume,
        STORAGE_KEYS.musicVolumeFallback
      )
      if (musicEntry.exists) {
        snapshot.musicVolume = normalizeMusicVolume(musicEntry.value)
        if (snapshot.musicVolume) {
          mirrorToLocalStorage(LOCAL_STORAGE_KEYS.musicVolume, snapshot.musicVolume)
        }
      } else {
        const legacyMusic = readLocalStorageJson(LOCAL_STORAGE_KEYS.musicVolume)
        const normalized = normalizeMusicVolume(legacyMusic)
        if (normalized) {
          snapshot.musicVolume = normalized
          await writeSyncWithFallback(
            STORAGE_KEYS.musicVolume,
            STORAGE_KEYS.musicVolumeFallback,
            normalized
          )
          migratedKeys.push('musicVolume')
        }
      }
    }

    if (mainHost && !localOverride.has('chatSettings')) {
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
        if (hasNonEmptyObject(legacyChat)) {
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
    }

    if (mainHost && !localOverride.has('supportFilter')) {
      const supportEntry = readSyncWithFallback(
        syncData,
        localData,
        STORAGE_KEYS.supportFilter,
        STORAGE_KEYS.supportFilterFallback
      )
      if (supportEntry.exists) {
        snapshot.supportFilter = normalizeSupportFilter(supportEntry.value)
        mirrorToLocalStorage(LOCAL_STORAGE_KEYS.supportFilter, snapshot.supportFilter)
      } else {
        const legacySupport = readLocalStorageJson(LOCAL_STORAGE_KEYS.supportFilter)
        if (hasNonEmptyObject(legacySupport)) {
          const normalized = normalizeSupportFilter(legacySupport)
          snapshot.supportFilter = normalized
          await writeSyncWithFallback(
            STORAGE_KEYS.supportFilter,
            STORAGE_KEYS.supportFilterFallback,
            normalized
          )
          migratedKeys.push('supportFilter')
        }
      }
    }

    if (mainHost && !localOverride.has('targetProfiles')) {
      if (
        localData &&
        Object.prototype.hasOwnProperty.call(localData, STORAGE_KEYS.targetProfiles) &&
        localData[STORAGE_KEYS.targetProfiles] !== undefined
      ) {
        snapshot.targetProfiles = normalizeTargetProfiles(
          localData[STORAGE_KEYS.targetProfiles],
          getActiveChatUsers()
        )
        mirrorToLocalStorage(LOCAL_STORAGE_KEYS.targetProfiles, snapshot.targetProfiles)
      } else {
        const legacyProfiles = readLocalStorageJson(LOCAL_STORAGE_KEYS.targetProfiles)
        if (hasNonEmptyObject(legacyProfiles)) {
          const normalized = normalizeTargetProfiles(legacyProfiles, getActiveChatUsers())
          if (Object.keys(normalized).length > 0) {
            snapshot.targetProfiles = normalized
            try {
              await chrome.storage.local.set({ [STORAGE_KEYS.targetProfiles]: normalized })
            } catch (_) {}
            migratedKeys.push('targetProfiles')
          }
        }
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
    dispatchSyncState(['extConfig', 'musicVolume', 'chatSettings', 'supportFilter', 'targetProfiles'])
  }

  const enqueueSave = (key, seq, writeSeq, task) => {
    inFlightSaves[key]++
    const run = writeQueues[key]
      .then(async () => {
        await initPromise
        if (seq !== saveSeq[key]) return
        await task()
        if (Number.isFinite(writeSeq) && writeSeq > ackWriteSeq[key]) {
          ackWriteSeq[key] = writeSeq
        }
        if (seq === saveSeq[key]) {
          dispatchSyncState([key])
        }
      })
      .catch(() => {})
      .finally(() => {
        inFlightSaves[key] = Math.max(0, inFlightSaves[key] - 1)
      })
    writeQueues[key] = run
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
    if (
      event.origin &&
      typeof location !== 'undefined' &&
      location.origin &&
      location.origin !== 'null' &&
      event.origin !== location.origin
    ) {
      return
    }
    const data = event.data
    if (
      !data ||
      data.__youtubeTweaksBridge !== BRIDGE_CHANNEL ||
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
        dispatchSyncState(['extConfig', 'musicVolume', 'chatSettings', 'supportFilter', 'targetProfiles'])
      })()
      return
    }

    if (type === 'SAVE_MUSIC_VOLUME') {
      const normalized = normalizeMusicVolume(payload.value)
      if (!normalized) return
      localOverride.add('musicVolume')
      const seq = ++saveSeq.musicVolume
      if (!jsonEqual(snapshot.musicVolume, normalized)) {
        snapshot.musicVolume = normalized
      }
      enqueueSave('musicVolume', seq, payload.writeSeq, async () => {
        if (isMusicYouTubeHost()) {
          mirrorToLocalStorage(LOCAL_STORAGE_KEYS.musicVolume, normalized)
        }
        await writeSyncWithFallback(
          STORAGE_KEYS.musicVolume,
          STORAGE_KEYS.musicVolumeFallback,
          normalized
        )
      })
      return
    }

    if (type === 'SAVE_CHAT_SETTINGS') {
      const normalized = normalizeChatSettings(payload.value)
      localOverride.add('chatSettings')
      const seq = ++saveSeq.chatSettings
      if (!jsonEqual(snapshot.chatSettings, normalized)) {
        snapshot.chatSettings = normalized
      }
      enqueueSave('chatSettings', seq, payload.writeSeq, async () => {
        if (isMainYouTubeHost()) {
          mirrorToLocalStorage(LOCAL_STORAGE_KEYS.chatSettings, normalized)
        }
        await writeSyncWithFallback(
          STORAGE_KEYS.chatSettings,
          STORAGE_KEYS.chatSettingsFallback,
          normalized
        )
      })
      return
    }

    if (type === 'SAVE_SUPPORT_FILTER') {
      const normalized = normalizeSupportFilter(payload.value)
      localOverride.add('supportFilter')
      const seq = ++saveSeq.supportFilter
      if (!jsonEqual(snapshot.supportFilter, normalized)) {
        snapshot.supportFilter = normalized
      }
      enqueueSave('supportFilter', seq, payload.writeSeq, async () => {
        if (isMainYouTubeHost()) {
          mirrorToLocalStorage(LOCAL_STORAGE_KEYS.supportFilter, normalized)
        }
        await writeSyncWithFallback(
          STORAGE_KEYS.supportFilter,
          STORAGE_KEYS.supportFilterFallback,
          normalized
        )
      })
      return
    }

    if (type === 'SAVE_TARGET_PROFILES') {
      localOverride.add('targetProfiles')
      const seq = ++saveSeq.targetProfiles
      const rawProfiles = payload.value
      enqueueSave('targetProfiles', seq, payload.writeSeq, async () => {
        const normalized = normalizeTargetProfiles(rawProfiles, getActiveChatUsers())
        if (!jsonEqual(snapshot.targetProfiles, normalized)) {
          snapshot.targetProfiles = normalized
        }
        if (isMainYouTubeHost()) {
          mirrorToLocalStorage(LOCAL_STORAGE_KEYS.targetProfiles, normalized)
        }
        try {
          await chrome.storage.local.set({ [STORAGE_KEYS.targetProfiles]: normalized })
        } catch (_) {}
      })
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
    }
  })

  try {
    chrome.storage?.onChanged?.addListener((changes, areaName) => {
      ;(async () => {
        await initPromise
        if (!changes || typeof changes !== 'object') return
        const changedKeys = []
        const mainHost = isMainYouTubeHost()
        const musicHost = isMusicYouTubeHost()

        if (
          musicHost &&
          inFlightSaves.musicVolume === 0 &&
          ((areaName === 'sync' && Object.prototype.hasOwnProperty.call(changes, STORAGE_KEYS.musicVolume)) ||
          (areaName === 'local' && Object.prototype.hasOwnProperty.call(changes, STORAGE_KEYS.musicVolumeFallback)))
        ) {
          const change =
            areaName === 'sync'
              ? changes[STORAGE_KEYS.musicVolume]
              : changes[STORAGE_KEYS.musicVolumeFallback]
          if (change && change.newValue !== undefined) {
            const next = normalizeMusicVolume(change.newValue)
            if (next && !jsonEqual(snapshot.musicVolume, next)) {
              snapshot.musicVolume = next
              if (musicHost) mirrorToLocalStorage(LOCAL_STORAGE_KEYS.musicVolume, next)
              changedKeys.push('musicVolume')
            }
          }
        }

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
              mirrorToLocalStorage(LOCAL_STORAGE_KEYS.extConfig, next)
              changedKeys.push('extConfig')
            }
          }
        }

        if (
          mainHost &&
          inFlightSaves.chatSettings === 0 &&
          ((areaName === 'sync' && Object.prototype.hasOwnProperty.call(changes, STORAGE_KEYS.chatSettings)) ||
          (areaName === 'local' && Object.prototype.hasOwnProperty.call(changes, STORAGE_KEYS.chatSettingsFallback)))
        ) {
          const change =
            areaName === 'sync'
              ? changes[STORAGE_KEYS.chatSettings]
              : changes[STORAGE_KEYS.chatSettingsFallback]
          if (change && change.newValue !== undefined) {
            const next = normalizeChatSettings(change.newValue)
            if (!jsonEqual(snapshot.chatSettings, next)) {
              snapshot.chatSettings = next
              if (mainHost) mirrorToLocalStorage(LOCAL_STORAGE_KEYS.chatSettings, next)
              changedKeys.push('chatSettings')
            }
          }
        }

        if (
          mainHost &&
          inFlightSaves.supportFilter === 0 &&
          ((areaName === 'sync' && Object.prototype.hasOwnProperty.call(changes, STORAGE_KEYS.supportFilter)) ||
          (areaName === 'local' && Object.prototype.hasOwnProperty.call(changes, STORAGE_KEYS.supportFilterFallback)))
        ) {
          const change =
            areaName === 'sync'
              ? changes[STORAGE_KEYS.supportFilter]
              : changes[STORAGE_KEYS.supportFilterFallback]
          if (change && change.newValue !== undefined) {
            const next = normalizeSupportFilter(change.newValue)
            if (!jsonEqual(snapshot.supportFilter, next)) {
              snapshot.supportFilter = next
              if (mainHost) mirrorToLocalStorage(LOCAL_STORAGE_KEYS.supportFilter, next)
              changedKeys.push('supportFilter')
            }
          }
        }

        if (
          mainHost &&
          inFlightSaves.targetProfiles === 0 &&
          areaName === 'local' &&
          Object.prototype.hasOwnProperty.call(changes, STORAGE_KEYS.targetProfiles)
        ) {
          const change = changes[STORAGE_KEYS.targetProfiles]
          if (change && change.newValue !== undefined) {
            const next = normalizeTargetProfiles(change.newValue, getActiveChatUsers())
            if (!jsonEqual(snapshot.targetProfiles, next)) {
              snapshot.targetProfiles = next
              if (mainHost) mirrorToLocalStorage(LOCAL_STORAGE_KEYS.targetProfiles, next)
              changedKeys.push('targetProfiles')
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
