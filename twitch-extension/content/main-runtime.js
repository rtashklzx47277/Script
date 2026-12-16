;(() => {
  'use strict'

  if (window.__twitchTweaksExt) return

  const BRIDGE_CHANNEL = 'twitch-tweaks-bridge-v1'
  const BRIDGE_DIR_TO_MAIN = 'to-main'
  const BRIDGE_DIR_TO_BRIDGE = 'to-bridge'
  const EXT_CONFIG_LOCAL_KEY = 'twitch-tweaks-ext-config-v1'
  const MAX_PINNED_STREAMERS = 200
  const MAX_FAVORITE_EMOTES = 200

  const DEFAULT_EXT_CONFIG = Object.freeze({
    playerEnabled: true,
    hideClipAndExtensions: true,
    wheelVolumeEnabled: true,
    maxVolumeGain: 3,
    screenshotEnabled: true,
    screenshotUseSubfolder: true,
    screenshotSubfolder: 'ScreenShot',
    liveCatchupEnabled: true,
    liveCatchupRate: 1.5,
    liveCatchupTargetBuffer: 1.0,
    vodClockEnabled: true,
    vodClockFormat: 1,
    chatEnabled: true,
  })

  const DEFAULT_CHAT_SETTINGS = Object.freeze({
    moderators: true,
    broadcaster: true,
    vip: true,
    verified: true,
    replies: true,
    vodTimeMode: 'offset',
    watchSound: true,
    users: [],
    excludedUsers: [],
    watchUsers: [],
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
    const rawFormat = Number(src.vodClockFormat)
    const vodClockFormat = Number.isInteger(rawFormat) && rawFormat >= 1 && rawFormat <= 6
      ? rawFormat
      : DEFAULT_EXT_CONFIG.vodClockFormat
    return {
      playerEnabled: src.playerEnabled !== false,
      hideClipAndExtensions: src.hideClipAndExtensions !== false,
      wheelVolumeEnabled: src.wheelVolumeEnabled !== false,
      maxVolumeGain: clampNumber(src.maxVolumeGain, 1, 5, DEFAULT_EXT_CONFIG.maxVolumeGain, 1),
      screenshotEnabled: src.screenshotEnabled !== false,
      screenshotUseSubfolder: src.screenshotUseSubfolder !== false,
      screenshotSubfolder: subfolder,
      liveCatchupEnabled: src.liveCatchupEnabled !== false,
      liveCatchupRate: clampNumber(src.liveCatchupRate, 1.1, 2.0, DEFAULT_EXT_CONFIG.liveCatchupRate, 2),
      liveCatchupTargetBuffer: clampNumber(
        src.liveCatchupTargetBuffer,
        0.3,
        3.0,
        DEFAULT_EXT_CONFIG.liveCatchupTargetBuffer,
        1
      ),
      vodClockEnabled: src.vodClockEnabled !== false,
      vodClockFormat,
      chatEnabled: src.chatEnabled !== false,
    }
  }

  const normalizeUsers = (value) => {
    const text = Array.isArray(value) ? value.join(' ') : String(value || '')
    return [
      ...new Set(
        text
          .toLowerCase()
          .split(/[\s,，;；]+/)
          .map((name) => name.replace(/^@/, ''))
          .filter((name) => /^[a-z0-9_]{1,25}$/.test(name))
      ),
    ]
  }

  const normalizeVodTimeMode = (value) => (value === 'broadcast' ? 'broadcast' : 'offset')

  const normalizeChatSettings = (raw) => {
    const stored = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    const flat =
      'moderators' in stored ||
      'broadcaster' in stored ||
      'vip' in stored ||
      'verified' in stored ||
      'replies' in stored ||
      'vodTimeMode' in stored ||
      'watchSound' in stored ||
      Array.isArray(stored.users) ||
      Array.isArray(stored.excludedUsers) ||
      Array.isArray(stored.watchUsers)

    if (flat) {
      return {
        moderators: stored.moderators !== false,
        broadcaster: stored.broadcaster !== false,
        vip: stored.vip !== false,
        verified: stored.verified !== false,
        replies: true,
        vodTimeMode: normalizeVodTimeMode(stored.vodTimeMode),
        watchSound: stored.watchSound !== false,
        users: normalizeUsers(stored.users),
        excludedUsers: normalizeUsers(stored.excludedUsers),
        watchUsers: normalizeUsers(stored.watchUsers),
      }
    }

    const entries = Object.values(stored).filter(
      (entry) => entry && typeof entry === 'object' && !Array.isArray(entry)
    )
    if (!entries.length) {
      return {
        ...DEFAULT_CHAT_SETTINGS,
        users: [],
        excludedUsers: [],
        watchUsers: [],
      }
    }

    const legacyGlobal =
      stored['@global'] && typeof stored['@global'] === 'object' ? stored['@global'] : null

    return {
      moderators: legacyGlobal?.moderators ?? !entries.some((entry) => entry.moderators === false),
      broadcaster: legacyGlobal?.broadcaster ?? !entries.some((entry) => entry.broadcaster === false),
      vip: legacyGlobal?.vip ?? !entries.some((entry) => entry.vip === false),
      verified: legacyGlobal?.verified ?? !entries.some((entry) => entry.verified === false),
      replies: true,
      vodTimeMode: normalizeVodTimeMode(
        legacyGlobal?.vodTimeMode ??
          entries.find((entry) => entry.vodTimeMode === 'broadcast')?.vodTimeMode
      ),
      watchSound: true,
      users: normalizeUsers(entries.flatMap((entry) => (Array.isArray(entry.users) ? entry.users : []))),
      excludedUsers: normalizeUsers(
        entries.flatMap((entry) => (Array.isArray(entry.excludedUsers) ? entry.excludedUsers : []))
      ),
      watchUsers: normalizeUsers(
        entries.flatMap((entry) => (Array.isArray(entry.watchUsers) ? entry.watchUsers : []))
      ),
    }
  }

  const normalizePinnedStreamers = (raw) => {
    if (!Array.isArray(raw)) return []
    return normalizeUsers(raw).slice(0, MAX_PINNED_STREAMERS)
  }

  const safeHttpUrl = (value) => {
    const trimmed = typeof value === 'string' ? value.trim() : ''
    if (!trimmed) return ''
    try {
      const base =
        typeof location !== 'undefined' && /^https?:/i.test(location.protocol || '')
          ? location.href
          : 'https://www.twitch.tv/'
      const url = new URL(trimmed, base)
      return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : ''
    } catch (_) {
      return ''
    }
  }

  const safeHttpSrcset = (value) => {
    if (typeof value !== 'string' || !value.trim()) return ''
    const candidates = []
    for (const part of value.split(',')) {
      const candidate = part.trim()
      if (!candidate) continue
      const [url, descriptor, extra] = candidate.split(/\s+/)
      const safe = safeHttpUrl(url)
      if (safe && !extra && (!descriptor || /^\d+(?:\.\d+)?[wx]$/.test(descriptor))) {
        candidates.push([safe, descriptor].filter(Boolean).join(' '))
      }
    }
    return candidates.join(', ')
  }

  const sanitizeFavoriteEmote = (raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const code = typeof raw.code === 'string' ? raw.code.trim() : ''
    if (!code || code.length > 100 || /[\r\n]/.test(code)) return null
    const src = safeHttpUrl(raw.src)
    if (!src) return null
    const id = typeof raw.id === 'string' ? raw.id.trim().slice(0, 120) : ''
    const srcset = safeHttpSrcset(raw.srcset || '')
    return { code, id, src, srcset }
  }

  const normalizeFavoriteEmotes = (raw) => {
    if (!Array.isArray(raw)) return []
    const seen = new Set()
    const clean = []
    for (const item of raw) {
      const sanitized = sanitizeFavoriteEmote(item)
      if (!sanitized || seen.has(sanitized.code)) continue
      seen.add(sanitized.code)
      clean.push(sanitized)
      if (clean.length >= MAX_FAVORITE_EMOTES) break
    }
    return clean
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

  let extConfig = Object.freeze(readInitialExtConfig())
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
    if (event.origin && typeof location !== 'undefined' && location.origin && location.origin !== 'null' && event.origin !== location.origin) {
      return
    }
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
      const nextConfig = Object.freeze(normalizeExtConfig(payload.extConfig))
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
    getConfig: () => extConfig,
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

  Object.freeze(api)
  try {
    Object.defineProperty(window, '__twitchTweaksExt', {
      value: api,
      enumerable: false,
      writable: false,
      configurable: false,
    })
    Object.defineProperty(window, '__TWITCH_TWEAKS_EXT_ACTIVE__', {
      value: true,
      enumerable: false,
      writable: false,
      configurable: false,
    })
  } catch (_) {
    window.__twitchTweaksExt = api
    window.__TWITCH_TWEAKS_EXT_ACTIVE__ = true
  }

  sendToBridge({ type: 'MAIN_READY' })
})()
