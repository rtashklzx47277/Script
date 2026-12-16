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
  if (window.__youtubeTweaksExt) return

  const BRIDGE_CHANNEL = 'youtube-tweaks-bridge-v1'
  const BRIDGE_DIR_TO_MAIN = 'to-main'
  const BRIDGE_DIR_TO_BRIDGE = 'to-bridge'
  const EXT_CONFIG_LOCAL_KEY = 'youtube-tweaks-ext-config-v1'
  const MUSIC_VOLUME_LOCAL_KEY = 'youtube-tweaks-music-volume-v1'
  const MAX_TARGET_PROFILES = 200
  const MAX_TARGET_USERS = 500
  const SC_COLOR_KEYS = Object.freeze(['blue', 'cyan', 'green', 'yellow', 'orange', 'magenta', 'red'])

  const DEFAULT_EXT_CONFIG = Object.freeze({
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
    autoDisableSubtitlesEnabled: true,
    defaultMaxQualityEnabled: true,
    channelAutoPauseEnabled: true,
    liveLayoutEnabled: true,
    liveClockEnabled: true,
    liveClockFormat: 1,
    chatEnabled: true,
  })

  const DEFAULT_CHAT_SETTINGS = Object.freeze({
    moderators: true,
    broadcaster: true,
    verified: true,
    users: [],
    excludedUsers: [],
  })

  const clampNumber = (value, min, max, fallback, decimals = null) => {
    const num = Number(value)
    if (!Number.isFinite(num)) return fallback
    const clamped = Math.min(max, Math.max(min, num))
    if (typeof decimals === 'number') {
      const factor = 10 ** decimals
      return Math.round(clamped * factor) / factor
    }
    return clamped
  }

  const sanitizeSubfolder = (raw, fallback = '') => {
    if (raw === undefined || raw === null) return fallback
    const text = String(raw).replace(/\\/g, '/')
    const segments = []
    for (const part of text.split('/')) {
      const cleaned = part
        .replace(/[\x00-\x1f\x7f<>:"|?*]/g, '')
        .replace(/^[.\s]+|[.\s]+$/g, '')
      if (!cleaned || cleaned === '.' || cleaned === '..') continue
      segments.push(cleaned)
    }
    if (!segments.length) return ''
    let joined = segments.join('/')
    if (joined.length > 64) {
      joined = joined.slice(0, 64).replace(/\/+$/g, '').replace(/[.\s]+$/g, '')
    }
    return joined
  }

  const normalizeExtConfig = (raw) => {
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    const subfolder = src.screenshotSubfolder === undefined || src.screenshotSubfolder === null
      ? DEFAULT_EXT_CONFIG.screenshotSubfolder
      : sanitizeSubfolder(src.screenshotSubfolder, '')
    const rawFormat = Number(src.liveClockFormat)
    const liveClockFormat = Number.isInteger(rawFormat) && rawFormat >= 1 && rawFormat <= 6
      ? rawFormat
      : DEFAULT_EXT_CONFIG.liveClockFormat
    return {
      playerEnabled: src.playerEnabled !== false,
      dvrUnlockEnabled: src.dvrUnlockEnabled !== false,
      hidePlayerClutter: src.hidePlayerClutter !== false,
      shortsTweaksEnabled: src.shortsTweaksEnabled !== false,
      wheelVolumeEnabled: src.wheelVolumeEnabled !== false,
      maxVolumeGain: clampNumber(src.maxVolumeGain, 1, 5, DEFAULT_EXT_CONFIG.maxVolumeGain, 1),
      rememberMusicVolume: src.rememberMusicVolume !== false,
      speedButtonEnabled: src.speedButtonEnabled !== false,
      screenshotEnabled: src.screenshotEnabled !== false,
      screenshotUseSubfolder: src.screenshotUseSubfolder !== false,
      screenshotSubfolder: subfolder,
      liveCatchupEnabled: src.liveCatchupEnabled !== false,
      liveCatchupRate: clampNumber(src.liveCatchupRate, 1.1, 2.0, DEFAULT_EXT_CONFIG.liveCatchupRate, 2),
      liveCatchupTargetBuffer: clampNumber(
        src.liveCatchupTargetBuffer,
        0.2,
        3.0,
        DEFAULT_EXT_CONFIG.liveCatchupTargetBuffer,
        1
      ),
      autoDisableSubtitlesEnabled: src.autoDisableSubtitlesEnabled !== false,
      defaultMaxQualityEnabled: src.defaultMaxQualityEnabled !== false,
      channelAutoPauseEnabled: src.channelAutoPauseEnabled !== false,
      liveLayoutEnabled: src.liveLayoutEnabled !== false,
      liveClockEnabled: src.liveClockEnabled !== false,
      liveClockFormat,
      chatEnabled: src.chatEnabled !== false,
    }
  }

  const normalizeMusicVolume = (raw) => {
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

  const normalizeAccount = (input) => {
    const raw = String(input || '').trim().normalize('NFC')
    if (!raw) return ''
    if (/^UC[\w-]{22}$/.test(raw)) return raw
    if (/^https?:\/\//i.test(raw)) {
      try {
        const url = new URL(raw)
        if (!/^(www\.)?youtube\.com$/i.test(url.hostname)) return ''
        const id = url.pathname.match(/^\/channel\/(UC[\w-]{22})(?:\/|$)/)?.[1]
        if (id) return id
        const handleMatch = url.pathname.match(/^\/(@[^/]+)(?:\/|$)/)?.[1]
        return handleMatch ? normalizeAccount(decodeURIComponent(handleMatch)) : ''
      } catch (_) {
        return ''
      }
    }
    const handle = raw.replace(/^@/, '').toLowerCase()
    return /^[^\s@/\\,，;；?#&]{1,100}$/u.test(handle) ? `@${handle}` : ''
  }

  const normalizeUsers = (value) => {
    const items = Array.isArray(value)
      ? value
      : String(value || '').split(/[\s,，;；]+/)
    return [...new Set(items.map(normalizeAccount).filter(Boolean))].slice(0, MAX_TARGET_USERS)
  }

  const normalizeChatSettings = (raw) => {
    const stored = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    const flat =
      typeof stored.moderators === 'boolean' ||
      typeof stored.broadcaster === 'boolean' ||
      typeof stored.verified === 'boolean' ||
      Array.isArray(stored.users) ||
      Array.isArray(stored.excludedUsers)

    if (flat) {
      return {
        moderators: stored.moderators !== false,
        broadcaster: stored.broadcaster !== false,
        verified: stored.verified !== false,
        users: normalizeUsers(Array.isArray(stored.users) ? stored.users : ''),
        excludedUsers: normalizeUsers(Array.isArray(stored.excludedUsers) ? stored.excludedUsers : ''),
      }
    }

    const entries = Object.entries(stored).filter(
      ([, entry]) => entry && typeof entry === 'object' && !Array.isArray(entry)
    )
    if (!entries.length) {
      return {
        ...DEFAULT_CHAT_SETTINGS,
        users: [],
        excludedUsers: [],
      }
    }

    let moderators
    let broadcaster
    let verified
    const users = []
    const excludedUsers = []
    for (const [key, entry] of entries) {
      if (key !== '@global') {
        if (typeof moderators !== 'boolean' && typeof entry.moderators === 'boolean') moderators = entry.moderators
        if (typeof broadcaster !== 'boolean' && typeof entry.broadcaster === 'boolean') broadcaster = entry.broadcaster
        if (typeof verified !== 'boolean' && typeof entry.verified === 'boolean') verified = entry.verified
      }
      if (Array.isArray(entry.users)) users.push(...entry.users)
      if (Array.isArray(entry.globalUsers)) users.push(...entry.globalUsers)
      if (Array.isArray(entry.excludedUsers)) excludedUsers.push(...entry.excludedUsers)
      if (Array.isArray(entry.globalExcludedUsers)) excludedUsers.push(...entry.globalExcludedUsers)
    }
    const legacyGlobal =
      stored['@global'] && typeof stored['@global'] === 'object' ? stored['@global'] : null
    if (typeof moderators !== 'boolean' && typeof legacyGlobal?.moderators === 'boolean') {
      moderators = legacyGlobal.moderators
    }
    if (typeof broadcaster !== 'boolean' && typeof legacyGlobal?.broadcaster === 'boolean') {
      broadcaster = legacyGlobal.broadcaster
    }
    if (typeof verified !== 'boolean' && typeof legacyGlobal?.verified === 'boolean') {
      verified = legacyGlobal.verified
    }

    return {
      moderators: moderators !== false,
      broadcaster: broadcaster !== false,
      verified: verified !== false,
      users: normalizeUsers(users),
      excludedUsers: normalizeUsers(excludedUsers),
    }
  }

  const normalizeSupportFilter = (raw) => {
    const colors = Object.fromEntries(SC_COLOR_KEYS.map((key) => [key, true]))
    const filter = {
      membership: true,
      milestone: true,
      membershipGift: true,
      gift: true,
      colors,
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return filter
    filter.membership = raw.membership !== false
    filter.milestone = raw.milestone !== false
    filter.membershipGift = raw.membershipGift !== false
    filter.gift = raw.gift !== false
    if (raw.colors && typeof raw.colors === 'object' && !Array.isArray(raw.colors)) {
      for (const key of SC_COLOR_KEYS) {
        colors[key] = raw.colors[key] !== false
      }
    }
    return filter
  }

  const displayHandle = (value) =>
    typeof value === 'string' && value.trim().startsWith('@') && normalizeAccount(value)
      ? value.trim()
      : ''

  const normalizeTargetProfiles = (raw, activeUsers = []) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const activeSet = new Set(normalizeUsers(activeUsers))
    const entries = []
    const seen = new Set()

    for (const [rawKey, entry] of Object.entries(raw)) {
      const key = normalizeAccount(rawKey)
      if (!key || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const channelId =
        typeof entry.channelId === 'string' && /^UC[\w-]{22}$/.test(entry.channelId)
          ? entry.channelId
          : ''
      const handle = displayHandle(entry.handle) || ''
      const name = typeof entry.name === 'string' ? entry.name.trim().slice(0, 200) : ''
      if (!channelId && !handle && !name) continue
      if (seen.has(key)) continue
      seen.add(key)
      entries.push([key, { channelId, handle, name }])
    }

    if (entries.length > MAX_TARGET_PROFILES) {
      let overflow = entries.length - MAX_TARGET_PROFILES
      const filtered = []
      for (const item of entries) {
        if (overflow > 0 && !activeSet.has(item[0])) {
          overflow--
          continue
        }
        filtered.push(item)
      }
      while (filtered.length > MAX_TARGET_PROFILES) {
        filtered.shift()
      }
      return Object.fromEntries(filtered)
    }

    return Object.fromEntries(entries)
  }

  const readInitialExtConfig = () => {
    try {
      const raw = window.localStorage?.getItem(EXT_CONFIG_LOCAL_KEY)
      if (raw) {
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return normalizeExtConfig(parsed)
        }
      }
    } catch (_) {}
    return normalizeExtConfig(DEFAULT_EXT_CONFIG)
  }

  const readInitialMusicVolume = () => {
    if (location?.hostname !== 'music.youtube.com') return null
    try {
      const raw = window.localStorage?.getItem(MUSIC_VOLUME_LOCAL_KEY)
      if (!raw) return null
      return normalizeMusicVolume(JSON.parse(raw))
    } catch (_) {
      return null
    }
  }

  let extConfig = Object.freeze(readInitialExtConfig())
  let syncedData = {
    musicVolume: readInitialMusicVolume(),
    chatSettings: null,
    supportFilter: null,
    targetProfiles: null,
    hydrated: false,
  }

  const configListeners = new Set()
  const storageListeners = new Set()
  const pendingRequests = new Map()
  const localWriteSeq = {
    musicVolume: 0,
    chatSettings: 0,
    supportFilter: 0,
    targetProfiles: 0,
  }
  let nextRequestId = 0

  const jsonEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b)

  const getTargetOrigin = () =>
    typeof location !== 'undefined' && location.origin && location.origin !== 'null'
      ? location.origin
      : '*'

  const sendToBridge = (payload) => {
    try {
      window.postMessage(
        {
          __youtubeTweaksBridge: BRIDGE_CHANNEL,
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
      const nextConfig = Object.freeze(normalizeExtConfig(payload.extConfig))
      const configChanged = !jsonEqual(extConfig, nextConfig)
      extConfig = nextConfig

      const incoming = payload.syncedData || {}
      const ack = payload.ackWriteSeq || {}
      const acceptMusicVolume = (Number(ack.musicVolume) || 0) >= localWriteSeq.musicVolume
      const acceptChatSettings = (Number(ack.chatSettings) || 0) >= localWriteSeq.chatSettings
      const acceptSupportFilter = (Number(ack.supportFilter) || 0) >= localWriteSeq.supportFilter
      const acceptTargetProfiles = (Number(ack.targetProfiles) || 0) >= localWriteSeq.targetProfiles

      const nextMusicVolume =
        acceptMusicVolume && incoming.musicVolume !== undefined && incoming.musicVolume !== null
          ? normalizeMusicVolume(incoming.musicVolume) || syncedData.musicVolume
          : syncedData.musicVolume
      const nextChat =
        acceptChatSettings && incoming.chatSettings && typeof incoming.chatSettings === 'object'
          ? normalizeChatSettings(incoming.chatSettings)
          : syncedData.chatSettings
      const nextSupport =
        acceptSupportFilter && incoming.supportFilter && typeof incoming.supportFilter === 'object'
          ? normalizeSupportFilter(incoming.supportFilter)
          : syncedData.supportFilter
      const activeUsers = [
        ...(nextChat?.users || []),
        ...(nextChat?.excludedUsers || []),
      ]
      const nextProfiles =
        acceptTargetProfiles && incoming.targetProfiles && typeof incoming.targetProfiles === 'object' && !Array.isArray(incoming.targetProfiles)
          ? normalizeTargetProfiles(incoming.targetProfiles, activeUsers)
          : syncedData.targetProfiles

      const storageChangedKeys = []
      if (!jsonEqual(syncedData.musicVolume, nextMusicVolume)) storageChangedKeys.push('musicVolume')
      if (!jsonEqual(syncedData.chatSettings, nextChat)) storageChangedKeys.push('chatSettings')
      if (!jsonEqual(syncedData.supportFilter, nextSupport)) storageChangedKeys.push('supportFilter')
      if (!jsonEqual(syncedData.targetProfiles, nextProfiles)) storageChangedKeys.push('targetProfiles')

      syncedData = {
        musicVolume: nextMusicVolume,
        chatSettings: nextChat,
        supportFilter: nextSupport,
        targetProfiles: nextProfiles,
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

  const cloneTargetProfiles = (profiles) => {
    if (!profiles || typeof profiles !== 'object') return null
    const out = {}
    for (const [k, v] of Object.entries(profiles)) {
      out[k] = { ...v }
    }
    return out
  }

  const api = {
    getConfig: () => extConfig,
    getMusicVolume: () => (syncedData.musicVolume ? { ...syncedData.musicVolume } : null),
    getSyncedData: () => ({
      musicVolume: syncedData.musicVolume ? { ...syncedData.musicVolume } : null,
      chatSettings: syncedData.chatSettings
        ? {
            ...syncedData.chatSettings,
            users: [...syncedData.chatSettings.users],
            excludedUsers: [...syncedData.chatSettings.excludedUsers],
          }
        : null,
      supportFilter: syncedData.supportFilter
        ? {
            ...syncedData.supportFilter,
            colors: { ...syncedData.supportFilter.colors },
          }
        : null,
      targetProfiles: cloneTargetProfiles(syncedData.targetProfiles),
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
    saveMusicVolume: (next) => {
      const normalized = normalizeMusicVolume(next)
      if (!normalized) return
      const writeSeq = ++localWriteSeq.musicVolume
      syncedData = { ...syncedData, musicVolume: normalized }
      sendToBridge({ type: 'SAVE_MUSIC_VOLUME', value: normalized, writeSeq })
    },
    saveChatSettings: (next) => {
      const normalized = normalizeChatSettings(next)
      const writeSeq = ++localWriteSeq.chatSettings
      syncedData = { ...syncedData, chatSettings: normalized }
      sendToBridge({ type: 'SAVE_CHAT_SETTINGS', value: normalized, writeSeq })
    },
    saveSupportFilter: (next) => {
      const normalized = normalizeSupportFilter(next)
      const writeSeq = ++localWriteSeq.supportFilter
      syncedData = { ...syncedData, supportFilter: normalized }
      sendToBridge({ type: 'SAVE_SUPPORT_FILTER', value: normalized, writeSeq })
    },
    saveTargetProfiles: (next) => {
      const activeUsers = [
        ...(syncedData.chatSettings?.users || []),
        ...(syncedData.chatSettings?.excludedUsers || []),
      ]
      const normalized = normalizeTargetProfiles(next, activeUsers)
      const writeSeq = ++localWriteSeq.targetProfiles
      syncedData = { ...syncedData, targetProfiles: normalized }
      sendToBridge({ type: 'SAVE_TARGET_PROFILES', value: normalized, writeSeq })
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
  }

  Object.freeze(api)
  try {
    Object.defineProperty(window, '__youtubeTweaksExt', {
      value: api,
      enumerable: false,
      writable: false,
      configurable: false,
    })
    Object.defineProperty(window, '__YOUTUBE_TWEAKS_EXT_ACTIVE__', {
      value: true,
      enumerable: false,
      writable: false,
      configurable: false,
    })
  } catch (_) {
    window.__youtubeTweaksExt = api
    window.__YOUTUBE_TWEAKS_EXT_ACTIVE__ = true
  }

  sendToBridge({ type: 'MAIN_READY' })
})()
