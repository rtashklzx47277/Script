;(() => {
  'use strict'

  const BRIDGE_CHANNEL = 'twitch-tweaks-bridge-v1'
  const BRIDGE_DIR_TO_MAIN = 'to-main'
  const BRIDGE_DIR_TO_BRIDGE = 'to-bridge'

  const LOCAL_STORAGE_KEYS = Object.freeze({
    chatSettings: 'twitch-live-chat-tweaks-settings-v1',
    favoriteEmotes: 'twitch-live-chat-tweaks-favorite-emotes-v1',
    pinnedStreamers: 'twitch-live-chat-tweaks-pinned-streamers-v1',
  })

  const STORAGE_KEYS = Object.freeze({
    extConfig: 'extConfig',
    extConfigFallback: 'extConfigFallback',
    chatSettings: 'chatSettings',
    pinnedStreamers: 'pinnedStreamers',
    favoriteEmotes: 'favoriteEmotes',
    chatSettingsFallback: 'chatSettingsFallback',
    pinnedStreamersFallback: 'pinnedStreamersFallback',
    migrationMeta: 'migrationMeta',
  })

  const SESSION_KEYS = Object.freeze({
    pendingScreenshots: 'pendingScreenshots',
    watchNotifications: 'watchNotifications',
  })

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
    useExtensionNotifications: true,
  })

  const DEFAULT_CHAT_SETTINGS = Object.freeze({
    moderators: true,
    broadcaster: true,
    vip: true,
    verified: true,
    replies: true,
    vodTimeMode: 'offset',
    watchSound: true,
    watchDesktopNotify: false,
    users: [],
    excludedUsers: [],
    watchUsers: [],
  })

  const WEEK_SHORT_FORMAT = new Intl.DateTimeFormat('en-US', { weekday: 'short' })
  const WEEK_FULL_FORMAT = new Intl.DateTimeFormat('en-US', { weekday: 'long' })
  const MONTH_FULL_FORMAT = new Intl.DateTimeFormat('en-US', { month: 'long' })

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

  const sanitizeFilename = (raw) => {
    if (typeof raw !== 'string') return ''
    const base = raw.split(/[/\\]/).pop() || ''
    const cleaned = base
      .replace(/[\x00-\x1f\x7f<>:"|?*]/g, '')
      .replace(/^[.\s]+|[.\s]+$/g, '')
      .slice(0, 160)
    if (!cleaned || cleaned === '.' || cleaned === '..') return ''
    if (!/\.png$/i.test(cleaned)) return ''
    return cleaned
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
      useExtensionNotifications: src.useExtensionNotifications !== false,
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
      'watchDesktopNotify' in stored ||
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
        watchDesktopNotify: stored.watchDesktopNotify === true,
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
      watchDesktopNotify: false,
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

  const twoDigit = (num) => String(num).padStart(2, '0')

  const formatVodClockPreview = (format, date = new Date(2022, 9, 31, 6, 37, 10)) => {
    const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date(2022, 9, 31, 6, 37, 10)
    const year = d.getFullYear()
    const month = twoDigit(d.getMonth() + 1)
    const day = twoDigit(d.getDate())
    const time = `${twoDigit(d.getHours())}:${twoDigit(d.getMinutes())}:${twoDigit(d.getSeconds())}`

    switch (Number(format)) {
      case 2:
        return `${month}/${day}/${year} ${time}`
      case 3:
        return `${day}/${month}/${year} ${time}`
      case 4:
        return `${WEEK_SHORT_FORMAT.format(d)} ${day}/${month}/${year} ${time}`
      case 5:
        return `${WEEK_FULL_FORMAT.format(d)} ${day}/${month}/${year} ${time}`
      case 6:
        return `${WEEK_FULL_FORMAT.format(d)} ${day} ${MONTH_FULL_FORMAT.format(d)} ${year} ${time}`
      case 1:
      default:
        return `${year}/${month}/${day} ${time}`
    }
  }

  const api = Object.freeze({
    BRIDGE_CHANNEL,
    BRIDGE_DIR_TO_MAIN,
    BRIDGE_DIR_TO_BRIDGE,
    LOCAL_STORAGE_KEYS,
    STORAGE_KEYS,
    SESSION_KEYS,
    MAX_PINNED_STREAMERS,
    MAX_FAVORITE_EMOTES,
    DEFAULT_EXT_CONFIG,
    DEFAULT_CHAT_SETTINGS,
    sanitizeSubfolder,
    sanitizeFilename,
    normalizeExtConfig,
    normalizeUsers,
    normalizeChatSettings,
    normalizePinnedStreamers,
    normalizeFavoriteEmotes,
    formatVodClockPreview,
  })

  globalThis.__TWITCH_TWEAKS_CONFIG__ = api
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api
  }
})()
