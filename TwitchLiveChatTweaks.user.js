// ==UserScript==
// @name        Twitch Live Chat Tweaks
// @namespace   https://tampermonkey.net/
// @version     0.14.3
// @updateURL   https://raw.githubusercontent.com/rtashklzx47277/Script/main/TwitchLiveChatTweaks.user.js
// @downloadURL https://raw.githubusercontent.com/rtashklzx47277/Script/main/TwitchLiveChatTweaks.user.js
// @description 依頻道主、管理員、VIP、回覆篩選目標與全域帳號包含／排除名單篩選 Twitch 直播與 VOD 聊天，保留回覆目標引言與 7 天紀錄（不設則數上限），支援跨日分隔、搜尋、自動跟隨與 VOD 時間切換（影片秒數／直播時刻），提供社群名單 MOD／VIP 輪詢、即時發言偵測與 Twitch IRC 進出在線監控（聊天室頂部在線列／上線 Toast、漏斗變綠與人數角標脈動、分頁標題提示、三音階提示音與靜音／試聽及桌面通知），修正 VOD 聊天室多位元組字元後的貼圖位移問題，並在原生直播與 VOD 聊天室以不同色高亮篩選目標發言與 @提及／回覆篩選目標的留言；分割螢幕時隱藏聊天室上方橫幅與輸入區底部列。
// @author      Derek
// @match       *://www.twitch.tv/*
// @run-at      document-start
// @grant       none
// @noframes
// ==/UserScript==

(() => {
  'use strict'

  const MESSAGE_SELECTOR = '[data-a-target="chat-line-message"], .chat-line__message, .vod-message, [data-test-selector="message-layout"]'
  const USER_SELECTOR = '[data-a-target="chat-message-username"], .chat-author__display-name, [data-test-selector="message-author"], [data-test-selector="message-username"]'
  const BODY_SELECTOR = '[data-a-target="chat-line-message-body"], [data-test-selector="message-text"]'
  const STORAGE_KEY = 'twitch-live-chat-tweaks-settings-v1'
  const MAX_CHANNELS = 5
  const MAX_DISPLAY_NAMES = 500
  const RENDER_BATCH_SIZE = 200
  const LOAD_MORE_THRESHOLD = 160
  const RETENTION_MS = 7 * 24 * 60 * 60 * 1000
  const GQL_URL = 'https://gql.twitch.tv/gql'
  const GQL_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko'
  const GQL_TIMEOUT_MS = 8000
  const GQL_RETRY_COOLDOWN_MS = 30000
  const COMMUNITY_POLL_INTERVAL_MS = 60000
  const COMMUNITY_RETRY_COOLDOWN_MS = 5000
  const COMMUNITY_CHAT_SEEN_TTL_MS = 5 * 60 * 1000
  const WATCH_TOAST_DURATION_MS = 7000
  const WATCH_PULSE_DURATION_MS = 3200
  const WATCH_TITLE_PREFIX_RE = /^🟢\(\d+\)\s+/
  const COMMUNITY_WATCH_QUERY = 'query($login: String!) { channel(name: $login) { chatters { moderators { login } vips { login } } } }'
  const IRC_WS_URL = 'wss://irc-ws.chat.twitch.tv'
  const IRC_MEMBERSHIP_LINE = /^:([a-z0-9_]{1,25})![a-z0-9_]+@[a-z0-9_]+\.tmi\.twitch\.tv (JOIN|PART) #([a-z0-9_]{1,25})$/i
  const IRC_WELCOME_LINE = /^:tmi\.twitch\.tv 001 ([a-z0-9_]{1,25})\b/i
  const MAX_VOD_START_CACHE = 50
  const SAVE_DEBOUNCE_MS = 500
  const ARCHIVE_PRUNE_INTERVAL_MS = 10 * 60 * 1000
  const ARCHIVE_EVICT_IDLE_MS = 30000
  const LIVE_IDLE_CAP = 50
  const ARCHIVE_DB = 'twitch-live-chat-tweaks-history-v1'
  const pageKey = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`
  const nowMs = () => typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()
  const yieldToMain = () => (typeof scheduler !== 'undefined' && typeof scheduler?.yield === 'function'
    ? scheduler.yield()
    : new Promise(resolve => setTimeout(resolve, 0)))
  let archiveDatabase = null
  let lastArchivePruneAt = 0
  let messageOrder = 0
  let anonymousMessage = 0
  let cachedFiberKey = ''
  let cachedChannelPath = null
  let cachedChannelValue = ''
  const MODERATOR_BADGE = '3267646d-33f0-4b17-b3df-f923a41db1d0'
  const VIP_BADGE = 'b817aba4-fad8-49e2-b88a-7cc744dfa6ec'
  const BROADCASTER_BADGE = '5527c58c-fb7d-422d-b71b-f309dcb85cc1'
  const RESERVED_PATHS = new Set(['directory', 'downloads', 'settings', 'subscriptions', 'wallet', 'inventory', 'videos', 'popout', 'moderator', 'search', 'p', 'jobs', 'turbo', 'prime'])
  const histories = new Map()
  const vodStartCache = new Map()
  const vodStartRequests = new Map()
  const communityWatchStates = new Map()
  const ircMembershipSockets = new WeakSet()
  const ircFilteredEvents = new WeakMap()
  const activeIrcSockets = new Set()
  let ircCurrentUser = ''
  const gqlSessionHeaders = {
    clientId: GQL_CLIENT_ID,
    integrity: '',
    integrityExpiresAt: 0,
    authorization: '',
    deviceId: '',
    sessionId: '',
    clientVersion: '',
  }
  let internalGqlFetchDepth = 0
  let notifyCommunityIntegrityReady = () => {}
  let onIrcMembershipEvent = () => {}
  let hasActiveWatchUsers = () => false
  const viewDates = new WeakMap()
  const rowAnchorKeys = new WeakMap()
  const normalizeVodTimeMode = value => value === 'broadcast' ? 'broadcast' : 'offset'
  const defaultSettings = () => ({ moderators: true, broadcaster: true, vip: true, replies: true, vodTimeMode: 'offset', watchSound: true, watchDesktopNotify: false, users: [], excludedUsers: [], watchUsers: [] })
  let globalSettings = defaultSettings()
  let mounted = null
  let refreshTimer = 0

  const countCodePoints = text => {
    if (typeof text !== 'string' || !text) return 0
    let count = 0
    for (const _ of text) count++
    return count
  }

  // Twitch VOD GQL returns UTF-8 byte offsets in emote.from while its client
  // tokenizes messages by Unicode code point, causing CJK/emoji text to drop emotes.
  const fixVodEmoteOffsets = payload => {
    const entries = Array.isArray(payload) ? payload : (payload && typeof payload === 'object' ? [payload] : [])
    let changed = false
    for (const entry of entries) {
      const edges = entry?.data?.video?.comments?.edges
      if (!Array.isArray(edges)) continue
      for (const edge of edges) {
        const fragments = edge?.node?.message?.fragments
        if (!Array.isArray(fragments)) continue
        let cpOffset = 0
        for (const fragment of fragments) {
          const text = typeof fragment?.text === 'string' ? fragment.text : ''
          const cpLen = countCodePoints(text)
          const emote = fragment?.emote
          if (emote && typeof emote === 'object' && emote.emoteID) {
            const leadWs = countCodePoints(text.match(/^\s*/)[0])
            const trimmedLen = countCodePoints(text.trim())
            const expectedFrom = cpOffset + leadWs
            const expectedTo = expectedFrom + Math.max(0, trimmedLen - 1)
            if (emote.from !== expectedFrom) {
              emote.from = expectedFrom
              changed = true
            }
            if (typeof emote.id === 'string' && emote.id.startsWith(`${emote.emoteID};`)) {
              const expectedId = `${emote.emoteID};${expectedFrom};${expectedTo}`
              if (emote.id !== expectedId) {
                emote.id = expectedId
                changed = true
              }
            }
          }
          cpOffset += cpLen
        }
      }
    }
    return changed
  }

  const readHeaderValue = (headers, targetName) => {
    if (!headers || !targetName) return ''
    const lower = targetName.toLowerCase()
    if (typeof headers.get === 'function') return String(headers.get(targetName) || headers.get(lower) || '').trim()
    if (Array.isArray(headers)) {
      for (const entry of headers) {
        if (Array.isArray(entry) && String(entry[0] || '').toLowerCase() === lower) return String(entry[1] || '').trim()
      }
      return ''
    }
    if (typeof headers === 'object') {
      for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === lower && value != null) return String(value).trim()
      }
    }
    return ''
  }

  const readCookieValue = name => {
    try {
      const raw = typeof document !== 'undefined' && typeof document.cookie === 'string' ? document.cookie : ''
      if (!raw) return ''
      for (const part of raw.split(';')) {
        const eq = part.indexOf('=')
        if (eq === -1) continue
        if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim())
      }
    } catch (_) {}
    return ''
  }

  const captureGqlRequestHeaders = (input, init) => {
    let integrityUpdated = false
    for (const source of [input?.headers, init?.headers]) {
      if (!source) continue
      const clientId = readHeaderValue(source, 'Client-ID')
      const integrity = readHeaderValue(source, 'Client-Integrity')
      const authorization = readHeaderValue(source, 'Authorization')
      const deviceId = readHeaderValue(source, 'X-Device-Id')
      const sessionId = readHeaderValue(source, 'Client-Session-Id')
      const clientVersion = readHeaderValue(source, 'Client-Version')
      if (clientId) gqlSessionHeaders.clientId = clientId
      if (integrity && integrity !== gqlSessionHeaders.integrity) {
        gqlSessionHeaders.integrity = integrity
        gqlSessionHeaders.integrityExpiresAt = 0
        integrityUpdated = true
      }
      if (authorization) gqlSessionHeaders.authorization = authorization
      if (deviceId) gqlSessionHeaders.deviceId = deviceId
      if (sessionId) gqlSessionHeaders.sessionId = sessionId
      if (clientVersion) gqlSessionHeaders.clientVersion = clientVersion
    }
    if (integrityUpdated) notifyCommunityIntegrityReady()
  }

  const buildCommunityGqlHeaders = () => {
    const headers = {
      'Client-ID': gqlSessionHeaders.clientId || GQL_CLIENT_ID,
      'Content-Type': 'application/json',
    }
    if (gqlSessionHeaders.integrity && (!gqlSessionHeaders.integrityExpiresAt || Date.now() < gqlSessionHeaders.integrityExpiresAt)) {
      headers['Client-Integrity'] = gqlSessionHeaders.integrity
    }
    const authorization = gqlSessionHeaders.authorization || (() => {
      const token = readCookieValue('auth-token')
      return token ? `OAuth ${token}` : ''
    })()
    if (authorization) headers.Authorization = authorization
    const deviceId = gqlSessionHeaders.deviceId || readCookieValue('unique_id')
    if (deviceId) headers['X-Device-Id'] = deviceId
    if (gqlSessionHeaders.sessionId) headers['Client-Session-Id'] = gqlSessionHeaders.sessionId
    if (gqlSessionHeaders.clientVersion) headers['Client-Version'] = gqlSessionHeaders.clientVersion
    return headers
  }

  const installVodEmoteFetchFix = () => {
    const fetchHost = typeof window !== 'undefined' && typeof window.fetch === 'function'
      ? window
      : (typeof globalThis !== 'undefined' && typeof globalThis.fetch === 'function' ? globalThis : null)
    if (!fetchHost || fetchHost.fetch.__ttcVodEmoteFix) return
    const origFetch = fetchHost.fetch
    const ttcVodEmoteFetch = function (...args) {
      const input = args[0]
      const reqUrl = typeof input === 'string' ? input : (input?.href || input?.url || '')
      const isIntegrity = /^https:\/\/gql\.twitch\.tv\/integrity(?:$|[?#])/i.test(reqUrl)
      const isGql = !isIntegrity && /^https:\/\/gql\.twitch\.tv\/gql(?:$|[?#])/i.test(reqUrl)
      if (!isIntegrity && !isGql) {
        return origFetch.apply(this, args)
      }
      if (internalGqlFetchDepth === 0) captureGqlRequestHeaders(input, args[1])
      if (isIntegrity) {
        return Promise.resolve(origFetch.apply(this, args)).then(async response => {
          if (!response || !response.ok || typeof response.clone !== 'function') return response
          try {
            const payload = JSON.parse(await response.clone().text())
            if (typeof payload?.token === 'string' && payload.token) {
              const changed = payload.token !== gqlSessionHeaders.integrity
              gqlSessionHeaders.integrity = payload.token
              gqlSessionHeaders.integrityExpiresAt = Number.isFinite(Number(payload.expiration)) ? Number(payload.expiration) : 0
              if (changed) notifyCommunityIntegrityReady()
            }
          } catch (_) {}
          return response
        })
      }
      const reqBody = args[1] && typeof args[1].body === 'string' ? args[1].body : null
      if (reqBody !== null && !reqBody.includes('VideoCommentsByOffsetOrCursor')) {
        return origFetch.apply(this, args)
      }
      const pathname = typeof location !== 'undefined' && typeof location.pathname === 'string' ? location.pathname : ''
      if (!/^\/(?:videos\/\d+|[^/]+\/video\/\d+)(?:\/|$)/i.test(pathname)) {
        return origFetch.apply(this, args)
      }
      return Promise.resolve(origFetch.apply(this, args)).then(async response => {
        if (!response || !response.ok || typeof response.clone !== 'function') return response
        try {
          const rawText = await response.clone().text()
          if (!rawText.includes('EmbeddedEmote')) return response
          const payload = JSON.parse(rawText)
          if (!fixVodEmoteOffsets(payload) || typeof Response !== 'function') return response
          const headers = typeof Headers === 'function' ? new Headers(response.headers) : response.headers
          if (typeof headers?.delete === 'function') {
            headers.delete('content-length')
            headers.delete('content-encoding')
          }
          const patched = new Response(JSON.stringify(payload), {
            status: response.status,
            statusText: response.statusText,
            headers,
          })
          if (response.url) {
            try { Object.defineProperty(patched, 'url', { value: response.url, configurable: true }) } catch (_) {}
          }
          return patched
        } catch (_) {
          return response
        }
      })
    }
    ttcVodEmoteFetch.__ttcVodEmoteFix = true
    try { fetchHost.fetch = ttcVodEmoteFetch } catch (_) {}
  }

  installVodEmoteFetchFix()

  const requestIrcMembershipCap = ws => {
    if (!ws || ircMembershipSockets.has(ws) || ws.readyState !== 1 || typeof ws.send !== 'function') return false
    if (!hasActiveWatchUsers()) return false
    ircMembershipSockets.add(ws)
    try {
      ws.send('CAP REQ :twitch.tv/membership')
      return true
    } catch (_) {
      return false
    }
  }

  const ensureIrcMembershipCap = () => {
    for (const ws of [...activeIrcSockets]) {
      if (!ws || ws.readyState > 1) {
        activeIrcSockets.delete(ws)
        continue
      }
      if (ws.readyState === 1) requestIrcMembershipCap(ws)
    }
  }

  const trackIrcSocket = ws => {
    if (!ws || activeIrcSockets.has(ws)) return
    for (const existing of [...activeIrcSockets]) {
      if (!existing || existing.readyState > 1) activeIrcSockets.delete(existing)
    }
    if (activeIrcSockets.size >= 16) {
      activeIrcSockets.delete(activeIrcSockets.keys().next().value)
    }
    activeIrcSockets.add(ws)
    if (typeof ws.addEventListener === 'function') {
      try {
        ws.addEventListener('close', () => activeIrcSockets.delete(ws), { once: true })
      } catch (_) {}
    }
  }

  const processIrcMessageData = (raw, target) => {
    trackIrcSocket(target)
    requestIrcMembershipCap(target)
    if (!raw.includes(' 001 ') && !(raw.includes('#') && / (?:JOIN|PART) #/i.test(raw))) return raw
    const hadTrailingCrlf = raw.endsWith('\r\n')
    const lines = raw.split('\r\n')
    if (hadTrailingCrlf && lines.at(-1) === '') lines.pop()
    const kept = []
    let stripped = false
    for (const line of lines) {
      const welcomeMatch = IRC_WELCOME_LINE.exec(line)
      if (welcomeMatch) {
        const selfLogin = String(welcomeMatch[1] || '').trim().toLowerCase()
        if (/^[a-z0-9_]{1,25}$/.test(selfLogin)) ircCurrentUser = selfLogin
        kept.push(line)
        continue
      }
      const match = IRC_MEMBERSHIP_LINE.exec(line)
      if (!match) {
        kept.push(line)
        continue
      }
      const login = String(match[1] || '').trim().toLowerCase()
      const verb = match[2].toUpperCase()
      const channel = String(match[3] || '').trim().toLowerCase()
      if ((ircCurrentUser && login === ircCurrentUser) || /^justinfan\d+$/i.test(login)) {
        kept.push(line)
        continue
      }
      onIrcMembershipEvent(channel, login, verb)
      if (ircMembershipSockets.has(target)) {
        stripped = true
        continue
      }
      kept.push(line)
    }
    if (!stripped) return raw
    return kept.length ? `${kept.join('\r\n')}${hadTrailingCrlf ? '\r\n' : ''}` : ''
  }

  const installIrcMembershipHook = () => {
    const EventCtor = (typeof window !== 'undefined' && window.MessageEvent) ||
      (typeof globalThis !== 'undefined' && globalThis.MessageEvent) || null
    const proto = EventCtor?.prototype
    const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'data') : null
    if (!desc?.get || desc.get.__ttcIrcMembership) return
    const origGet = desc.get
    const ttcIrcDataGetter = function () {
      const raw = origGet.call(this)
      if (typeof raw !== 'string') return raw
      const target = this.target || this.currentTarget
      if (typeof target?.url !== 'string' || !target.url.startsWith(IRC_WS_URL)) return raw
      if (ircFilteredEvents.has(this)) return ircFilteredEvents.get(this)
      const filtered = processIrcMessageData(raw, target)
      ircFilteredEvents.set(this, filtered)
      return filtered
    }
    ttcIrcDataGetter.__ttcIrcMembership = true
    try {
      Object.defineProperty(proto, 'data', {
        configurable: true,
        enumerable: Boolean(desc.enumerable),
        get: ttcIrcDataGetter,
      })
    } catch (_) {}
  }

  installIrcMembershipHook()

  const $ = (selector, root = document) => root.querySelector(selector)
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)]
  const SVG_NS = 'http://www.w3.org/2000/svg'
  const buildElement = (tag, attributes = {}, children = [], svg = false) => {
    const node = svg && typeof document.createElementNS === 'function'
      ? document.createElementNS(SVG_NS, tag)
      : document.createElement(tag)
    for (const [name, value] of Object.entries(attributes)) {
      if (value === false || value == null) continue
      const text = value === true ? '' : String(value)
      node.setAttribute(name, text)
      if (name === 'class' && typeof node.className === 'string') node.className = text
      if (name === 'id') node.id = text
      if (name === 'hidden') node.hidden = value === 'until-found' ? 'until-found' : true
    }
    for (const child of children) {
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child)
    }
    return node
  }
  const element = (tag, attributes, children) => buildElement(tag, attributes, children, false)
  const svgElement = (tag, attributes, children) => buildElement(tag, attributes, children, true)
  const normalizeLogin = value => {
    const name = String(value || '').trim().toLowerCase().replace(/^@/, '')
    return /^[a-z0-9_]{1,25}$/.test(name) ? name : ''
  }
  const normalizeUsers = (value) => [...new Set(String(value || '')
    .toLowerCase().split(/[\s,，;；]+/).map(name => name.replace(/^@/, ''))
    .filter(name => /^[a-z0-9_]{1,25}$/.test(name)))]
  const EMPTY_SET = new Set()
  const settingsSetCache = new WeakMap()
  const getLoginSet = (list) => {
    if (!Array.isArray(list) || !list.length) return EMPTY_SET
    const cached = settingsSetCache.get(list)
    if (cached && cached.length === list.length) return cached.set
    const set = new Set(normalizeUsers(list.join(' ')))
    settingsSetCache.set(list, { length: list.length, set })
    return set
  }

  const loginFromHref = href => {
    if (!href) return ''
    try {
      const url = new URL(href, location.href)
      if (!/(?:^|\.)twitch\.tv$/i.test(url.hostname)) return ''
      const path = url.pathname.toLowerCase().split('/').filter(Boolean)
      return path.length === 1 && /^[a-z0-9_]{1,25}$/.test(path[0]) && !RESERVED_PATHS.has(path[0]) ? path[0] : ''
    } catch (_) { return '' }
  }

  const getVodOwner = () => {
    for (const container of $$('.channel-info-content, [data-a-target="user-channel-header-item"], [data-a-target="watch-mode-to-channel-link"]')) {
      for (const link of container.tagName?.toLowerCase() === 'a' ? [container] : $$('a', container)) {
        const login = loginFromHref(link.getAttribute('href'))
        if (login) return login
      }
    }
    const parts = location.pathname.toLowerCase().split('/').filter(Boolean)
    if (parts.length >= 3 && parts[1] === 'video' && /^\d+$/.test(parts[2]) &&
      /^[a-z0-9_]{1,25}$/.test(parts[0]) && !RESERVED_PATHS.has(parts[0])) return parts[0]
    return ''
  }

  const getChannel = () => {
    const pathname = location.pathname
    if (pathname === cachedChannelPath) return cachedChannelValue
    const parts = pathname.toLowerCase().split('/').filter(Boolean)
    let value = ''
    if (parts[0] === 'popout' && parts[2] === 'chat' && /^[a-z0-9_]{1,25}$/.test(parts[1])) value = parts[1]
    else if (parts[0] === 'videos' && /^\d+$/.test(parts[1])) value = `vod:${parts[1]}`
    else if (parts.length >= 3 && parts[1] === 'video' && /^\d+$/.test(parts[2]) &&
      /^[a-z0-9_]{1,25}$/.test(parts[0]) && !RESERVED_PATHS.has(parts[0])) value = `vod:${parts[2]}`
    else if (parts.length === 1 && /^[a-z0-9_]+$/.test(parts[0]) && !RESERVED_PATHS.has(parts[0])) {
      value = parts[0]
    }
    cachedChannelPath = pathname
    cachedChannelValue = value
    return value
  }

  const readSavedSettings = () => {
    try {
      const value = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}')
      return value && typeof value === 'object' && !Array.isArray(value)
        ? Object.assign(Object.create(null), value) : Object.create(null)
    } catch (_) { return Object.create(null) }
  }

  const cloneSettings = settings => ({
    moderators: settings.moderators !== false,
    broadcaster: settings.broadcaster !== false,
    vip: settings.vip !== false,
    replies: settings.replies !== false,
    vodTimeMode: normalizeVodTimeMode(settings.vodTimeMode),
    watchSound: settings.watchSound !== false,
    watchDesktopNotify: settings.watchDesktopNotify === true,
    users: [...(settings.users || [])],
    excludedUsers: [...(settings.excludedUsers || [])],
    watchUsers: [...(settings.watchUsers || [])],
  })

  const loadSettings = (channel = '') => {
    try {
      const stored = readSavedSettings()
      const flat = 'moderators' in stored || 'broadcaster' in stored || 'vip' in stored || 'replies' in stored ||
        'vodTimeMode' in stored || 'watchSound' in stored || 'watchDesktopNotify' in stored ||
        Array.isArray(stored.users) || Array.isArray(stored.excludedUsers) ||
        Array.isArray(stored.watchUsers)
      if (flat) {
        globalSettings = {
          moderators: stored.moderators !== false,
          broadcaster: stored.broadcaster !== false,
          vip: stored.vip !== false,
          replies: stored.replies !== false,
          vodTimeMode: normalizeVodTimeMode(stored.vodTimeMode),
          watchSound: stored.watchSound !== false,
          watchDesktopNotify: stored.watchDesktopNotify === true,
          users: normalizeUsers(Array.isArray(stored.users) ? stored.users.join(' ') : ''),
          excludedUsers: normalizeUsers(Array.isArray(stored.excludedUsers) ? stored.excludedUsers.join(' ') : ''),
          watchUsers: normalizeUsers(Array.isArray(stored.watchUsers) ? stored.watchUsers.join(' ') : ''),
        }
        return cloneSettings(globalSettings)
      }
      const entries = Object.values(stored).filter(entry => entry && typeof entry === 'object' && !Array.isArray(entry))
      if (!entries.length) return cloneSettings(globalSettings)
      const legacyGlobal = stored['@global'] && typeof stored['@global'] === 'object' ? stored['@global'] : null
      const legacyChannel = channel && stored[channel] && typeof stored[channel] === 'object' ? stored[channel] : null
      globalSettings = {
        moderators: legacyGlobal?.moderators ?? legacyChannel?.moderators ?? !entries.some(entry => entry.moderators === false),
        broadcaster: legacyGlobal?.broadcaster ?? legacyChannel?.broadcaster ?? !entries.some(entry => entry.broadcaster === false),
        vip: legacyGlobal?.vip ?? legacyChannel?.vip ?? !entries.some(entry => entry.vip === false),
        replies: legacyGlobal?.replies ?? legacyChannel?.replies ?? !entries.some(entry => entry.replies === false),
        vodTimeMode: normalizeVodTimeMode(legacyGlobal?.vodTimeMode ?? legacyChannel?.vodTimeMode ?? entries.find(entry => entry.vodTimeMode === 'broadcast')?.vodTimeMode),
        watchSound: true,
        watchDesktopNotify: false,
        users: normalizeUsers(entries.flatMap(entry => Array.isArray(entry.users) ? entry.users : []).join(' ')),
        excludedUsers: normalizeUsers(entries.flatMap(entry => Array.isArray(entry.excludedUsers) ? entry.excludedUsers : []).join(' ')),
        watchUsers: normalizeUsers(entries.flatMap(entry => Array.isArray(entry.watchUsers) ? entry.watchUsers : []).join(' ')),
      }
      return cloneSettings(globalSettings)
    } catch (_) {
      return cloneSettings(globalSettings)
    }
  }

  const saveSettings = (history) => {
    const next = {
      moderators: history.settings.moderators !== false,
      broadcaster: history.settings.broadcaster !== false,
      vip: history.settings.vip !== false,
      replies: history.settings.replies !== false,
      vodTimeMode: normalizeVodTimeMode(history.settings.vodTimeMode),
      watchSound: history.settings.watchSound !== false,
      watchDesktopNotify: history.settings.watchDesktopNotify === true,
      users: normalizeUsers((history.settings.users || []).join(' ')),
      excludedUsers: normalizeUsers((history.settings.excludedUsers || []).join(' ')),
      watchUsers: normalizeUsers((history.settings.watchUsers || []).join(' ')),
    }
    globalSettings = cloneSettings(next)
    for (const item of histories.values()) item.settings = cloneSettings(next)
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
      return true
    } catch (_) { return false }
  }

  const targetListKey = (mode = false) => {
    if (mode === true || mode === 'exclude') return 'excludedUsers'
    if (mode === 'watch') return 'watchUsers'
    return 'users'
  }

  const changeTargetUsers = (settings, input, remove = false, mode = false) => {
    const user = String(input || '').trim().toLowerCase().replace(/^@/, '')
    if (!/^[a-z0-9_]{1,25}$/.test(user)) return null
    const key = targetListKey(mode)
    const users = settings[key] || []
    return { ...settings, [key]: remove
      ? users.filter(name => name !== user)
      : [...new Set([...users, user])] }
  }

  const openArchive = () => {
    if (!archiveDatabase) archiveDatabase = new Promise((resolve, reject) => {
      const request = indexedDB.open(ARCHIVE_DB, 1)
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore('messages', { keyPath: ['scope', 'storageId'] })
        store.createIndex('scope', 'scope')
        store.createIndex('expiresAt', 'expiresAt')
      }
      request.onsuccess = () => {
        const database = request.result
        database.onversionchange = () => { database.close(); archiveDatabase = null }
        resolve(database)
      }
      request.onerror = () => { archiveDatabase = null; reject(request.error) }
      request.onblocked = () => { archiveDatabase = null; reject(new Error('History database is blocked')) }
    })
    return archiveDatabase
  }
  const transactionDone = transaction => new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onerror = transaction.onabort = () => reject(transaction.error || new Error('History transaction failed'))
  })
  const pruneArchive = async () => {
    lastArchivePruneAt = Date.now()
    if (typeof indexedDB === 'undefined') return
    const database = await openArchive()
    const transaction = database.transaction('messages', 'readwrite')
    const done = transactionDone(transaction)
    const now = Date.now()
    const range = typeof IDBKeyRange !== 'undefined' ? IDBKeyRange.upperBound(now) : undefined
    const request = transaction.objectStore('messages').index('expiresAt').openCursor(range)
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor || cursor.value.expiresAt > now) return
      cursor.delete()
      cursor.continue()
    }
    await done
  }

  // Persist inert presentation only, including picture/srcset emotes. Native
  // buttons become spans so restored emotes cannot become inactive controls.
  const ARCHIVE_TAGS = new Set(['div', 'span', 'strong', 'time', 'img', 'a', 'b', 'i', 'em', 'br', 'picture', 'source'])
  const ARCHIVE_ATTRIBUTES = new Set(['class', 'src', 'srcset', 'alt', 'href', 'aria-label', 'width', 'height', 'type', 'dir'])
  const ARCHIVE_STYLES = ['color', 'fontWeight', 'fontStyle', 'textDecoration', 'width', 'height',
    'maxWidth', 'maxHeight', 'display', 'position', 'top', 'right', 'bottom', 'left', 'verticalAlign', 'transform']
  const TWITCH_HASHED_CLASS_RE = /^[A-Za-z0-9]+-sc-[a-z0-9]+-\d+$/
  const cleanArchiveClass = value => String(value || '')
    .split(/\s+/)
    .filter(cls => cls && !TWITCH_HASHED_CLASS_RE.test(cls))
    .join(' ')
  const archiveTree = (node, depth = 0) => {
    if (depth > 20) return null
    if (node.nodeType === 3 || node.tagName === '#text') return { text: node.textContent }
    if (node.nodeType !== 1) return null
    const tag = (node.localName || node.tagName).toLowerCase()
    if (['script', 'style', 'iframe', 'object', 'embed', 'input'].includes(tag)) return null
    const attributes = []
    for (const attr of node.attributes) {
      if (!ARCHIVE_ATTRIBUTES.has(attr.name)) continue
      if (attr.name === 'class') {
        const cleaned = cleanArchiveClass(attr.value)
        if (cleaned) attributes.push(['class', cleaned])
      } else {
        attributes.push([attr.name, attr.value])
      }
    }
    const styles = ARCHIVE_STYLES.filter(name => node.style[name]).map(name => [name, node.style[name]])
    const children = [...node.childNodes].map(child => archiveTree(child, depth + 1)).filter(Boolean)
    const entry = { tag: ARCHIVE_TAGS.has(tag) ? tag : 'span' }
    if (attributes.length) entry.attributes = attributes
    if (styles.length) entry.styles = styles
    if (children.length) entry.children = children
    return entry
  }
  const packSavedTree = tree => (typeof tree === 'string' ? tree : (tree ? JSON.stringify(tree) : null))
  const unpackSavedTree = raw => {
    if (!raw) return null
    if (typeof raw === 'string') {
      try { return JSON.parse(raw) } catch (_) { return null }
    }
    return raw
  }
  const safeArchiveUrl = value => {
    const trimmed = typeof value === 'string' ? value.trim() : ''
    if (!trimmed) return ''
    try {
      const url = new URL(trimmed, location.href)
      return ['https:', 'http:'].includes(url.protocol) || /^data:image\/(png|gif|jpe?g|webp|avif);base64,/i.test(trimmed) ? url.href : ''
    } catch (_) { return '' }
  }
  const safeSrcset = value => {
    const candidates = []
    let rest = typeof value === 'string' ? value.trim() : ''
    while (rest) {
      let candidate
      const dataMatch = rest.match(/^(data:[^\s,]*,[^\s,]+(?:\s+[^\s,]*)?)(?:\s*,\s*(.*))?$/is)
      if (dataMatch) {
        candidate = dataMatch[1]
        rest = (dataMatch[2] || '').trim()
      } else {
        const comma = rest.indexOf(',')
        candidate = (comma === -1 ? rest : rest.slice(0, comma)).trim()
        rest = comma === -1 ? '' : rest.slice(comma + 1).trim()
      }
      if (!candidate) continue
      const [url, descriptor, extra] = candidate.split(/\s+/)
      const safe = safeArchiveUrl(url)
      if (safe && !extra && (!descriptor || /^\d+(?:\.\d+)?[wx]$/.test(descriptor))) {
        candidates.push([safe, descriptor].filter(Boolean).join(' '))
      }
    }
    return candidates.join(', ')
  }
  const restoreTree = (tree, budget = { remaining: 3000 }, depth = 0) => {
    if (!tree || typeof tree !== 'object' || depth > 20 || --budget.remaining < 0) return null
    if (typeof tree.text === 'string') return document.createTextNode(tree.text)
    const tag = ARCHIVE_TAGS.has(tree.tag) ? tree.tag : 'span'
    const node = document.createElement(tag)
    for (const attr of Array.isArray(tree.attributes) ? tree.attributes : []) {
      if (!Array.isArray(attr) || attr.length !== 2) continue
      let [name, value] = attr
      if (!ARCHIVE_ATTRIBUTES.has(name) || typeof value !== 'string') continue
      if (name === 'src' || name === 'href') value = safeArchiveUrl(value)
      if (name === 'srcset') value = safeSrcset(value)
      if (value) node.setAttribute(name, value)
    }
    if (tag === 'a') { node.target = '_blank'; node.rel = 'noopener noreferrer' }
    for (const entry of Array.isArray(tree.styles) ? tree.styles : []) {
      if (!Array.isArray(entry) || entry.length !== 2) continue
      const [name, value] = entry
      if (!ARCHIVE_STYLES.includes(name) || typeof value !== 'string') continue
      if (name === 'position' && !['static', 'relative', 'absolute'].includes(value)) continue
      node.style[name] = value
    }
    for (const child of Array.isArray(tree.children) ? tree.children : []) {
      const restored = restoreTree(child, budget, depth + 1)
      if (restored) node.appendChild(restored)
    }
    return node
  }
  const attrInTree = (node, name) => {
    const pair = Array.isArray(node?.attributes) ? node.attributes.find(attr => attr[0] === name) : null
    return typeof pair?.[1] === 'string' ? pair[1] : ''
  }
  const hasClassInTree = (node, className) => attrInTree(node, 'class').split(/\s+/).includes(className)
  const treeHasTime = tree => Array.isArray(tree?.children) && tree.children.some(child => String(child?.tag || '').toLowerCase() === 'time')
  const treeText = (node, depth = 0) => {
    if (!node || depth > 20) return ''
    if (typeof node.text === 'string') return node.text
    return (Array.isArray(node.children) ? node.children : []).map(child => treeText(child, depth + 1)).join('')
  }
  const treeAuthorMeta = tree => {
    const strong = Array.isArray(tree?.children)
      ? tree.children.find(child => String(child?.tag || '').toLowerCase() === 'strong')
      : null
    if (!strong) return { name: '', color: '' }
    const colorPair = Array.isArray(strong.styles) ? strong.styles.find(entry => entry[0] === 'color') : null
    return { name: treeText(strong), color: typeof colorPair?.[1] === 'string' ? colorPair[1] : '' }
  }
  const stripReplyFromTree = tree => {
    if (!tree || typeof tree !== 'object') return tree
    const attrs = (Array.isArray(tree.attributes) ? tree.attributes : []).filter(attr => attr[0] !== 'class')
    attrs.push(['class', 'ttc-message'])
    return {
      ...tree,
      attributes: attrs,
      children: (Array.isArray(tree.children) ? tree.children : []).filter(child => !hasClassInTree(child, 'ttc-reply')),
    }
  }
  const viewTime = view => (view ? [...view.children].find(child => child.tagName?.toLowerCase() === 'time') || null : null)
  const sanitizeReply = reply => {
    if (!reply || typeof reply !== 'object' || Array.isArray(reply)) return null
    const parentId = typeof reply.parentId === 'string' ? reply.parentId.trim() : ''
    const parentUser = normalizeLogin(reply.parentUser)
    const parentDisplayName = typeof reply.parentDisplayName === 'string' ? reply.parentDisplayName.replace(/\s+/g, ' ').trim() : ''
    const parentText = typeof reply.parentText === 'string' ? reply.parentText.replace(/\s+/g, ' ').trim() : ''
    const parentDeleted = reply.parentDeleted === true
    if (!parentUser && !parentDisplayName && !parentText && !parentDeleted) return null
    return {
      parentId,
      parentUser,
      parentDisplayName,
      parentText,
      parentDeleted,
      parentModerator: reply.parentModerator === true,
      parentBroadcaster: reply.parentBroadcaster === true,
      parentVip: reply.parentVip === true,
    }
  }
  const stripLoginSuffix = (name, user) => {
    const cleaned = String(name || '').replace(/\s+/g, ' ').trim()
    if (!cleaned || !user) return cleaned
    const suffix = ` (${user})`
    if (cleaned.toLowerCase().endsWith(suffix)) return cleaned.slice(0, -suffix.length).trim()
    return cleaned
  }
  const rememberUser = (history, user, displayName, { moderator = false, broadcaster = false, vip = false, color = '' } = {}, settings = null) => {
    const login = normalizeLogin(user)
    if (!history || !login) return false
    let roleChanged = false
    let nameChanged = false
    if (history.knownRoles) {
      const prev = history.knownRoles.get(login)
      const nextColor = color || prev?.color || ''
      const nextRole = {
        moderator: Boolean(moderator),
        broadcaster: Boolean(broadcaster),
        vip: Boolean(vip),
        color: nextColor,
      }
      if (nextRole.moderator || nextRole.broadcaster || nextRole.vip || nextColor) {
        if (Boolean(prev?.moderator) !== nextRole.moderator ||
          Boolean(prev?.broadcaster) !== nextRole.broadcaster ||
          Boolean(prev?.vip) !== nextRole.vip) {
          roleChanged = true
        }
        history.knownRoles.delete(login)
        history.knownRoles.set(login, nextRole)
        if (history.knownRoles.size > MAX_DISPLAY_NAMES) {
          for (const [key, entry] of history.knownRoles) {
            if (!entry.moderator && !entry.broadcaster && !entry.vip) {
              history.knownRoles.delete(key)
              break
            }
          }
        }
      } else {
        if (prev && (prev.moderator || prev.broadcaster || prev.vip)) roleChanged = true
        history.knownRoles.delete(login)
      }
    }
    if (history.displayNames) {
      const cleanName = stripLoginSuffix(displayName, login)
      const lower = cleanName.toLowerCase()
      if (cleanName && lower !== login) {
        if (history.displayNames.get(lower) !== login) nameChanged = true
        history.displayNames.delete(lower)
        history.displayNames.set(lower, login)
        if (history.displayNames.size > MAX_DISPLAY_NAMES) {
          history.displayNames.delete(history.displayNames.keys().next().value)
        }
      }
    }
    if (!settings) return roleChanged || nameChanged
    return roleChanged || (nameChanged && matchesTarget({
      user: login,
      moderator: Boolean(moderator),
      broadcaster: Boolean(broadcaster),
      vip: Boolean(vip),
    }, settings))
  }
  const archiveRecord = (history, record) => ({
    scope: history.scope, storageId: record.storageId, id: record.id, user: record.user,
    createdAt: record.createdAt, order: record.order, expiresAt: record.createdAt + RETENTION_MS,
    vodOffset: hasVodOffset(record) ? Math.floor(record.vodOffset) : null,
    broadcastAt: Number.isFinite(record.broadcastAt) ? record.broadcastAt : null,
    moderator: record.moderator, broadcaster: record.broadcaster, vip: record.vip,
    reply: sanitizeReply(record.reply),
    fingerprint: record.fingerprint, tree: record._hasView === false && record._savedTree ? unpackSavedTree(record._savedTree) : archiveTree(record.view),
  })
  const validArchiveRecord = (saved, scope) => saved && saved.scope === scope &&
    typeof saved.storageId === 'string' && typeof saved.id === 'string' &&
    typeof saved.user === 'string' && /^[a-z0-9_]{1,25}$/.test(saved.user) &&
    Number.isFinite(saved.createdAt) && saved.createdAt <= Date.now() && saved.createdAt + RETENTION_MS > Date.now() &&
    saved.tree && typeof saved.tree === 'object'
  const hasVodOffset = record => Number.isFinite(record?.vodOffset) && record.vodOffset >= 0
  const formatVodTime = seconds => {
    const total = Math.max(0, Math.floor(seconds))
    const h = Math.floor(total / 3600)
    const m = Math.floor((total % 3600) / 60)
    const s = total % 60
    return h > 0
      ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
      : `${m}:${String(s).padStart(2, '0')}`
  }
  const parseVodTimestamp = text => {
    const match = String(text || '').trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/)
    if (!match) return null
    const h = match[1] ? Number(match[1]) : 0
    const m = Number(match[2])
    const s = Number(match[3])
    if (s >= 60 || (match[1] && m >= 60)) return null
    return h * 3600 + m * 60 + s
  }
  const formatClockTime = timestamp => {
    const date = new Date(timestamp)
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}:${String(date.getSeconds()).padStart(2, '0')}`
  }
  const vodIdFromJsonLdUrl = rawUrl => {
    if (typeof rawUrl !== 'string' || !rawUrl) return ''
    try {
      const url = new URL(rawUrl, location.origin)
      const parts = url.pathname.toLowerCase().split('/').filter(Boolean)
      if (parts[0] === 'videos' && /^\d+$/.test(parts[1] || '')) return parts[1]
      if (parts.length >= 3 && parts[1] === 'video' && /^\d+$/.test(parts[2] || '') &&
        /^[a-z0-9_]{1,25}$/.test(parts[0]) && !RESERVED_PATHS.has(parts[0])) return parts[2]
      const queryId = url.searchParams.get('video') || ''
      if (/^\d+$/.test(queryId)) return queryId
    } catch (_) {}
    return ''
  }
  const flattenJsonLd = (node, items = []) => {
    if (!node || typeof node !== 'object') return items
    if (Array.isArray(node)) {
      for (const entry of node) flattenJsonLd(entry, items)
      return items
    }
    if (Array.isArray(node['@graph'])) {
      for (const entry of node['@graph']) flattenJsonLd(entry, items)
    }
    items.push(node)
    return items
  }
  const readVodStartFromJsonLd = vodId => {
    if (!vodId) return null
    for (const script of $$('script[type="application/ld+json"]')) {
      try {
        const parsed = JSON.parse(script.textContent || '')
        for (const item of flattenJsonLd(parsed)) {
          const type = item?.['@type']
          const isVideoObject = Array.isArray(type) ? type.includes('VideoObject') : type === 'VideoObject'
          if (!isVideoObject) continue
          const matched = vodIdFromJsonLdUrl(item.contentUrl) === vodId ||
            vodIdFromJsonLdUrl(item.embedUrl) === vodId ||
            vodIdFromJsonLdUrl(item['@id']) === vodId
          if (!matched) continue
          const startMs = Date.parse(item.uploadDate || '')
          if (Number.isFinite(startMs)) return startMs
        }
      } catch (_) {}
    }
    return null
  }
  const setVodStartCache = (vodId, entry) => {
    vodStartCache.delete(vodId)
    vodStartCache.set(vodId, entry)
    if (vodStartCache.size > MAX_VOD_START_CACHE) vodStartCache.delete(vodStartCache.keys().next().value)
  }
  const fetchVodStartTime = vodId => {
    if (!vodId) return Promise.resolve(null)
    const cached = vodStartCache.get(vodId)
    if (cached && Date.now() < cached.retryAfter) return Promise.resolve(cached.value)
    const inflight = vodStartRequests.get(vodId)
    if (inflight) return inflight
    const request = (async () => {
      try {
        if (typeof fetch !== 'function') throw new Error('fetch is unavailable')
        const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(GQL_TIMEOUT_MS)
          : undefined
        const response = await fetch(GQL_URL, {
          method: 'POST',
          headers: { 'Client-ID': GQL_CLIENT_ID, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            query: 'query($id: ID!) { video(id: $id) { id createdAt publishedAt broadcastType } }',
            variables: { id: vodId },
          }),
          ...(signal ? { signal } : {}),
        })
        if (!response?.ok) throw new Error(`HTTP ${response?.status}`)
        const payload = await response.json()
        const video = payload?.data?.video
        if (!video || (video.id && String(video.id) !== String(vodId))) {
          setVodStartCache(vodId, { value: null, retryAfter: Date.now() + GQL_RETRY_COOLDOWN_MS })
          return null
        }
        const broadcastType = String(video.broadcastType || '').toUpperCase()
        if (broadcastType && broadcastType !== 'ARCHIVE') {
          setVodStartCache(vodId, { value: null, retryAfter: Infinity })
          return null
        }
        const startMs = Date.parse(video.createdAt || video.publishedAt || '')
        if (Number.isFinite(startMs)) {
          setVodStartCache(vodId, { value: startMs, retryAfter: Infinity })
          return startMs
        }
        setVodStartCache(vodId, { value: null, retryAfter: Date.now() + GQL_RETRY_COOLDOWN_MS })
        return null
      } catch (_) {
        const fallbackMs = readVodStartFromJsonLd(vodId)
        if (Number.isFinite(fallbackMs)) {
          setVodStartCache(vodId, { value: fallbackMs, retryAfter: Infinity })
          return fallbackMs
        }
        setVodStartCache(vodId, { value: null, retryAfter: Date.now() + GQL_RETRY_COOLDOWN_MS })
        return null
      } finally {
        vodStartRequests.delete(vodId)
      }
    })()
    vodStartRequests.set(vodId, request)
    return request
  }
  const resolveVodBroadcastTime = (record, history = null) => {
    if (Number.isFinite(record?.broadcastAt)) return record.broadcastAt
    if (hasVodOffset(record) && Number.isFinite(history?.vodStartTime)) {
      return history.vodStartTime + Math.floor(record.vodOffset) * 1000
    }
    return null
  }
  const getRecordDateKey = (record, history = null) => {
    if (!record) return ''
    if (hasVodOffset(record)) {
      if (history?.settings?.vodTimeMode !== 'broadcast') return ''
      const broadcastMs = resolveVodBroadcastTime(record, history)
      return broadcastMs !== null ? formatDateKey(broadcastMs) : ''
    }
    return formatDateKey(record.createdAt)
  }
  const applyVodTime = (time, view, vodOffset) => {
    const offset = Math.floor(vodOffset)
    const label = formatVodTime(offset)
    time.textContent = label
    time.setAttribute('datetime', `PT${offset}S`)
    time.setAttribute('title', `影片時間 ${label}`)
    if (view) viewDates.delete(view)
  }
  const applyBroadcastVodTime = (time, view, broadcastMs, vodOffset = null) => {
    const date = new Date(broadcastMs)
    const label = formatClockTime(broadcastMs)
    const dateKey = formatDateKey(broadcastMs)
    time.textContent = label
    time.setAttribute('datetime', date.toISOString())
    time.setAttribute('title', Number.isFinite(vodOffset) && vodOffset >= 0
      ? `${dateKey} ${label}（影片時間 ${formatVodTime(vodOffset)}）`
      : `${dateKey} ${label}`)
    if (view) viewDates.set(view, dateKey)
  }
  const syncRecordTime = (record, history = null) => {
    if (!record || record._hasView === false) return
    const time = viewTime(record.view)
    if (!time) return
    if (hasVodOffset(record)) {
      if (history?.settings?.vodTimeMode === 'broadcast') {
        const broadcastMs = resolveVodBroadcastTime(record, history)
        if (broadcastMs !== null) {
          applyBroadcastVodTime(time, record.view, broadcastMs, record.vodOffset)
          return
        }
      }
      applyVodTime(time, record.view, record.vodOffset)
      return
    }
    const date = new Date(record.createdAt)
    if (!time.getAttribute('datetime')) time.setAttribute('datetime', date.toISOString())
    if (!time.getAttribute('title')) time.setAttribute('title', `${formatDateKey(record.createdAt)} ${time.textContent}`)
    viewDates.set(record.view, formatDateKey(record.createdAt))
  }
  const syncHistoryTimes = history => {
    if (!history) return
    for (const record of history.messages) syncRecordTime(record, history)
  }
  const compareRecords = (a, b) => (hasVodOffset(a) && hasVodOffset(b) && a.vodOffset !== b.vodOffset
    ? a.vodOffset - b.vodOffset
    : a.createdAt - b.createdAt || (a.order || 0) - (b.order || 0))
  const formatDateKey = timestamp => {
    const date = new Date(Number.isFinite(timestamp) ? timestamp : Date.now())
    return `${date.getFullYear()}/${String(date.getMonth() + 1).padStart(2, '0')}/${String(date.getDate()).padStart(2, '0')}`
  }
  const siblingView = (view, delta) => {
    if (delta < 0 && 'previousElementSibling' in view) return view.previousElementSibling
    if (delta > 0 && 'nextElementSibling' in view) return view.nextElementSibling
    const siblings = view.parentElement?.children
    if (!siblings) return null
    return siblings[siblings.indexOf(view) + delta] || null
  }
  const syncDateMarker = (view, previousView) => {
    if (!view) return
    const dateKey = viewDates.get(view)
    const prevKey = previousView ? viewDates.get(previousView) : ''
    if (dateKey && dateKey !== prevKey) view.setAttribute('data-date', dateKey)
    else view.removeAttribute('data-date')
  }
  const formatAuthorLabel = (displayName, user) => {
    const name = String(displayName || '').replace(/\s+/g, ' ').trim()
    if (!name) return user || ''
    if (!user) return name
    const lower = name.toLowerCase()
    if (lower === user || lower.includes(`(${user})`)) return name
    return `${name} (${user})`
  }
  const makeReplyView = reply => {
    const quote = element('div', { class: 'ttc-reply' })
    const text = element('span', { class: 'ttc-reply-text' })
    const label = formatAuthorLabel(reply.parentDisplayName, reply.parentUser)
    const bodyText = reply.parentText || (reply.parentDeleted ? '訊息已刪除' : '')
    if (label) {
      text.appendChild(document.createTextNode('回覆 '))
      text.appendChild(element('span', { class: 'ttc-reply-author', dir: 'auto' }, [`@${label}`]))
      if (bodyText) text.appendChild(document.createTextNode('：'))
    }
    if (bodyText) {
      text.appendChild(element('span', {
        class: reply.parentDeleted ? 'ttc-reply-body ttc-reply-deleted' : 'ttc-reply-body',
        dir: 'auto',
      }, [bodyText]))
    }
    quote.appendChild(text)
    return quote
  }
  const syncReplyView = record => {
    if (!record || record._hasView === false || !record.view || !record.reply) return
    const nextQuote = makeReplyView(record.reply)
    const oldQuote = $('.ttc-reply', record.view)
    if (oldQuote) oldQuote.replaceWith(nextQuote)
    else record.view.insertBefore(nextQuote, record.view.firstChild || null)
    record.view.className = 'ttc-message ttc-has-reply'
  }
  const makeOrphanParentView = (reply, history) => {
    const row = element('div', { class: 'ttc-message ttc-orphan-message' }, [
      element('span', { class: 'ttc-orphan-tag' }, ['原留言']),
    ])
    const label = formatAuthorLabel(reply?.parentDisplayName, reply?.parentUser)
    const bodyText = reply?.parentText || (reply?.parentDeleted ? '訊息已刪除' : '')
    const color = reply?.parentUser ? history?.knownRoles?.get(reply.parentUser)?.color || '' : ''
    if (label) {
      const author = element('strong', { class: 'ttc-orphan-author', dir: 'auto' }, [label])
      if (color) author.style.color = color
      row.appendChild(author)
      if (bodyText) row.appendChild(document.createTextNode(': '))
    }
    if (bodyText) {
      row.appendChild(element('span', {
        class: reply?.parentDeleted ? 'ttc-orphan-body ttc-reply-deleted' : 'ttc-orphan-body',
        dir: 'auto',
      }, [bodyText]))
    }
    return row
  }
  const hashFingerprint = raw => {
    const text = String(raw || '')
    let h1 = 0x811c9dc5
    let h2 = 0x01000193
    for (let i = 0; i < text.length; i++) {
      const ch = text.charCodeAt(i)
      h1 = Math.imul(h1 ^ ch, 0x01000193)
      h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b)
    }
    return `h:${text.length.toString(36)}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`
  }
  const ChatRecordProto = Object.defineProperty({}, 'view', {
    configurable: true,
    enumerable: true,
    get() {
      if (this._hydratedView) return this._hydratedView
      const view = restoreTree(unpackSavedTree(this._savedTree)) || document.createElement('div')
      view.className = this.reply ? 'ttc-message ttc-has-reply' : 'ttc-message'
      if (this.reply && !$('.ttc-reply', view)) view.insertBefore(makeReplyView(this.reply), view.firstChild || null)
      else if (!this.reply) $('.ttc-reply', view)?.remove()
      const authorNode = [...view.children].find(child => child.tagName?.toLowerCase() === 'strong')
      if (authorNode) authorNode.textContent = formatAuthorLabel(authorNode.textContent, this.user)
      if (this.reply) {
        const replyLabel = formatAuthorLabel(this.reply.parentDisplayName, this.reply.parentUser)
        const replyAuthor = $('.ttc-reply-author', view)
        if (replyAuthor && replyLabel) replyAuthor.textContent = `@${replyLabel}`
      }
      this._hydratedView = view
      this._hasView = true
      this._savedTree = null
      syncRecordTime(this, this._history)
      return view
    },
    set(next) {
      this._hydratedView = next
      this._hasView = Boolean(next)
      this._savedTree = null
    },
  })
  const dehydrateRecord = (record, history = null) => {
    if (!record || record.renderedView || record._hasView === false) return false
    const ownViewDesc = Object.getOwnPropertyDescriptor(record, 'view')
    const currentView = record._hydratedView || (ownViewDesc && 'value' in ownViewDesc ? ownViewDesc.value : null)
    if (!currentView) return false
    const tree = record._savedTree || archiveTree(currentView)
    if (!tree) return false
    const authorNode = [...(currentView.children || [])].find(child => child.tagName?.toLowerCase() === 'strong')
    if (!record._authorName && authorNode) record._authorName = authorNode.textContent || ''
    if (!record._authorColor && authorNode) record._authorColor = authorNode.style?.color || ''
    viewDates.delete(currentView)
    rowAnchorKeys.delete(currentView)
    if (ownViewDesc) delete record.view
    if (Object.getPrototypeOf(record) !== ChatRecordProto) Object.setPrototypeOf(record, ChatRecordProto)
    record._savedTree = packSavedTree(tree)
    record._hydratedView = null
    record._hasView = false
    record._history = history || record._history || null
    return true
  }
  const restoreRecord = (saved, history = null) => {
    if (saved.tree?.tag !== 'div' || !treeHasTime(saved.tree)) return null
    const stripReply = Boolean(history?.channel?.startsWith('vod:') || saved.reply?.inferred === true)
    const reply = stripReply ? null : sanitizeReply(saved.reply)
    const savedTree = stripReply && saved.reply ? stripReplyFromTree(saved.tree) : saved.tree
    const vodOffset = hasVodOffset(saved) ? Math.floor(saved.vodOffset) : null
    const broadcastAt = Number.isFinite(saved.broadcastAt) ? saved.broadcastAt : null
    const authorMeta = treeAuthorMeta(savedTree)
    const fingerprint = typeof saved.fingerprint === 'string' && !saved.fingerprint.startsWith('h:') && saved.fingerprint.includes('\n')
      ? hashFingerprint(saved.fingerprint)
      : saved.fingerprint
    return Object.assign(Object.create(ChatRecordProto), {
      id: saved.id, storageId: saved.storageId, user: saved.user, createdAt: saved.createdAt,
      vodOffset, broadcastAt,
      order: Number.isSafeInteger(saved.order) ? saved.order : 0,
      moderator: saved.moderator === true, broadcaster: saved.broadcaster === true, vip: saved.vip === true,
      reply,
      fingerprint, retained: true,
      _savedTree: packSavedTree(savedTree), _hydratedView: null, _hasView: false,
      _authorName: authorMeta.name, _authorColor: authorMeta.color, _history: history,
    })
  }
  const updateArchiveStatus = history => {
    if (mounted?.history !== history || !mounted.panel) return
    const status = $('.ttc-history-status', mounted.panel)
    if (!status) return
    if (history.archiveError) status.setAttribute('role', 'status')
    else status.removeAttribute('role')
    status.hidden = !history.archiveError && !history.archiveLoading
    status.textContent = history.archiveError ? '此瀏覽器無法保存紀錄；目前僅暫存於本次頁面。'
      : history.archiveLoading ? '正在載入已保存的紀錄…' : ''
  }

  const clearHistoryEvictTimer = history => {
    if (!history?.evictTimer) return
    clearTimeout(history.evictTimer)
    history.evictTimer = 0
  }

  const trimFlushedLiveHistory = history => {
    if (!history || history.enabled || history.archiveReady || history.archiveLoading || history.archiveError ||
      history.saveQueue.size || history.deleteQueue.size || history.messages.length <= LIVE_IDLE_CAP) return
    const dropCount = history.messages.length - LIVE_IDLE_CAP
    const dropped = history.messages.splice(0, dropCount)
    for (const record of dropped) {
      history.dirty.delete(record)
      history.removed.delete(record)
      if (record.id && history.ids?.get(record.id) === record) history.ids.delete(record.id)
      if (record.storageId && history.byStorageId?.get(record.storageId) === record) history.byStorageId.delete(record.storageId)
      if (record._hydratedView) {
        viewDates.delete(record._hydratedView)
        rowAnchorKeys.delete(record._hydratedView)
      }
    }
  }

  const ensureHistoryRestored = history => {
    if (!history) return Promise.resolve()
    clearHistoryEvictTimer(history)
    if (history._restorePromise) return history._restorePromise
    if (history.archiveReady) return Promise.resolve()
    history.archiveLoading = true
    updateArchiveStatus(history)
    history._restorePromise = restoreHistory(history)
    return history._restorePromise
  }

  const flushHistory = async history => {
    if (history.saveTimer) {
      clearTimeout(history.saveTimer)
      history.saveTimer = 0
    }
    if (history.archiveLoading || history.archiveError) return
    if (typeof indexedDB === 'undefined') {
      history.archiveError = true
      updateArchiveStatus(history)
      return
    }
    if (history.writePromise) {
      try { await history.writePromise } catch (_) {}
      return flushHistory(history)
    }
    if (!history.saveQueue.size && !history.deleteQueue.size) {
      trimFlushedLiveHistory(history)
      return
    }
    const batch = [...history.saveQueue.values()]
    const deletes = [...history.deleteQueue].filter(id => !history.saveQueue.has(id))
    history.saveQueue.clear()
    history.deleteQueue.clear()
    history.writePromise = (async () => {
      const database = await openArchive()
      const transaction = database.transaction('messages', 'readwrite')
      const done = transactionDone(transaction)
      const store = transaction.objectStore('messages')
      for (const storageId of deletes) store.delete([history.scope, storageId])
      for (const saved of batch) {
        const request = store.get([saved.scope, saved.storageId])
        request.onsuccess = () => {
          const previous = request.result
          if (previous && Number.isFinite(previous.createdAt) && previous.createdAt <= saved.createdAt) {
            saved.createdAt = previous.createdAt
            saved.order = Number.isSafeInteger(previous.order) ? previous.order : saved.order
          }
          saved.expiresAt = saved.createdAt + RETENTION_MS
          const current = saved.id ? history.ids.get(saved.id) : null
          if (current?.storageId === saved.storageId) {
            current.createdAt = Math.min(current.createdAt, saved.createdAt)
            current.order = saved.order
          }
          if (saved.expiresAt > Date.now()) store.put(saved)
          else store.delete([saved.scope, saved.storageId])
        }
      }
      await done
    })()
    try { await history.writePromise }
    catch (_) {
      history.archiveError = true
      updateArchiveStatus(history)
    } finally { history.writePromise = null }
    if (!history.archiveError) trimFlushedLiveHistory(history)
  }
  const saveRecord = (history, record) => {
    if (history.archiveError) return
    const saved = archiveRecord(history, record)
    history.deleteQueue.delete(record.storageId)
    history.saveQueue.set(record.storageId, saved)
    if (history.saveTimer) return
    history.saveTimer = setTimeout(() => {
      history.saveTimer = 0
      flushHistory(history)
    }, SAVE_DEBOUNCE_MS)
  }
  const restoreHistory = async history => {
    history.archiveLoading = true
    if (typeof indexedDB === 'undefined') {
      history.archiveLoading = false
      history.archiveReady = true
      history.archiveError = true
      updateArchiveStatus(history)
      return
    }
    try {
      const database = await openArchive()
      await pruneArchive()
      const transaction = database.transaction('messages', 'readonly')
      const done = transactionDone(transaction)
      const request = transaction.objectStore('messages').index('scope').getAll(history.scope)
      const read = new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      let [saved] = await Promise.all([read, done])
      const records = saved.filter(item => validArchiveRecord(item, history.scope)).sort(compareRecords)
      saved = null
      const restored = []
      const isVod = history.channel.startsWith('vod:')
      let deadline = nowMs() + 50
      for (let i = 0; i < records.length; i++) {
        const item = records[i]
        records[i] = null
        if (isVod && item.reply) {
          const isRoleOrTarget = item.moderator === true || item.broadcaster === true || item.vip === true ||
            matchesTarget(item, history.settings)
          if (!isRoleOrTarget) {
            if (item.storageId) history.deleteQueue.add(item.storageId)
            continue
          }
        }
        const current = item.id ? history.ids.get(item.id) : null
        if (current) {
          current.createdAt = Math.min(current.createdAt, item.createdAt)
          current.order = Number.isSafeInteger(item.order) ? item.order : current.order
          if (!hasVodOffset(current) && hasVodOffset(item)) current.vodOffset = Math.floor(item.vodOffset)
          if (!Number.isFinite(current.broadcastAt) && Number.isFinite(item.broadcastAt)) current.broadcastAt = item.broadcastAt
          const currentTime = viewTime(current.view)
          const savedTime = viewTime(restoreTree(item.tree))
          if (hasVodOffset(current)) {
            if (currentTime) syncRecordTime(current, history)
            else viewDates.delete(current.view)
          } else {
            if (currentTime) {
              currentTime.textContent = savedTime?.textContent || currentTime.textContent
              currentTime.setAttribute('datetime', new Date(current.createdAt).toISOString())
              currentTime.setAttribute('title', `${formatDateKey(current.createdAt)} ${currentTime.textContent}`)
            }
            viewDates.set(current.view, formatDateKey(current.createdAt))
          }
          current._searchText = ''
          saveRecord(history, current)
        } else {
          const record = restoreRecord(item, history)
          if (!record) continue
          record._searchText = ''
          restored.push(record)
          if (record.id) history.ids.set(record.id, record)
          history.byStorageId?.set(record.storageId, record)
          history.dirty.add(record)
          if (isVod && item.reply) saveRecord(history, record)
        }
        if (nowMs() >= deadline) {
          await yieldToMain()
          deadline = nowMs() + 50
        }
      }
      records.length = 0
      history.messages.unshift(...restored)
      history.messages.sort(compareRecords)
      const owner = isVod ? getVodOwner() : history.channel
      for (const record of history.messages) {
        let authorName = ''
        let authorColor = ''
        if (record._hasView === false) {
          authorName = record._authorName || ''
          authorColor = record._authorColor || ''
        } else {
          const authorNode = [...record.view.children].find(child => child.tagName?.toLowerCase() === 'strong')
          authorName = authorNode?.textContent || ''
          authorColor = authorNode?.style?.color || ''
        }
        rememberUser(history, record.user, authorName, {
          moderator: record.moderator,
          broadcaster: record.broadcaster,
          vip: record.vip,
          color: authorColor,
        })
      }
      for (const record of history.messages) {
        if (!record.reply) continue
        const parentRecord = record.reply.parentId ? (history.ids.get(record.reply.parentId) || history.byStorageId?.get(record.reply.parentId)) : null
        const resolvedUser = record.reply.parentUser ||
          parentRecord?.user ||
          (record.reply.parentDisplayName ? history.displayNames?.get(record.reply.parentDisplayName.toLowerCase()) : '') ||
          ''
        const nextParentId = parentRecord ? (parentRecord.id || parentRecord.storageId) : record.reply.parentId
        const known = resolvedUser ? history.knownRoles?.get(resolvedUser) : null
        const nextModerator = Boolean(record.reply.parentModerator || parentRecord?.moderator || known?.moderator)
        const nextBroadcaster = Boolean(record.reply.parentBroadcaster || (owner && resolvedUser === owner) || parentRecord?.broadcaster || known?.broadcaster)
        const nextVip = Boolean(record.reply.parentVip || parentRecord?.vip || known?.vip)
        if (nextParentId !== record.reply.parentId ||
          resolvedUser !== record.reply.parentUser ||
          nextModerator !== record.reply.parentModerator ||
          nextBroadcaster !== record.reply.parentBroadcaster ||
          nextVip !== record.reply.parentVip) {
          record.reply = sanitizeReply({
            ...record.reply,
            parentId: nextParentId,
            parentUser: resolvedUser,
            parentModerator: nextModerator,
            parentBroadcaster: nextBroadcaster,
            parentVip: nextVip,
          })
          syncReplyView(record)
          record._searchText = ''
          history.dirty.add(record)
          saveRecord(history, record)
        }
      }
      if (mounted?.history === history && mounted.scroller) captureTree(mounted.scroller, history)
      history.archiveLoading = false
      history.archiveReady = true
      await flushHistory(history)
      if (mounted?.history === history && history.enabled) {
        const savedAnchor = !history.follow ? mounted.savedReaderAnchor : null
        mounted.savedReaderAnchor = null
        renderMessages(mounted, true, savedAnchor)
      }
    } catch (_) {
      history.archiveLoading = false
      history.archiveReady = true
      history.archiveError = true
    }
    updateArchiveStatus(history)
  }

  const evictArchivedHistory = async history => {
    clearHistoryEvictTimer(history)
    if (!history || history.enabled || history.archiveLoading || history.archiveError || typeof indexedDB === 'undefined') return
    if (!history.archiveReady && history.messages.length <= LIVE_IDLE_CAP) return
    if (history.saveQueue.size || history.deleteQueue.size || history.writePromise) {
      try { await flushHistory(history) } catch (_) {}
    }
    if (history.enabled || history.archiveLoading || history.archiveError ||
      history.saveQueue.size || history.deleteQueue.size) return
    for (const record of history.messages) {
      if (record._hydratedView) {
        viewDates.delete(record._hydratedView)
        rowAnchorKeys.delete(record._hydratedView)
      }
    }
    history.messages = []
    history.ids.clear()
    history.byStorageId?.clear()
    history.dirty.clear()
    history.removed.clear()
    history.nodes = new WeakMap()
    history.archiveReady = false
    history._restorePromise = null
  }

  const scheduleHistoryEviction = history => {
    clearHistoryEvictTimer(history)
    if (!history || history.enabled || history.archiveError || typeof indexedDB === 'undefined') return
    if (!history.archiveReady && history.messages.length <= LIVE_IDLE_CAP) return
    history.evictTimer = setTimeout(() => {
      history.evictTimer = 0
      evictArchivedHistory(history).catch(() => {})
    }, ARCHIVE_EVICT_IDLE_MS)
  }
  const pruneHistories = () => {
    const cutoff = Date.now() - RETENTION_MS
    let changed = false
    for (const history of histories.values()) {
      const before = history.messages.length
      history.messages = history.messages.filter(record => {
        if (record.createdAt > cutoff) return true
        forgetRecord(history, record)
        history.saveQueue.delete(record.storageId)
        history.deleteQueue.delete(record.storageId)
        return false
      })
      if (history.messages.length !== before) changed = true
    }
    if (changed && mounted?.history.enabled) renderMessages(mounted)
    if (changed || !lastArchivePruneAt || Date.now() - lastArchivePruneAt >= ARCHIVE_PRUNE_INTERVAL_MS) {
      pruneArchive().catch(() => {})
    }
  }

  const ensureVodStartTime = async history => {
    if (!history?.channel?.startsWith('vod:')) return null
    const vodId = history.channel.slice(4)
    const startMs = await fetchVodStartTime(vodId)
    if (Number.isFinite(startMs)) {
      history.vodStartTime = startMs
      syncHistoryTimes(history)
      if (mounted?.history === history && history.enabled) renderMessages(mounted, true)
    }
    return startMs
  }

  const getHistory = (channel) => {
    let history = histories.get(channel)
    if (!history) {
      history = {
        channel, settings: loadSettings(channel), vodStartTime: null, messages: [], nodes: new WeakMap(),
        scope: channel, ids: new Map(), byStorageId: new Map(), knownRoles: new Map(), displayNames: new Map(),
        saveQueue: new Map(), deleteQueue: new Set(), saveTimer: 0, evictTimer: 0,
        archiveReady: false, archiveLoading: false, archiveError: false, _restorePromise: null,
        enabled: false, follow: true, search: '', dirty: new Set(), removed: new Set(),
      }
      Object.defineProperty(history, 'restorePromise', {
        configurable: true,
        enumerable: false,
        get() { return ensureHistoryRestored(this) },
      })
      if (channel.startsWith('vod:')) history.vodStartPromise = ensureVodStartTime(history)
    }
    histories.delete(channel)
    histories.set(channel, history)
    if (histories.size > MAX_CHANNELS) {
      const oldest = histories.keys().next().value
      const evicted = histories.get(oldest)
      histories.delete(oldest)
      clearHistoryEvictTimer(evicted)
      if (evicted?.saveQueue?.size || evicted?.deleteQueue?.size) {
        Promise.resolve(evicted._restorePromise).then(() => flushHistory(evicted)).catch(() => {})
      }
    }
    return history
  }

  const getReactFiber = line => {
    if (!line || typeof line !== 'object') return null
    if (cachedFiberKey && line[cachedFiberKey]) return line[cachedFiberKey]
    for (const key of Object.keys(line)) {
      if (key.startsWith('__reactFiber') || key.startsWith('__reactInternalInstance')) {
        cachedFiberKey = key
        return line[key]
      }
    }
    return null
  }

  const readFiberMessage = (line, expectedUser = '', fiber = getReactFiber(line)) => {
    try {
      if (!fiber) return null
      let current = fiber
      for (let step = 0; step < 20 && current; step++) {
        const message = current.memoizedProps?.message || current.memoizedProps?.msg
        if (message && typeof message === 'object') {
          const fiberUser = String(message.user?.userLogin || message.user?.login || '').toLowerCase()
          if (expectedUser && fiberUser && fiberUser !== expectedUser) {
            current = current.return
            continue
          }
          if (message.id || message.reply || fiberUser) return message
        }
        current = current.return
      }
    } catch (_) {}
    return null
  }

  const readDomReply = (line, authorContainer, body) => {
    const hasReplyAttr = Boolean(
      line.getAttribute?.('data-reply-parent-id') ||
      line.getAttribute?.('data-parent-msg-id') ||
      line.getAttribute?.('data-reply-parent-user') ||
      line.getAttribute?.('data-parent-user-login') ||
      line.getAttribute?.('data-reply-parent-display-name') ||
      line.getAttribute?.('data-reply-parent-text')
    )
    if (!hasReplyAttr && !$('[data-a-target="chat-line-reply"], [data-test-selector="chat-reply-quote"], .chat-line__reply, .reply-line, p', line)) {
      return null
    }
    const ignored = node => Boolean(
      !node ||
      authorContainer?.contains?.(node) ||
      body?.contains?.(node) ||
      node.closest?.('.chat-line__icons, .chat-line__reply-icon')
    )
    const explicit = $$('[data-a-target="chat-line-reply"], [data-test-selector="chat-reply-quote"], .chat-line__reply, .reply-line', line)
      .find(node => !ignored(node))
    const pCandidates = $$('p', line).filter(node => !ignored(node))
    const candidates = explicit ? [explicit, ...pCandidates.filter(p => !explicit.contains?.(p))] : pCandidates
    const dataNode = explicit || line
    let parentId = (
      dataNode.getAttribute?.('data-reply-parent-id') ||
      dataNode.getAttribute?.('data-parent-msg-id') ||
      line.getAttribute?.('data-reply-parent-id') ||
      line.getAttribute?.('data-parent-msg-id') || ''
    ).trim()
    let parentUser = normalizeLogin(
      dataNode.getAttribute?.('data-reply-parent-user') ||
      dataNode.getAttribute?.('data-parent-user-login') ||
      line.getAttribute?.('data-reply-parent-user') ||
      line.getAttribute?.('data-parent-user-login') || ''
    )
    let parentDisplayName = (
      dataNode.getAttribute?.('data-reply-parent-display-name') ||
      line.getAttribute?.('data-reply-parent-display-name') || ''
    ).replace(/\s+/g, ' ').trim()
    let parentText = (
      dataNode.getAttribute?.('data-reply-parent-text') ||
      line.getAttribute?.('data-reply-parent-text') || ''
    ).replace(/\s+/g, ' ').trim()

    for (const candidate of candidates) {
      const p = candidate.tagName?.toLowerCase() === 'p' ? candidate : $('p', candidate)
      const textHost = p || candidate
      const dirSpans = $$('span', textHost).filter(span => span.getAttribute('dir') === 'auto')
      const authorSpan = dirSpans.find(span => span.textContent.trim().startsWith('@'))
      const titleText = (textHost.getAttribute?.('title') || candidate.getAttribute?.('title') || '').replace(/\s+/g, ' ').trim()
      const bodySpan = authorSpan ? dirSpans.find(span => span !== authorSpan) : null
      const spanBodyText = bodySpan ? bodySpan.textContent.replace(/\s+/g, ' ').trim() : ''
      const rawText = textHost.textContent.trim()
      const match = rawText.match(/^(?:回覆|回复|Replying to|Reply to)\s*@([^\s:：]+)\s*[:：]\s*([\s\S]*)$/i) ||
        rawText.match(/^@([^\s:：]+)\s*(?:への返信|に返信|님에게\s*답장)\s*[:：]\s*([\s\S]*)$/i)
      const isReplyCandidate = Boolean(explicit || match || (authorSpan && (titleText || bodySpan)))
      if (!isReplyCandidate) continue
      if (!parentDisplayName) {
        if (authorSpan) parentDisplayName = authorSpan.textContent.trim().slice(1).replace(/\s+/g, ' ').trim()
        else if (match) parentDisplayName = match[1].trim()
      }
      if (!parentText) {
        if (titleText) parentText = titleText
        else if (spanBodyText) parentText = spanBodyText
        else if (match) parentText = match[2].replace(/\s+/g, ' ').trim()
      }
      if (!parentId) {
        parentId = (candidate.getAttribute?.('data-reply-parent-id') || candidate.getAttribute?.('data-parent-msg-id') || '').trim()
      }
      if (!parentUser) {
        parentUser = normalizeLogin(candidate.getAttribute?.('data-reply-parent-user') || candidate.getAttribute?.('data-parent-user-login') || '')
      }
      if (parentId || parentUser || parentDisplayName || parentText) break
    }
    if (!parentId && !parentUser && !parentDisplayName && !parentText) return null
    return { parentId, parentUser, parentDisplayName, parentText }
  }

  const pushVodMention = (list, seen, raw) => {
    const clean = String(raw || '').replace(/^@/, '').trim()
    const key = clean.toLowerCase()
    if (!clean || seen.has(key)) return
    seen.add(key)
    list.push(clean)
  }

  const readVodMentionsFromTokens = tokens => {
    const mentions = []
    if (!Array.isArray(tokens)) return mentions
    const seen = new Set()
    for (const token of tokens) {
      if (token?.type === 4 && typeof token.content?.recipient === 'string') {
        pushVodMention(mentions, seen, token.content.recipient)
      }
    }
    return mentions
  }

  const readVodMentionsFromDom = body => {
    const mentions = []
    if (!body) return mentions
    const seen = new Set()
    for (const node of $$('[data-a-target="chat-message-mention"], .mention-fragment', body)) {
      pushVodMention(mentions, seen, node.textContent)
    }
    return mentions
  }

  const readVodMeta = (line, expectedUser = '', fiber = getReactFiber(line)) => {
    let id = ''
    let vodOffset = null
    let broadcastAt = null
    let mentions = []
    try {
      let current = fiber || null
      for (let step = 0; step < 20 && current; step++, current = current.return) {
        const props = current.memoizedProps
        if (!props || typeof props !== 'object') continue
        const mc = props.messageContext
        const comment = mc?.comment && typeof mc.comment === 'object' ? mc.comment : null
        if (comment || Number.isFinite(props.timeStampOffset)) {
          const fiberUser = String(
            comment?.commenter?.login || comment?.commenter?.userLogin ||
            mc?.author?.login || mc?.author?.userLogin || mc?.author?.name || ''
          ).toLowerCase()
          if (expectedUser && fiberUser && fiberUser !== expectedUser) continue
          if (!id && typeof comment?.id === 'string' && comment.id) id = comment.id
          const rawOffset = [props.timeStampOffset, comment?.contentOffset, comment?.contentOffsetSeconds]
            .find(value => Number.isFinite(value) && value >= 0)
          if (vodOffset === null && Number.isFinite(rawOffset)) vodOffset = Math.floor(rawOffset)
          const rawBroadcastAt = comment?.createdAt ?? props.createdAt
          if (broadcastAt === null) {
            if (typeof rawBroadcastAt === 'string' && rawBroadcastAt) {
              const parsedAt = Date.parse(rawBroadcastAt)
              if (Number.isFinite(parsedAt)) broadcastAt = parsedAt
            } else if (Number.isFinite(rawBroadcastAt) && rawBroadcastAt > 0) {
              broadcastAt = rawBroadcastAt
            }
          }
          if (Array.isArray(comment?.message?.tokens) && !mentions.length) {
            mentions = readVodMentionsFromTokens(comment.message.tokens)
          }
          if (id && vodOffset !== null && (mentions.length || Array.isArray(comment?.message?.tokens))) break
        }
      }
    } catch (_) {}
    if (vodOffset === null) {
      const header = $('.vod-message__header', line)
      const tsNode = $('.vod-message__timestamp, [data-test-selector="message-timestamp"]', line)
      const headerParts = header ? [...$$('button, p', header), header] : []
      for (const node of [...(tsNode ? [tsNode] : []), ...headerParts]) {
        if (!node) continue
        const parsed = parseVodTimestamp(node.textContent)
        if (parsed !== null) { vodOffset = parsed; break }
      }
    }
    return { id, vodOffset, broadcastAt, mentions }
  }

  const resolveParentRoles = (channel, history, parentUser, parentRecord, existing = null) => {
    const known = parentUser ? history?.knownRoles?.get(parentUser) : null
    return {
      parentModerator: Boolean(existing?.parentModerator || (parentRecord ? parentRecord.moderator : known?.moderator)),
      parentBroadcaster: Boolean(existing?.parentBroadcaster ||
        (Boolean(channel) && parentUser && parentUser === channel) ||
        (parentRecord ? parentRecord.broadcaster : known?.broadcaster)),
      parentVip: Boolean(existing?.parentVip || (parentRecord ? parentRecord.vip : known?.vip)),
    }
  }

  const readMessage = (line, channel, history = null, isVod = false) => {
    const author = $(USER_SELECTOR, line)
    // Use the author's badges only: quoted replies can contain another user's badges.
    const authorLink = author?.closest?.('.video-chat__message-author')
    const authorContainer = author?.closest('.chat-line__username-container, [data-test-selector="message-header"]') ||
      authorLink?.parentElement || author?.closest('.vod-message__header') || author?.parentElement
    const user = (
      author?.getAttribute('data-a-user') ||
      author?.closest?.('[data-a-user]')?.getAttribute('data-a-user') ||
      line.getAttribute('data-a-user') ||
      $('[data-a-user]', authorContainer || line)?.getAttribute('data-a-user') ||
      loginFromHref(author?.closest?.('a')?.getAttribute('href') || $$('a', authorContainer || line).find(a => a.getAttribute('href'))?.getAttribute('href')) ||
      ''
    ).toLowerCase()
    const contentParent = $('[data-a-target="chat-message-text"], .text-fragment, .chat-line__message--emote-button, [data-a-target="chat-message-mention"], .mention-fragment', line)?.parentElement ||
      $('.video-chat__message', line)?.lastElementChild
    const body = $(BODY_SELECTOR, line) || (contentParent && contentParent !== authorContainer ? contentParent : null)
    if (!user || !author || !body || body.contains?.(author)) return null
    const badges = $$('[data-a-target="chat-badge"] img, img.chat-badge', authorContainer).filter(badge => !body.contains?.(badge))
    const moderator = badges.some(badge =>
      (badge.getAttribute('src') || '').includes(MODERATOR_BADGE) ||
      /^(moderator|管理員(?:徽章)?|モデレーター)$/i.test((badge.getAttribute('alt') || '').trim()))
    const broadcaster = (Boolean(channel) && user === channel) || badges.some(badge =>
      (badge.getAttribute('src') || '').includes(BROADCASTER_BADGE) ||
      (badge.getAttribute('srcset') || '').includes(BROADCASTER_BADGE) ||
      /^(broadcaster|實況主|頻道主|配信者)$/i.test(badge.getAttribute('alt') || ''))
    const vip = badges.some(badge =>
      (badge.getAttribute('src') || '').includes(VIP_BADGE) ||
      (badge.getAttribute('srcset') || '').includes(VIP_BADGE) ||
      /^(vip|vip\s*(?:徽章|バッジ))$/i.test((badge.getAttribute('alt') || '').trim()))
    const fiber = getReactFiber(line)
    const fiberMsg = readFiberMessage(line, user, fiber)
    const vodLine = Boolean(isVod || line.matches?.('.vod-message') || (!(history?.channel && !history.channel.startsWith('vod:')) && line.closest?.('.video-chat')))
    const vodMeta = vodLine ? readVodMeta(line, user, fiber) : null
    const id = line.getAttribute('data-id') || line.getAttribute('data-message-id') || line.getAttribute('data-a-id') || line.id ||
      (typeof fiberMsg?.id === 'string' ? fiberMsg.id : '') ||
      vodMeta?.id ||
      ''
    const rawReply = fiberMsg?.reply && typeof fiberMsg.reply === 'object' ? fiberMsg.reply : null
    const domReply = vodLine ? null : readDomReply(line, authorContainer, body)
    let reply = null
    if (!vodLine && (rawReply || domReply)) {
      const parentId = String(rawReply?.parentMsgId || domReply?.parentId || '').trim()
      const parentDisplayName = String(rawReply?.parentDisplayName || domReply?.parentDisplayName || '').replace(/\s+/g, ' ').trim()
      const parentRecord = parentId ? (history?.ids?.get(parentId) || history?.byStorageId?.get(parentId)) : null
      const parentUser = normalizeLogin(rawReply?.parentUserLogin) ||
        normalizeLogin(domReply?.parentUser) ||
        parentRecord?.user ||
        (parentDisplayName ? history?.displayNames?.get(parentDisplayName.toLowerCase()) : '') ||
        normalizeLogin(parentDisplayName) ||
        ''
      const parentDeleted = Boolean(rawReply?.parentDeleted)
      const parentText = domReply?.parentText ||
        String(rawReply?.parentMessageBody || '').replace(/\s+/g, ' ').trim() ||
        (parentDeleted ? '訊息已刪除' : '')
      reply = sanitizeReply({
        parentId,
        parentUser,
        parentDisplayName,
        parentText,
        parentDeleted,
        ...resolveParentRoles(channel, history, parentUser, parentRecord),
      })
    }
    const mentions = []
    const seenMentions = new Set()
    if (vodLine) {
      for (const raw of vodMeta?.mentions || []) pushVodMention(mentions, seenMentions, raw)
    }
    for (const raw of readVodMentionsFromDom(body)) pushVodMention(mentions, seenMentions, raw)
    return { user, moderator, broadcaster, vip, reply, author, body, badges, id,
      vodOffset: vodMeta ? vodMeta.vodOffset : null,
      broadcastAt: vodMeta ? vodMeta.broadcastAt : null,
      mentions }
  }

  const resolveMentionUser = (mentionText, history) => {
    const clean = String(mentionText || '').replace(/^@/, '').trim()
    if (!clean) return ''
    return history?.displayNames?.get(clean.toLowerCase()) || normalizeLogin(clean) || ''
  }

  const isVodNativeLine = (line, history, skipPanelCheck = false) => {
    if (!history?.channel || !line || (!skipPanelCheck && line.closest?.('.ttc-panel'))) return false
    if (history.channel.startsWith('vod:')) {
      return Boolean(line.matches?.('.vod-message') || line.closest?.('.video-chat'))
    }
    return Boolean(line.matches?.(MESSAGE_SELECTOR) || line.closest?.('.stream-chat'))
  }

  const matchesVodMentionTarget = (mentionText, senderUser, owner, history) => {
    const mentionUser = resolveMentionUser(mentionText, history)
    if (!mentionUser || mentionUser === senderUser) return false
    const roles = resolveParentRoles(owner, history, mentionUser, null)
    return matchesTarget({
      user: mentionUser,
      moderator: roles.parentModerator,
      broadcaster: roles.parentBroadcaster,
      vip: roles.parentVip,
    }, history.settings)
  }

  const VOD_HIGHLIGHT_CLASSES = ['ttc-vod-target-line', 'ttc-vod-mention-line']

  const applyVodMentionHighlight = (line, message, owner, history, skipPanelCheck = false) => {
    if (!line?.classList) return false
    const nativeLine = isVodNativeLine(line, history, skipPanelCheck) && Boolean(history?.settings)
    const isTarget = Boolean(nativeLine && message && matchesTarget(message, history.settings))
    const notExcluded = Boolean(message && !getLoginSet(history.settings.excludedUsers).has(message.user))
    const mentionsTarget = Boolean(
      message?.mentions?.length &&
      message.mentions.some(mentionText => matchesVodMentionTarget(mentionText, message.user, owner, history))
    )
    const repliesTarget = Boolean(
      !history?.channel?.startsWith('vod:') &&
      matchesReplyTarget(message?.reply, history?.settings)
    )
    const isMention = Boolean(nativeLine && !isTarget && notExcluded && (mentionsTarget || repliesTarget))
    line.classList.toggle('ttc-vod-target-line', isTarget)
    line.classList.toggle('ttc-vod-mention-line', isMention)
    return isTarget || isMention
  }

  const syncVodMentionHighlights = (root, history) => {
    if (!root || !history?.channel) return
    const isVod = history.channel.startsWith('vod:')
    const owner = isVod ? getVodOwner() : history.channel
    const lines = new Set()
    collectMessageLines(root, lines, root.parentElement || null)
    for (const line of lines) {
      const message = readMessage(line, owner, history, isVod)
      if (message) applyVodMentionHighlight(line, message, owner, history, true)
      else for (const cls of VOD_HIGHLIGHT_CLASSES) line.classList?.remove(cls)
    }
  }

  const clearVodMentionHighlights = root => {
    if (!root) return
    for (const cls of VOD_HIGHLIGHT_CLASSES) {
      root.classList?.remove(cls)
      for (const line of $$(`.${cls}`, root)) line.classList?.remove(cls)
    }
  }

  const matchesTarget = (target, settings) =>
    Boolean(target?.user) &&
    !getLoginSet(settings.excludedUsers).has(target.user) && Boolean(
      (settings.moderators && target.moderator) ||
      (settings.broadcaster && target.broadcaster) ||
      (settings.vip && target.vip) ||
      getLoginSet(settings.users).has(target.user)
    )

  const isReplyToActiveTarget = (reply, settings) =>
    Boolean(reply?.parentUser) && matchesTarget({
      user: reply.parentUser,
      moderator: Boolean(reply.parentModerator),
      broadcaster: Boolean(reply.parentBroadcaster),
      vip: Boolean(reply.parentVip),
    }, settings)

  const matchesReplyTarget = (reply, settings) =>
    settings.replies !== false && isReplyToActiveTarget(reply, settings)

  const matchesFilter = (message, settings) =>
    !getLoginSet(settings.excludedUsers).has(message.user) &&
    (matchesTarget(message, settings) || matchesReplyTarget(message.reply, settings))

  const makeMessageView = (message, createdAt = Date.now(), vodOffset = message.vodOffset ?? null, history = null, broadcastAt = message.broadcastAt ?? null) => {
    // Copy presentation only. Never keep React-owned message nodes or inactive controls.
    const row = document.createElement('div')
    row.className = message.reply ? 'ttc-message ttc-has-reply' : 'ttc-message'
    if (message.reply) row.appendChild(makeReplyView(message.reply))
    const time = document.createElement('time')
    time.className = 'ttc-time'
    if (Number.isFinite(vodOffset) && vodOffset >= 0) {
      const broadcastMs = history?.settings?.vodTimeMode === 'broadcast'
        ? resolveVodBroadcastTime({ vodOffset, broadcastAt }, history)
        : null
      if (broadcastMs !== null) applyBroadcastVodTime(time, row, broadcastMs, vodOffset)
      else applyVodTime(time, row, vodOffset)
    } else {
      const date = new Date(createdAt)
      time.textContent = formatClockTime(createdAt)
      time.setAttribute('datetime', date.toISOString())
      time.setAttribute('title', `${formatDateKey(createdAt)} ${time.textContent}`)
      viewDates.set(row, formatDateKey(createdAt))
    }
    row.appendChild(time)
    for (const badge of message.badges) {
      const copy = badge.cloneNode(false)
      copy.removeAttribute('tabindex')
      copy.removeAttribute('title')
      row.appendChild(copy)
    }
    const author = document.createElement('strong')
    author.textContent = formatAuthorLabel(message.author.textContent, message.user)
    author.style.color = message.author.style.color
    row.appendChild(author)
    row.appendChild(document.createTextNode(': '))
    const body = message.body.cloneNode(true)
    for (const node of [body, ...$$('*', body)]) {
      for (const attr of [...node.attributes]) {
        if (attr.name === 'id' || attr.name === 'tabindex' || attr.name === 'role' || attr.name === 'title' ||
          attr.name.startsWith('on') || attr.name.startsWith('data-')) node.removeAttribute(attr.name)
      }
    }
    for (const link of $$('a', body)) {
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
    }
    row.appendChild(body)
    return row
  }

  let noteWatchChatSpeech = () => {}

  const captureLine = (line, history, deferResync = false, isLiveMutation = false) => {
    const isVod = history.channel.startsWith('vod:')
    const owner = isVod ? getVodOwner() : history.channel
    const message = readMessage(line, owner, history, isVod)
    if (!message) return false
    const learned = rememberUser(history, message.user, message.author.textContent, {
      moderator: message.moderator,
      broadcaster: message.broadcaster,
      vip: message.vip,
      color: message.author.style?.color || '',
    }, history.settings)
    applyVodMentionHighlight(line, message, owner, history, true)
    if (learned) {
      if (deferResync) history.mentionResyncNeeded = true
      else syncVodMentionHighlights(mounted?.history === history ? mounted.scroller : null, history)
    }
    if (!isVod && isLiveMutation) noteWatchChatSpeech(message, history)
    const previous = message.id ? history.ids.get(message.id) : history.nodes.get(line)
    // Only retain messages matching the active filter so unchecked roles and
    // excluded accounts do not bloat retained history.
    if (!(previous?.retained && previous.user === message.user) && !matchesFilter(message, history.settings)) return false
    const replyKey = message.reply
      ? `${message.reply.parentId}\n${message.reply.parentUser}\n${message.reply.parentDisplayName}\n${message.reply.parentText}\n${message.reply.parentDeleted}\n${message.reply.parentModerator}\n${message.reply.parentBroadcaster}\n${message.reply.parentVip}`
      : ''
    const rawFingerprint = `${message.user}\n${message.moderator}\n${message.broadcaster}\n${message.vip}\n${replyKey}\n${message.author.textContent}\n${message.body.innerHTML}`
    const fingerprint = hashFingerprint(rawFingerprint)
    if (previous && (previous.fingerprint === fingerprint || previous.fingerprint === rawFingerprint)) {
      history.nodes.set(line, previous)
      return false
    }
    const createdAt = previous && previous.user === message.user && previous.retained ? previous.createdAt : Date.now()
    const vodOffset = previous && previous.user === message.user && previous.retained && hasVodOffset(previous)
      ? previous.vodOffset
      : (hasVodOffset(message) ? Math.floor(message.vodOffset) : null)
    const broadcastAt = previous && previous.user === message.user && previous.retained && Number.isFinite(previous.broadcastAt)
      ? previous.broadcastAt
      : (Number.isFinite(message.broadcastAt) ? message.broadcastAt : null)
    const view = makeMessageView(message, createdAt, vodOffset, history, broadcastAt)
    let record
    if (previous && previous.user === message.user && previous.retained) {
      // Reflect edits/deletion placeholders while the original line is still present.
      const prevTime = viewTime(previous.view)
      const nextTime = viewTime(view)
      if (vodOffset === null && prevTime && nextTime) {
        nextTime.textContent = prevTime.textContent
        nextTime.setAttribute('datetime', new Date(createdAt).toISOString())
        nextTime.setAttribute('title', `${formatDateKey(createdAt)} ${nextTime.textContent}`)
      }
      record = Object.assign(previous, { moderator: message.moderator,
        broadcaster: message.broadcaster, vip: message.vip, reply: message.reply, vodOffset, broadcastAt, _searchText: '', view, fingerprint })
    } else {
      record = Object.assign(Object.create(ChatRecordProto), {
        id: message.id, user: message.user, moderator: message.moderator,
        broadcaster: message.broadcaster, vip: message.vip, reply: message.reply, vodOffset, broadcastAt,
        _searchText: '', _savedTree: null, _hydratedView: view, _hasView: true, _history: history,
        fingerprint, retained: true,
        storageId: message.id || `${pageKey}-${++anonymousMessage}`,
        createdAt, order: ++messageOrder,
      })
      const tail = history.messages.at(-1)
      history.messages.push(record)
      if (hasVodOffset(record) && tail && compareRecords(record, tail) < 0) history.messages.sort(compareRecords)
      if (mounted?.history === history && history.messages.length > RENDER_BATCH_SIZE) {
        const old = history.messages[history.messages.length - RENDER_BATCH_SIZE - 1]
        if (old && !old.renderedView) dehydrateRecord(old, history)
      }
    }
    history.nodes.set(line, record)
    if (message.id) history.ids.set(message.id, record)
    history.byStorageId?.set(record.storageId, record)
    history.dirty.add(record)
    saveRecord(history, record)
    return true
  }

  // Keep these collection/render helpers in sync across both chat scripts.
  const forgetRecord = (history, record) => {
    record.retained = false
    record._searchText = ''
    history.dirty.delete(record)
    if (record.id && history.ids?.get(record.id) === record) history.ids.delete(record.id)
    if (record.storageId && history.byStorageId?.get(record.storageId) === record) history.byStorageId.delete(record.storageId)
    if (record.renderedView) history.removed.add(record)
  }

  const rootMessageLine = (node, stopAt = null) => {
    let found = null
    let anc = node
    while (anc && anc !== stopAt && anc.nodeType === 1) {
      if (anc.matches?.(MESSAGE_SELECTOR)) found = anc
      anc = anc.parentElement
    }
    return found
  }

  const collectMessageLines = (node, lines, stopAt = null) => {
    if (node.nodeType !== 1 || node.closest?.('.ttc-panel, .ttc-watch-banner, .ttc-watch-toast-region')) return
    const line = rootMessageLine(node, stopAt)
    if (line) lines.add(line)
    else for (const child of $$(MESSAGE_SELECTOR, node)) {
      const root = rootMessageLine(child, stopAt)
      if (root) lines.add(root)
    }
  }

  const captureTree = (node, history) => {
    const lines = new Set()
    collectMessageLines(node, lines, node?.parentElement || null)
    history.mentionResyncNeeded = false
    let changed = false
    for (const line of lines) changed = captureLine(line, history, true, false) || changed
    if (history.mentionResyncNeeded) {
      history.mentionResyncNeeded = false
      syncVodMentionHighlights(mounted?.history === history ? mounted.scroller : node, history)
    }
    return changed
  }

  const captureMutations = (mutations, history) => {
    const lines = new Set()
    const stopAt = mounted?.history === history ? mounted.scroller : null
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes || []) collectMessageLines(node, lines, stopAt)
      const target = mutation.target.nodeType === 1 ? mutation.target : mutation.target.parentElement
      if (target?.closest?.('.ttc-panel, .ttc-watch-banner, .ttc-watch-toast-region')) continue
      const line = rootMessageLine(target, stopAt)
      if (line) lines.add(line)
    }
    // Snapshot data now, even in background tabs: native renderers may be
    // pruned/reused before the browser delivers another animation frame.
    history.mentionResyncNeeded = false
    let changed = false
    for (const line of lines) changed = captureLine(line, history, true, true) || changed
    if (history.mentionResyncNeeded) {
      history.mentionResyncNeeded = false
      syncVodMentionHighlights(mounted?.history === history ? mounted.scroller : null, history)
    }
    return changed
  }

  const cancelMessageRender = state => {
    if (state.renderFrame) cancelAnimationFrame(state.renderFrame)
    state.renderFrame = 0
  }

  const cancelListFollow = state => {
    if (state.followFrame) cancelAnimationFrame(state.followFrame)
    state.followFrame = 0
  }

  const scheduleListFollow = state => {
    if (mounted !== state || !state.history.enabled || !state.history.follow || document.hidden || state.followFrame || state.renderFrame) return
    state.followFrame = requestAnimationFrame(() => {
      state.followFrame = 0
      if (mounted !== state || !state.history.enabled || !state.history.follow || document.hidden) return
      state.list.scrollTop = state.list.scrollHeight
      state.followScrollTop = state.list.scrollTop
      state.latest.hidden = true
    })
  }

  const normalizeSearch = value => String(value || '').normalize('NFKC').toLowerCase().trim()
  const stripSearchMentions = value =>
    String(value || '').replace(/(^|[^\p{L}\p{N}_./-]|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])[@＠][^\s,，.。!！?？:：;；]+/gu, '$1 ')
  const extractSavedTreeSearchText = (node, depth = 0) => {
    if (!node || depth > 20) return ''
    if (typeof node.text === 'string') return stripSearchMentions(node.text)
    const tag = String(node.tag || '').toLowerCase()
    if (tag === 'img') return ''
    if (hasClassInTree(node, 'mention-fragment') || attrInTree(node, 'data-a-target') === 'chat-message-mention') return ''
    return (Array.isArray(node.children) ? node.children : [])
      .map(child => extractSavedTreeSearchText(child, depth + 1))
      .filter(Boolean)
      .join(' ')
  }
  const extractSearchBodyText = node => {
    if (!node) return ''
    if (node.nodeType === 3 || node.tagName === '#text') return stripSearchMentions(node.textContent)
    if (node.nodeType !== 1) return ''
    if (node.matches?.('.mention-fragment, [data-a-target="chat-message-mention"]')) return ''
    if ((node.localName || node.tagName || '').toLowerCase() === 'img') return ''
    return [...(node.childNodes || [])].map(extractSearchBodyText).filter(Boolean).join(' ')
  }
  const messageSearchText = record => {
    if (record._searchText) return record._searchText
    const parts = [record.user]
    if (record._hasView === false && record._savedTree) {
      const savedTree = unpackSavedTree(record._savedTree)
      for (const child of Array.isArray(savedTree?.children) ? savedTree.children : []) {
        if (hasClassInTree(child, 'ttc-time') || hasClassInTree(child, 'ttc-reply')) continue
        if (String(child.tag || '').toLowerCase() === 'strong') {
          parts.push(formatAuthorLabel(treeText(child), record.user))
        } else {
          parts.push(extractSavedTreeSearchText(child))
        }
      }
    } else {
      for (const node of [...(record.view?.childNodes || [])]) {
        if (node.matches?.('.ttc-time, .ttc-reply')) continue
        if (node.nodeType === 1 && (node.localName || node.tagName || '').toLowerCase() === 'strong') {
          parts.push(node.textContent)
        } else {
          parts.push(extractSearchBodyText(node))
        }
      }
    }
    const text = normalizeSearch(parts.filter(Boolean).join(' '))
    record._searchText = text
    return text
  }
  const syncCountDisplay = (state, countText) => {
    if (!state?.count) return
    if (state.count.textContent !== countText) state.count.textContent = countText
    if (state.hasOlderMessages) {
      state.count.setAttribute?.('title', `已載入最近 ${state.renderedCount} / ${state.totalVisibleCount} 則，往上捲動自動載入更早訊息`)
    } else {
      state.count.removeAttribute?.('title')
    }
  }
  const unmountRecordView = (state, record) => {
    const oldView = record.renderedView
    if (oldView) {
      state.messageResizeObserver?.unobserve(oldView)
      oldView.remove()
    }
    record.renderedView = null
    record.visible = false
  }
  const renderMessageSearch = (state, query, preservedAnchor = null) => {
    const { history, list, empty, latest } = state
    const resetLimit = state.searchQuery !== query
    state.searchQuery = query
    if (resetLimit || !Number.isFinite(state.searchRenderLimit)) state.searchRenderLimit = RENDER_BATCH_SIZE
    const limit = Math.max(RENDER_BATCH_SIZE, state.searchRenderLimit)
    const anchor = state.inSearchMode ? (preservedAnchor || (!history.follow ? captureViewportAnchor(state) : null)) : null
    if (!state.inSearchMode) {
      releaseMessageViews(state)
      state.inSearchMode = true
      state.searchQuery = query
      state.searchRenderLimit = limit
    }
    const words = query.split(/\s+/u)
    const hits = history.messages
      .filter(record => record.retained && matchesFilter(record, history.settings) &&
        words.every(word => messageSearchText(record).includes(word)))
      .sort(compareRecords)
    const start = Math.max(0, hits.length - limit)
    const page = start > 0 ? hits.slice(start) : hits
    const shown = new Set(page)
    for (const record of state.searchShown || []) if (!shown.has(record)) unmountRecordView(state, record)
    let index = 0
    let previousView = null
    for (const record of shown) {
      const view = record.view
      if (record.renderedView && record.renderedView !== view) {
        state.messageResizeObserver?.unobserve(record.renderedView)
        record.renderedView.remove()
      }
      view.hidden = false
      rowAnchorKeys.set(view, `msg:${record.storageId}`)
      const dateKey = getRecordDateKey(record, history)
      if (dateKey) viewDates.set(view, dateKey)
      else viewDates.delete(view)
      syncDateMarker(view, previousView)
      previousView = view
      const existing = list.children[index++]
      if (existing !== view) {
        if (existing) list.insertBefore(view, existing)
        else list.appendChild(view)
      }
      record.renderedView = view
      record.visible = true
      state.messageResizeObserver?.observe(view)
    }
    state.searchShown = shown
    state.totalVisibleCount = hits.length
    state.renderedCount = page.length
    state.visibleCount = hits.length
    state.hasOlderMessages = start > 0
    history.dirty.clear()
    history.removed.clear()
    state.renderedHistory = null
    empty.hidden = hits.length > 0
    empty.textContent = '找不到符合搜尋的聊天訊息。'
    syncCountDisplay(state, `${hits.length} 則符合`)
    if (history.follow) {
      list.scrollTop = list.scrollHeight
      state.followScrollTop = list.scrollTop
      state.locationPinned = false
    } else if (anchor) {
      state.restoringScroll = true
      restoreViewportAnchor(state, anchor)
      state.restoringScroll = false
      state.locationPinned = true
    }
    latest.hidden = history.follow
  }

  let nextReplyDrawerId = 0
  const isCollapsedReply = (record, settings) =>
    Boolean(record?.reply) &&
    !matchesTarget(record, settings) &&
    matchesReplyTarget(record.reply, settings)
  const adjacentDatedRow = (node, delta) => {
    let cur = node ? siblingView(node, delta) : null
    while (cur && !viewDates.has(cur)) cur = siblingView(cur, delta)
    return cur || null
  }
  const setDrawerOpen = (drawer, open) => {
    const next = Boolean(open)
    drawer.open = next
    drawer.toggle.setAttribute('aria-expanded', String(next))
    if (next) {
      drawer.panel.hidden = false
      drawer.panel.removeAttribute('hidden')
    } else {
      drawer.panel.hidden = 'until-found'
      drawer.panel.setAttribute('hidden', 'until-found')
    }
  }
  const resolveReplyThread = (record, history, settings, list) => {
    const parentId = record.reply?.parentId
    if (parentId) {
      const parent = history.ids.get(parentId) || history.byStorageId?.get(parentId)
      const mountedParent = parent?.retained && parent.visible && parent.renderedView &&
        (parent.renderedView.parentElement === list ||
          parent.renderedView.closest?.('.ttc-thread')?.parentElement === list) &&
        matchesTarget(parent, settings)
        ? parent
        : null
      return { key: `id:${parentId}`, parentRecord: mountedParent }
    }
    return { key: `quote:${record.reply.parentUser}\n${record.reply.parentText}`, parentRecord: null }
  }
  const updateDrawerSummary = (state, drawer) => {
    const hasReplies = drawer.replies.size > 0
    const wasHidden = drawer.toggle.hidden
    drawer.toggle.textContent = `${drawer.replies.size} 則回覆`
    drawer.toggle.hidden = !hasReplies
    if (hasReplies) drawer.toggle.removeAttribute('hidden')
    else drawer.toggle.setAttribute('hidden', '')
    if (drawer.group) {
      drawer.orphanRow?.classList?.toggle('ttc-has-replies', hasReplies)
      if (!hasReplies) {
        drawer.open = false
        drawer.toggle.setAttribute('aria-expanded', 'false')
        drawer.panel.hidden = true
        drawer.panel.setAttribute('hidden', '')
      } else if (wasHidden) {
        setDrawerOpen(drawer, state.openReplyThreads?.has(drawer.key))
      }
    }
  }
  const ensureReplyDrawer = (state, key, parentRecord, sampleReply, createdAt, dateKey = '') => {
    state.replyDrawers ||= new Map()
    state.openReplyThreads ||= new Set()
    const existing = state.replyDrawers.get(key)
    if (existing) return existing
    const panelId = `ttc-replies-${++nextReplyDrawerId}`
    const toggle = element('button', {
      type: 'button',
      class: 'ttc-replies-toggle',
      'aria-expanded': 'false',
      'aria-controls': panelId,
    }, ['0 則回覆'])
    const replyList = element('div', { class: 'ttc-replies-list' })
    const panel = element('div', { class: 'ttc-replies', id: panelId, hidden: 'until-found' }, [replyList])
    let head
    let wrapper
    let orphanRow = null
    if (parentRecord) {
      head = element('div', { class: 'ttc-thread-head' }, [toggle])
      wrapper = element('div', { class: 'ttc-thread' }, [head, panel])
      parentRecord.renderedView.replaceWith(wrapper)
      head.insertBefore(parentRecord.renderedView, toggle)
      parentRecord.renderedView.classList.add('ttc-has-replies')
      parentRecord.renderedView.removeAttribute('data-date')
      const parentDateKey = getRecordDateKey(parentRecord, state.history)
      if (parentDateKey) viewDates.set(wrapper, parentDateKey)
      else viewDates.delete(wrapper)
      syncDateMarker(wrapper, adjacentDatedRow(wrapper, -1))
    } else {
      orphanRow = makeOrphanParentView(sampleReply, state.history)
      head = element('div', { class: 'ttc-thread-head ttc-orphan-head' }, [orphanRow, toggle])
      wrapper = element('div', { class: 'ttc-reply-group' }, [head, panel])
      if (dateKey) viewDates.set(wrapper, dateKey)
      else viewDates.delete(wrapper)
      state.list.appendChild(wrapper)
      syncDateMarker(wrapper, adjacentDatedRow(wrapper, -1))
    }
    const drawer = {
      key, wrapper, head, toggle, panel, list: replyList, orphanRow,
      group: parentRecord ? null : wrapper, parentRecord: parentRecord || null,
      open: false, replies: new Set(), anchors: new Set(), lastReply: null,
    }
    rowAnchorKeys.set(wrapper, parentRecord ? `msg:${parentRecord.storageId}` : `drawer:${key}`)
    setDrawerOpen(drawer, state.openReplyThreads.has(key))
    toggle.addEventListener('click', () => {
      const list = state.list
      const canMeasure = typeof list?.getBoundingClientRect === 'function' && typeof head.getBoundingClientRect === 'function'
      const before = canMeasure ? head.getBoundingClientRect().top - list.getBoundingClientRect().top : 0
      const next = !drawer.open
      if (next) state.openReplyThreads.add(key)
      else state.openReplyThreads.delete(key)
      setDrawerOpen(drawer, next)
      if (canMeasure) {
        const delta = head.getBoundingClientRect().top - list.getBoundingClientRect().top - before
        if (Math.abs(delta) > 0.5) list.scrollTop += delta
      }
      if (mounted === state && Number.isFinite(list.scrollHeight) && Number.isFinite(list.clientHeight) && list.clientHeight > 0) {
        const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40
        if (next && !nearBottom) {
          cancelListFollow(state)
          state.history.follow = false
          state.latest.hidden = false
        } else if (!next && nearBottom && state.history.follow) {
          state.followScrollTop = list.scrollTop
        }
      }
    })
    panel.addEventListener('beforematch', () => {
      state.openReplyThreads.add(key)
      setDrawerOpen(drawer, true)
      if (mounted === state) {
        cancelListFollow(state)
        state.history.follow = false
        state.latest.hidden = false
      }
    })
    state.replyDrawers.set(key, drawer)
    return drawer
  }
  const removeDrawer = (state, drawer, unwrapParent = true) => {
    if (drawer.group) {
      const nextDated = adjacentDatedRow(drawer.wrapper, 1)
      drawer.wrapper.remove()
      if (nextDated?.parentElement === state.list) syncDateMarker(nextDated, adjacentDatedRow(nextDated, -1))
    } else {
      const parentView = drawer.parentRecord?.renderedView
      parentView?.classList.remove('ttc-has-replies')
      drawer.parentRecord?.view?.classList.remove('ttc-has-replies')
      if (unwrapParent && parentView && parentView.parentElement === drawer.head && drawer.wrapper.parentElement === state.list) {
        drawer.wrapper.replaceWith(parentView)
        const parentDateKey = getRecordDateKey(drawer.parentRecord, state.history)
        if (parentDateKey) viewDates.set(parentView, parentDateKey)
        else viewDates.delete(parentView)
        syncDateMarker(parentView, adjacentDatedRow(parentView, -1))
        const nextDated = adjacentDatedRow(parentView, 1)
        if (nextDated?.parentElement === state.list) syncDateMarker(nextDated, parentView)
      } else {
        const nextDated = adjacentDatedRow(drawer.wrapper, 1)
        drawer.wrapper.remove()
        if (nextDated?.parentElement === state.list) syncDateMarker(nextDated, adjacentDatedRow(nextDated, -1))
      }
    }
    state.replyDrawers?.delete(drawer.key)
  }
  const detachFromDrawer = (state, record) => {
    if (!record.replyThreadKey) return
    const drawer = state.replyDrawers?.get(record.replyThreadKey)
    record.replyThreadKey = ''
    if (!drawer) return
    drawer.replies.delete(record)
    if (drawer.lastReply === record) {
      drawer.lastReply = null
      for (const item of drawer.replies) {
        if (!drawer.lastReply || compareRecords(item, drawer.lastReply) > 0) drawer.lastReply = item
      }
    }
    if (drawer.replies.size > 0 || drawer.anchors.size > 0) updateDrawerSummary(state, drawer)
    else removeDrawer(state, drawer)
  }
  const detachOrphanAnchor = (state, record) => {
    if (!record.orphanParentKey) return
    const drawer = state.replyDrawers?.get(record.orphanParentKey)
    record.orphanParentKey = ''
    if (!drawer) return
    drawer.anchors.delete(record)
    if (drawer.replies.size === 0 && drawer.anchors.size === 0) removeDrawer(state, drawer)
  }
  const unregisterTargetReplyRef = (state, record) => {
    const prevId = record.targetReplyRefId
    if (!prevId) return
    record.targetReplyRefId = ''
    const refs = state.targetReplyRefs?.get(prevId)
    if (!refs) return
    refs.delete(record)
    if (!refs.size) state.targetReplyRefs.delete(prevId)
  }
  const registerTargetReplyRef = (state, record, parentId) => {
    if (!parentId) { unregisterTargetReplyRef(state, record); return }
    if (record.targetReplyRefId === parentId && state.targetReplyRefs?.get(parentId)?.has(record)) return
    unregisterTargetReplyRef(state, record)
    state.targetReplyRefs ||= new Map()
    let refs = state.targetReplyRefs.get(parentId)
    if (!refs) {
      refs = new Set()
      state.targetReplyRefs.set(parentId, refs)
    }
    refs.add(record)
    record.targetReplyRefId = parentId
  }
  const clearTargetReplyRefs = state => {
    if (!state.targetReplyRefs) return
    for (const refs of state.targetReplyRefs.values()) {
      for (const record of refs) record.targetReplyRefId = ''
    }
    state.targetReplyRefs.clear()
  }
  const clearReplyDrawers = state => {
    for (const drawer of [...(state.replyDrawers?.values() || [])]) {
      for (const record of drawer.replies) record.replyThreadKey = ''
      for (const record of drawer.anchors) record.orphanParentKey = ''
      removeDrawer(state, drawer, false)
    }
    state.replyDrawers?.clear()
    clearTargetReplyRefs(state)
  }
  const collapseReplyDrawers = state => {
    state.openReplyThreads?.clear()
    for (const drawer of state.replyDrawers?.values() || []) {
      if (drawer.replies.size > 0) setDrawerOpen(drawer, false)
    }
  }

  const resolveAnchorNode = (state, key) => {
    if (!key || !state?.list) return null
    if (key.startsWith('msg:')) {
      const record = state.history?.byStorageId?.get(key.slice(4))
      if (!record?.retained || !record.visible || !record.renderedView) return null
      if (record.renderedView.parentElement === state.list) return record.renderedView
      const thread = record.renderedView.closest?.('.ttc-thread')
      return thread?.parentElement === state.list ? thread : null
    }
    if (key.startsWith('drawer:')) {
      const drawer = state.replyDrawers?.get(key.slice(7))
      return drawer?.wrapper?.parentElement === state.list ? drawer.wrapper : null
    }
    return null
  }
  const captureViewportAnchor = state => {
    const list = state?.list
    if (!list || state.panel?.hidden) return null
    const children = list.children
    if (!children.length || typeof list.getBoundingClientRect !== 'function' ||
      typeof children[0]?.getBoundingClientRect !== 'function') {
      return { key: '', offset: 0, top: list.scrollTop, scrollHeight: list.scrollHeight }
    }
    const listTop = list.getBoundingClientRect().top
    let low = 0
    let high = children.length
    while (low < high) {
      const mid = (low + high) >> 1
      const child = children[mid]
      if (!child.hidden && child.getBoundingClientRect().bottom > listTop) high = mid
      else low = mid + 1
    }
    let anchor = children[low]
    while (anchor && (anchor.hidden || anchor.getBoundingClientRect().bottom <= listTop)) anchor = children[++low]
    if (!anchor) {
      for (let i = 0; i < children.length; i++) {
        const candidate = children[i]
        if (!candidate.hidden && candidate.getBoundingClientRect().bottom > listTop) { anchor = candidate; break }
      }
    }
    return {
      key: anchor ? rowAnchorKeys.get(anchor) || '' : '',
      offset: anchor ? anchor.getBoundingClientRect().top - listTop : 0,
      top: list.scrollTop,
      scrollHeight: list.scrollHeight,
    }
  }
  const restoreViewportAnchor = (state, anchor) => {
    const list = state?.list
    if (!list || !anchor) return
    const node = anchor.key ? resolveAnchorNode(state, anchor.key) : null
    if (node && typeof list.getBoundingClientRect === 'function' && typeof node.getBoundingClientRect === 'function') {
      const delta = node.getBoundingClientRect().top - list.getBoundingClientRect().top - anchor.offset
      if (Math.abs(delta) > 0.5) list.scrollTop += delta
    } else {
      const deltaH = Number.isFinite(list.scrollHeight) && Number.isFinite(anchor.scrollHeight)
        ? list.scrollHeight - anchor.scrollHeight
        : 0
      list.scrollTop = Math.max(0, anchor.top + (deltaH > 0 ? deltaH : 0))
    }
  }

  const isOutOfOrder = (state, record) => {
    if (hasVodOffset(record) && Number.isFinite(state.mountedTailOffset)) {
      return record.vodOffset < state.mountedTailOffset ||
        (record.vodOffset === state.mountedTailOffset && Boolean(state.mountedTailOrder && record.order <= state.mountedTailOrder))
    }
    return Boolean(state.mountedTailOrder && record.order <= state.mountedTailOrder)
  }
  const noteMountedTail = (state, record) => {
    if (hasVodOffset(record)) {
      if (!Number.isFinite(state.mountedTailOffset) || record.vodOffset > state.mountedTailOffset) {
        state.mountedTailOffset = record.vodOffset
        state.mountedTailOrder = record.order
      } else if (record.vodOffset === state.mountedTailOffset && (!state.mountedTailOrder || record.order > state.mountedTailOrder)) {
        state.mountedTailOrder = record.order
      }
      return
    }
    if (!state.mountedTailOrder || record.order > state.mountedTailOrder) state.mountedTailOrder = record.order
  }

  const renderMessages = (state, rebuild = false, preservedAnchor = null) => {
    cancelMessageRender(state)
    cancelListFollow(state)
    const { history, list, empty, latest } = state
    const query = normalizeSearch(history.search)
    if (query) { renderMessageSearch(state, query, preservedAnchor); return }
    if (state.inSearchMode) releaseMessageViews(state)
    empty.textContent = '尚無符合條件的發言。新增目標帳號後開始收集。'
    state.replyDrawers ||= new Map()
    state.openReplyThreads ||= new Set()
    state.targetReplyRefs ||= new Map()
    const filterKey = JSON.stringify({ ...history.settings, watchUsers: undefined, watchSound: undefined, watchDesktopNotify: undefined })
    const contextChanged = state.renderedHistory !== history || state.filterKey !== filterKey
    if (contextChanged) state.renderLimit = RENDER_BATCH_SIZE
    state.renderLimit = Math.max(RENDER_BATCH_SIZE, state.renderLimit || RENDER_BATCH_SIZE)
    const full = rebuild || contextChanged
    const anchor = preservedAnchor || (!history.follow ? captureViewportAnchor(state) : null)
    let renderRecords
    if (full) {
      state.mountedTailOrder = 0
      state.mountedTailOffset = null
      clearReplyDrawers(state)
      if (list.children.length) {
        state.messageResizeObserver?.disconnect()
        list.replaceChildren()
      }
      const matching = []
      for (const record of history.messages) {
        record.renderedView = null
        record.visible = false
        record.replyThreadKey = ''
        record.orphanParentKey = ''
        record.targetReplyRefId = ''
        if (record._hasView !== false) record.view?.classList?.remove('ttc-has-replies')
        if (matchesFilter(record, history.settings)) matching.push(record)
      }
      const start = Math.max(0, matching.length - state.renderLimit)
      renderRecords = start > 0 ? matching.slice(start) : matching
      const shownSet = new Set(renderRecords)
      for (const record of history.messages) {
        if (!shownSet.has(record)) dehydrateRecord(record, history)
      }
      state.totalVisibleCount = matching.length
      state.renderedCount = renderRecords.length
      state.visibleCount = matching.length
      state.hasOlderMessages = start > 0
      state.windowStartRecord = renderRecords[0] || null
    } else {
      renderRecords = history.dirty
      state.totalVisibleCount = Number.isFinite(state.totalVisibleCount) ? state.totalVisibleCount : 0
      state.renderedCount = Number.isFinite(state.renderedCount) ? state.renderedCount : 0
    }
    let needsReorder = false
    for (const record of history.removed) {
      const wasVisible = Boolean(record.renderedView?.parentElement && record.visible)
      const threadId = record.id || record.storageId
      const existingDrawer = !full && threadId ? state.replyDrawers.get(`id:${threadId}`) : null
      if (record.renderedView) state.messageResizeObserver?.unobserve(record.renderedView)
      if (!full) {
        if (wasVisible) {
          state.renderedCount = Math.max(0, state.renderedCount - 1)
          state.totalVisibleCount = Math.max(0, state.totalVisibleCount - 1)
        } else if (matchesFilter(record, history.settings)) {
          state.totalVisibleCount = Math.max(0, state.totalVisibleCount - 1)
        }
      }
      record.renderedView?.remove()
      if (record.replyThreadKey) detachFromDrawer(state, record)
      else if (threadId && (existingDrawer || state.targetReplyRefs.get(threadId)?.size)) needsReorder = true
      if (record.orphanParentKey) detachOrphanAnchor(state, record)
      unregisterTargetReplyRef(state, record)
      record.renderedView = null
      record.visible = false
      record.replyThreadKey = ''
      record.orphanParentKey = ''
      record.targetReplyRefId = ''
    }
    history.removed.clear()
    if (!full && list.firstChild && viewDates.has(list.firstChild)) syncDateMarker(list.firstChild, null)
    for (const record of renderRecords) {
      const oldView = record.renderedView
      const wasVisible = Boolean(oldView?.parentElement && record.visible)
      const show = full ? true : matchesFilter(record, history.settings)
      if (!full) {
        if (!wasVisible && show && state.hasOlderMessages && state.windowStartRecord && compareRecords(record, state.windowStartRecord) < 0) {
          needsReorder = true
          continue
        }
        const delta = Number(show) - Number(!!wasVisible)
        state.renderedCount = Math.max(0, state.renderedCount + delta)
        state.totalVisibleCount = Math.max(state.renderedCount, state.totalVisibleCount + delta)
        if (delta > 0) state.renderLimit = Math.max(state.renderLimit, state.renderedCount)
        if (show && !state.windowStartRecord) state.windowStartRecord = record
      }
      if (!show) {
        const threadId = record.id || record.storageId
        const existingDrawer = !full && threadId ? state.replyDrawers.get(`id:${threadId}`) : null
        if (oldView) {
          const datedAnchor = oldView.parentElement === list
            ? oldView
            : (existingDrawer && !existingDrawer.group ? existingDrawer.wrapper : null)
          const nextDated = !full && datedAnchor ? adjacentDatedRow(datedAnchor, 1) : null
          state.messageResizeObserver?.unobserve(oldView)
          oldView.remove()
          if (record.replyThreadKey) detachFromDrawer(state, record)
          else if (threadId && (existingDrawer || state.targetReplyRefs.get(threadId)?.size)) needsReorder = true
          if (nextDated?.parentElement === list) syncDateMarker(nextDated, adjacentDatedRow(nextDated, -1))
        }
        if (record.orphanParentKey) detachOrphanAnchor(state, record)
        unregisterTargetReplyRef(state, record)
        record.renderedView = null
        record.visible = false
        record.replyThreadKey = ''
        record.orphanParentKey = ''
        record.targetReplyRefId = ''
        continue
      }
      if (isCollapsedReply(record, history.settings)) {
        const { key, parentRecord } = resolveReplyThread(record, history, history.settings, list)
        if (record.replyThreadKey && record.replyThreadKey !== key) detachFromDrawer(state, record)
        if (!full && record.orphanParentKey) detachOrphanAnchor(state, record)
        unregisterTargetReplyRef(state, record)
        const existed = state.replyDrawers.has(key)
        const drawerDateKey = getRecordDateKey(parentRecord || record, history)
        const drawer = ensureReplyDrawer(state, key, parentRecord, record.reply, record.createdAt, drawerDateKey)
        if (!existed && drawer.group) {
          if (!full && isOutOfOrder(state, record)) needsReorder = true
          noteMountedTail(state, record)
        }
        record.view.hidden = false
        record.view.removeAttribute('data-date')
        if (oldView && oldView !== record.view) {
          state.messageResizeObserver?.unobserve(oldView)
          if (oldView.parentElement === drawer.list) oldView.replaceWith(record.view)
          else oldView.remove()
        }
        if (full || record.view.parentElement !== drawer.list) {
          if (!full && hasVodOffset(record) && drawer.lastReply && compareRecords(record, drawer.lastReply) < 0) {
            needsReorder = true
          }
          drawer.list.appendChild(record.view)
        }
        drawer.replies.add(record)
        if (!drawer.lastReply || compareRecords(record, drawer.lastReply) > 0) drawer.lastReply = record
        updateDrawerSummary(state, drawer)
        record.renderedView = record.view
        record.visible = true
        record.replyThreadKey = key
        state.messageResizeObserver?.observe(record.view)
        continue
      }
      if (!full && record.replyThreadKey) {
        detachFromDrawer(state, record)
        needsReorder = true
      }
      if (record.reply && isReplyToActiveTarget(record.reply, history.settings)) {
        const parentId = record.reply.parentId
        const realParent = parentId ? (history.ids.get(parentId) || history.byStorageId?.get(parentId)) : null
        const hasRealParent = Boolean(realParent?.retained && matchesTarget(realParent, history.settings))
        if (hasRealParent) {
          if (record.orphanParentKey) detachOrphanAnchor(state, record)
          registerTargetReplyRef(state, record, parentId)
        } else {
          unregisterTargetReplyRef(state, record)
          const anchorKey = parentId ? `id:${parentId}` : `quote:${record.reply.parentUser}\n${record.reply.parentText}`
          if (record.orphanParentKey && record.orphanParentKey !== anchorKey) detachOrphanAnchor(state, record)
          const existed = state.replyDrawers.has(anchorKey)
          const anchorDateKey = getRecordDateKey(record, history)
          const anchorDrawer = ensureReplyDrawer(state, anchorKey, null, record.reply, record.createdAt, anchorDateKey)
          if (!full && !existed && isOutOfOrder(state, record)) {
            needsReorder = true
          }
          anchorDrawer.anchors.add(record)
          record.orphanParentKey = anchorKey
          updateDrawerSummary(state, anchorDrawer)
        }
      } else {
        if (record.orphanParentKey) detachOrphanAnchor(state, record)
        unregisterTargetReplyRef(state, record)
      }
      const threadId = record.id || record.storageId
      const existingDrawer = !full && threadId ? state.replyDrawers.get(`id:${threadId}`) : null
      if (existingDrawer && !existingDrawer.group) {
        record.view.hidden = false
        record.view.classList.add('ttc-has-replies')
        record.view.removeAttribute('data-date')
        if (oldView && oldView !== record.view) {
          state.messageResizeObserver?.unobserve(oldView)
          if (oldView.parentElement === existingDrawer.head) oldView.replaceWith(record.view)
          else oldView.remove()
        }
        if (record.view.parentElement !== existingDrawer.head) {
          existingDrawer.head.insertBefore(record.view, existingDrawer.toggle)
        }
        existingDrawer.parentRecord = record
        const drawerDateKey = getRecordDateKey(record, history)
        if (drawerDateKey) viewDates.set(existingDrawer.wrapper, drawerDateKey)
        else viewDates.delete(existingDrawer.wrapper)
        syncDateMarker(existingDrawer.wrapper, adjacentDatedRow(existingDrawer.wrapper, -1))
        record.renderedView = record.view
        record.visible = true
        record.replyThreadKey = ''
        state.messageResizeObserver?.observe(record.view)
        continue
      }
      record.view.hidden = false
      const dateKey = getRecordDateKey(record, history)
      if (dateKey) viewDates.set(record.view, dateKey)
      else viewDates.delete(record.view)
      rowAnchorKeys.set(record.view, `msg:${record.storageId}`)
      if (oldView && oldView !== record.view) {
        state.messageResizeObserver?.unobserve(oldView)
        if (oldView.parentElement === list) oldView.replaceWith(record.view)
        else oldView.remove()
      }
      if (full || record.view.parentElement !== list) {
        if (!full && isOutOfOrder(state, record)) needsReorder = true
        list.appendChild(record.view)
      }
      if (existingDrawer?.group) needsReorder = true
      syncDateMarker(record.view, adjacentDatedRow(record.view, -1))
      if (!full) {
        const nextDated = adjacentDatedRow(record.view, 1)
        if (nextDated?.parentElement === list) syncDateMarker(nextDated, record.view)
      }
      noteMountedTail(state, record)
      record.renderedView = record.view
      record.visible = true
      record.replyThreadKey = ''
      state.messageResizeObserver?.observe(record.view)
    }
    history.dirty.clear()
    state.renderedHistory = history
    state.filterKey = filterKey
    if (!full) {
      state.visibleCount = state.totalVisibleCount
      state.hasOlderMessages = state.renderedCount < state.totalVisibleCount
    }
    if (needsReorder) { renderMessages(state, true, anchor); return }
    empty.hidden = state.totalVisibleCount > 0
    syncCountDisplay(state, `${state.totalVisibleCount} 則`)
    // All row writes finish before the one layout read needed for following.
    if (history.follow) {
      list.scrollTop = list.scrollHeight
      state.followScrollTop = list.scrollTop
      state.locationPinned = false
    } else if (anchor) {
      state.restoringScroll = true
      restoreViewportAnchor(state, anchor)
      state.restoringScroll = false
      state.locationPinned = true
    }
    latest.hidden = history.follow
  }

  const loadOlderMessages = state => {
    if (!state?.hasOlderMessages || !state.history?.enabled || state.panel?.hidden || state.loadingOlder) return false
    state.loadingOlder = true
    try {
      const anchor = captureViewportAnchor(state)
      state.history.follow = false
      state.latest.hidden = false
      if (state.inSearchMode) {
        state.searchRenderLimit = Math.min(
          state.totalVisibleCount || Number.MAX_SAFE_INTEGER,
          Math.max(RENDER_BATCH_SIZE, state.searchRenderLimit || RENDER_BATCH_SIZE) + RENDER_BATCH_SIZE
        )
      } else {
        state.renderLimit = Math.min(
          state.totalVisibleCount || Number.MAX_SAFE_INTEGER,
          Math.max(RENDER_BATCH_SIZE, state.renderLimit || RENDER_BATCH_SIZE) + RENDER_BATCH_SIZE
        )
      }
      renderMessages(state, true, anchor)
      return true
    } finally {
      state.loadingOlder = false
    }
  }

  const scheduleMessageRender = state => {
    if (!state.history.enabled || document.hidden || state.renderFrame) return
    cancelListFollow(state)
    state.renderFrame = requestAnimationFrame(() => {
      state.renderFrame = 0
      if (mounted === state && state.history.enabled && !document.hidden) renderMessages(state)
    })
  }

  const releaseMessageViews = state => {
    state.messageResizeObserver?.disconnect()
    cancelListFollow(state)
    cancelMessageRender(state)
    clearReplyDrawers(state)
    for (const record of new Set([...state.history.messages, ...state.history.removed, ...(state.searchShown || [])])) {
      record.renderedView?.remove()
      record.renderedView = null
      record.visible = false
      record.replyThreadKey = ''
      record.orphanParentKey = ''
      record.targetReplyRefId = ''
      if (record._hasView !== false) record.view?.classList?.remove('ttc-has-replies')
      if (!state.history.enabled) dehydrateRecord(record, state.history)
    }
    state.targetReplyRefs?.clear()
    state.inSearchMode = false
    state.searchShown = null
    state.searchQuery = ''
    state.searchRenderLimit = RENDER_BATCH_SIZE
    state.hasOlderMessages = false
    state.renderedCount = 0
    state.totalVisibleCount = 0
    state.windowStartRecord = null
    state.renderedHistory = null
    state.mountedTailOrder = 0
    state.mountedTailOffset = null
    state.history.removed.clear()
  }

  const handleMessageVisibility = () => {
    if (!mounted) return
    if (document.hidden) { cancelMessageRender(mounted); cancelListFollow(mounted) }
    else {
      if (mounted.history.dirty.size || mounted.history.removed.size || mounted.history.search) scheduleMessageRender(mounted)
      scheduleListFollow(mounted)
    }
  }

  let panelFramePending = false
  const TOOLTIP_TEXT = '聊天室篩選'
  const TOOLTIP_GAP = 11
  const TOOLTIP_HOVER_GRACE = 100
  let nextTooltipId = 0
  let openTooltipState = null
  let tooltipDismissBound = false
  let watchAudioContext = null
  let watchAudioSuspendTimer = 0

  const clamp = (value, min, max) => Math.min(max, Math.max(min, value))

  const bindTooltipDismiss = () => {
    if (tooltipDismissBound) return
    tooltipDismissBound = true
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && openTooltipState) hideTooltip(openTooltipState)
    })
  }

  const clearWatchAudioSuspendTimer = () => {
    if (!watchAudioSuspendTimer) return
    clearTimeout(watchAudioSuspendTimer)
    watchAudioSuspendTimer = 0
  }

  const scheduleWatchAudioSuspend = ctx => {
    clearWatchAudioSuspendTimer()
    if (!ctx || typeof ctx.suspend !== 'function') return
    watchAudioSuspendTimer = setTimeout(() => {
      watchAudioSuspendTimer = 0
      if (watchAudioContext === ctx && ctx.state === 'running') {
        Promise.resolve(ctx.suspend()).catch(() => {})
      }
    }, 1500)
  }

  const scheduleWatchChime = ctx => {
    if (!ctx || typeof ctx.createOscillator !== 'function' || typeof ctx.createGain !== 'function') return
    const now = Number.isFinite(ctx.currentTime) ? ctx.currentTime : 0
    for (const [offset, freq, duration] of [[0, 1046.5, 0.14], [0.11, 1318.5, 0.14], [0.22, 1568.0, 0.30]]) {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'triangle'
      if (osc.frequency?.setValueAtTime) osc.frequency.setValueAtTime(freq, now + offset)
      else if (osc.frequency) osc.frequency.value = freq
      gain.gain?.setValueAtTime?.(0.0001, now + offset)
      gain.gain?.exponentialRampToValueAtTime?.(0.26, now + offset + 0.015)
      gain.gain?.exponentialRampToValueAtTime?.(0.0001, now + offset + duration)
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start(now + offset)
      osc.stop(now + offset + duration + 0.01)
    }
    scheduleWatchAudioSuspend(ctx)
  }

  const playCommunityWatchSound = ({ force = false } = {}) => {
    if (!force && (mounted?.history?.settings || globalSettings)?.watchSound === false) return false
    try {
      clearWatchAudioSuspendTimer()
      const AudioCtx = (typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext)) ||
        (typeof globalThis !== 'undefined' && (globalThis.AudioContext || globalThis.webkitAudioContext)) || null
      if (typeof AudioCtx !== 'function') return false
      if (!watchAudioContext || watchAudioContext.state === 'closed') watchAudioContext = new AudioCtx()
      const ctx = watchAudioContext
      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        const triggeredAt = Date.now()
        Promise.resolve(ctx.resume()).then(() => {
          if (ctx.state === 'running' && Date.now() - triggeredAt < 1500) scheduleWatchChime(ctx)
        }).catch(() => {})
        return true
      }
      if (!ctx.state || ctx.state === 'running') {
        scheduleWatchChime(ctx)
        return true
      }
      return false
    } catch (_) {
      return false
    }
  }

  const getCommunityWatchState = channel => {
    if (!channel || channel.startsWith('vod:')) return null
    let watchState = communityWatchStates.get(channel)
    if (!watchState) {
      watchState = {
        channel,
        moderators: new Set(),
        vips: new Set(),
        ircOnline: new Set(),
        chatSeen: new Map(),
        online: [],
        notifiedOnline: new Set(),
        lastCheckedAt: 0,
        lastError: '',
        needsIntegrity: false,
        lastIntegrityRetryAt: 0,
        inflight: null,
      }
    } else {
      communityWatchStates.delete(channel)
    }
    communityWatchStates.set(channel, watchState)
    if (communityWatchStates.size > MAX_CHANNELS * 2) {
      communityWatchStates.delete(communityWatchStates.keys().next().value)
    }
    return watchState
  }

  const WATCH_ROLE_RANK = { LIVE: 1, VIP: 2, MOD: 3 }
  const formatWatchRoleLabel = role => (role === 'LIVE' ? '在線' : String(role || ''))
  const formatWatchSourceLabel = source => (source === 'chat' ? '發言' : (source === 'irc' ? 'IRC 進房' : (source === 'chatters' ? '社群名單' : '')))
  const formatWatchNoticeItem = item => {
    const src = formatWatchSourceLabel(item.source)
    const base = `${formatWatchRoleLabel(item.role)} ${item.login}`
    return src ? `${base}（${src}）` : base
  }

  const recomputeWatchMatches = (watchState, settings) => {
    if (!watchState) return []
    const watchSet = getLoginSet(settings?.watchUsers)
    const now = Date.now()
    for (const login of [...watchState.notifiedOnline]) {
      if (!watchSet.has(login)) watchState.notifiedOnline.delete(login)
    }
    for (const [login, entry] of [...watchState.chatSeen.entries()]) {
      if (!watchSet.has(login) || !entry || now - entry.seenAt > COMMUNITY_CHAT_SEEN_TTL_MS) {
        watchState.chatSeen.delete(login)
      }
    }
    for (const login of [...watchState.ircOnline]) {
      if (!watchSet.has(login)) watchState.ircOnline.delete(login)
    }
    if (!watchSet.size) {
      watchState.online = []
      return watchState.online
    }
    const matches = []
    for (const login of watchSet) {
      const seen = watchState.chatSeen.get(login)
      const isMod = watchState.moderators.has(login)
      const isVip = watchState.vips.has(login)
      const role = isMod || seen?.role === 'MOD'
        ? 'MOD'
        : (isVip || seen?.role === 'VIP'
          ? 'VIP'
          : (watchState.ircOnline.has(login) || Boolean(seen) ? 'LIVE' : ''))
      if (role) {
        const source = seen ? 'chat' : ((isMod || isVip) ? 'chatters' : 'irc')
        matches.push({ login, role, source })
      }
    }
    matches.sort((a, b) => a.login.localeCompare(b.login))
    watchState.online = matches
    return matches
  }

  let triggerWatchButtonPulse = () => {}
  let showWatchToast = () => {}
  let sendWatchDesktopNotification = () => {}

  const notifyNewOnlineUsers = (watchState, state = mounted) => {
    if (!watchState?.online?.length) return false
    const newlyOnline = watchState.online.filter(item => !watchState.notifiedOnline.has(item.login))
    if (!newlyOnline.length) return false
    for (const item of newlyOnline) watchState.notifiedOnline.add(item.login)
    const activeState = state?.history?.channel === watchState.channel ? state : null
    const activeSettings = activeState?.history?.settings || globalSettings
    if (activeState) {
      activeState.watchBannerDismissed = false
      triggerWatchButtonPulse(activeState)
      showWatchToast(activeState, newlyOnline)
    }
    if (activeSettings?.watchSound !== false) playCommunityWatchSound()
    if (activeSettings?.watchDesktopNotify === true) {
      sendWatchDesktopNotification(watchState.channel, newlyOnline, activeSettings)
    }
    return true
  }

  const fetchChannelModVip = channel => {
    const watchState = getCommunityWatchState(channel)
    if (!watchState || typeof fetch !== 'function') return Promise.resolve(null)
    if (watchState.inflight) return watchState.inflight
    const request = (async () => {
      const headers = buildCommunityGqlHeaders()
      try {
        const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(GQL_TIMEOUT_MS)
          : undefined
        internalGqlFetchDepth++
        let response
        try {
          response = await fetch(GQL_URL, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              query: COMMUNITY_WATCH_QUERY,
              variables: { login: channel },
            }),
            ...(signal ? { signal } : {}),
          })
        } finally {
          internalGqlFetchDepth--
        }
        if (!response?.ok) throw new Error(`HTTP ${response?.status}`)
        const payload = await response.json()
        const errors = Array.isArray(payload?.errors) ? payload.errors : []
        const integrityFailed = errors.some(err =>
          err?.extensions?.code === 'IntegrityCheckFailed' || /integrity/i.test(String(err?.message || ''))
        )
        if (integrityFailed) {
          watchState.lastError = 'integrity'
          watchState.needsIntegrity = true
          if (headers['Client-Integrity']) {
            gqlSessionHeaders.integrity = ''
            gqlSessionHeaders.integrityExpiresAt = 0
          }
          return null
        }
        const chatters = payload?.data?.channel?.chatters
        if (!chatters || typeof chatters !== 'object') {
          watchState.lastError = 'error'
          return null
        }
        const nextMods = new Set()
        for (const entry of Array.isArray(chatters.moderators) ? chatters.moderators : []) {
          const login = normalizeLogin(entry?.login)
          if (login) nextMods.add(login)
        }
        const nextVips = new Set()
        for (const entry of Array.isArray(chatters.vips) ? chatters.vips : []) {
          const login = normalizeLogin(entry?.login)
          if (login) nextVips.add(login)
        }
        watchState.moderators = nextMods
        watchState.vips = nextVips
        watchState.lastCheckedAt = Date.now()
        watchState.lastError = ''
        watchState.needsIntegrity = false
        const activeSettings = mounted?.history?.channel === channel ? mounted.history.settings : globalSettings
        recomputeWatchMatches(watchState, activeSettings)
        if (mounted?.history?.channel === channel) notifyNewOnlineUsers(watchState)
        return watchState
      } catch (_) {
        watchState.lastError = 'error'
        return null
      } finally {
        watchState.inflight = null
        if (mounted?.history?.channel === channel) {
          renderCommunityWatchBadge(mounted)
          if (mounted.targetMode === 'watch') renderTargets(mounted)
        }
      }
    })()
    watchState.inflight = request
    if (mounted?.history?.channel === channel) renderWatchMeta(mounted)
    return request
  }

  const stopCommunityWatchTimer = state => {
    if (!state?.communityPollTimer) return
    clearTimeout(state.communityPollTimer)
    state.communityPollTimer = 0
  }

  const scheduleCommunityPoll = (state, delay = COMMUNITY_POLL_INTERVAL_MS) => {
    stopCommunityWatchTimer(state)
    const channel = state?.history?.channel
    if (!state || mounted !== state || !channel || channel.startsWith('vod:') || document.hidden) return
    if (!(state.history.settings?.watchUsers?.length > 0)) return
    state.communityPollTimer = setTimeout(() => {
      state.communityPollTimer = 0
      if (mounted !== state || state.history.channel !== channel || document.hidden) return
      if (!(state.history.settings?.watchUsers?.length > 0)) return
      pollCommunityWatch(state)
    }, Math.max(1000, delay))
  }

  const pollCommunityWatch = async state => {
    const channel = state?.history?.channel
    if (!state || mounted !== state || !channel || channel.startsWith('vod:')) return null
    if (!(state.history.settings?.watchUsers?.length > 0)) return null
    stopCommunityWatchTimer(state)
    try {
      return await fetchChannelModVip(channel)
    } finally {
      if (mounted === state && state.history.channel === channel && !document.hidden &&
        state.history.settings?.watchUsers?.length > 0) {
        scheduleCommunityPoll(state, COMMUNITY_POLL_INTERVAL_MS)
      }
    }
  }

  notifyCommunityIntegrityReady = () => {
    if (!mounted || document.hidden) return
    const channel = mounted.history?.channel
    if (!channel || channel.startsWith('vod:') || !(mounted.history.settings?.watchUsers?.length > 0)) return
    const watchState = communityWatchStates.get(channel)
    if (!watchState?.needsIntegrity || watchState.inflight) return
    const now = Date.now()
    if (now - watchState.lastIntegrityRetryAt < COMMUNITY_RETRY_COOLDOWN_MS) return
    watchState.lastIntegrityRetryAt = now
    pollCommunityWatch(mounted)
  }

  const getWatchOnlineList = state => {
    const channel = state?.history?.channel || ''
    if (!channel || channel.startsWith('vod:')) return []
    const watchUsers = state.history?.settings?.watchUsers || []
    if (!watchUsers.length) return []
    return communityWatchStates.get(channel)?.online || []
  }

  const getToggleTooltipText = state => {
    const online = getWatchOnlineList(state)
    if (!online.length) return TOOLTIP_TEXT
    return `${TOOLTIP_TEXT}｜在線：${online.map(item => `${formatWatchRoleLabel(item.role)} ${item.login}`).join('、')}`
  }

  const renderWatchMeta = state => {
    const panel = state?.panel
    if (!panel) return
    const meta = $('.ttc-watch-meta', panel)
    const refreshBtn = $('.ttc-watch-refresh', panel)
    const channel = state.history?.channel || ''
    const watchState = !channel.startsWith('vod:') ? communityWatchStates.get(channel) : null
    if (meta) {
      const timeLabel = watchState?.lastCheckedAt ? `上次檢查 ${formatClockTime(watchState.lastCheckedAt)}` : '尚未完成檢查'
      const errorLabel = watchState?.lastError === 'integrity'
        ? '（等待 Twitch 驗證）'
        : (watchState?.lastError === 'error' ? '（查詢失敗）' : '')
      meta.textContent = `${timeLabel}${errorLabel}`
    }
    if (refreshBtn) {
      const busy = Boolean(watchState?.inflight)
      refreshBtn.setAttribute('aria-disabled', String(busy))
      refreshBtn.textContent = busy ? '檢查中…' : '立即檢查'
    }
  }

  let watchTitleObserver = null

  const clearWatchPulseTimer = state => {
    if (!state?.watchPulseTimer) return
    clearTimeout(state.watchPulseTimer)
    state.watchPulseTimer = 0
  }

  triggerWatchButtonPulse = state => {
    if (!state?.button) return
    clearWatchPulseTimer(state)
    state.button.setAttribute('data-watch-pulse', 'true')
    state.watchPulseTimer = setTimeout(() => {
      state.watchPulseTimer = 0
      state.button?.removeAttribute('data-watch-pulse')
    }, WATCH_PULSE_DURATION_MS)
  }

  const syncWatchDocumentTitle = state => {
    if (typeof document === 'undefined' || typeof document.title !== 'string') return
    const online = state ? getWatchOnlineList(state) : []
    const currentTitle = document.title
    const baseTitle = currentTitle.replace(WATCH_TITLE_PREFIX_RE, '')
    if (!state || !online.length) {
      watchTitleObserver?.disconnect()
      watchTitleObserver = null
      if (currentTitle !== baseTitle) document.title = baseTitle
      return
    }
    const nextTitle = `🟢(${online.length}) ${baseTitle}`
    if (currentTitle !== nextTitle) document.title = nextTitle
    const titleEl = $('title', document.head || document)
    if (titleEl && !watchTitleObserver && typeof MutationObserver === 'function') {
      watchTitleObserver = new MutationObserver(() => {
        if (mounted) syncWatchDocumentTitle(mounted)
      })
      watchTitleObserver.observe(titleEl, { childList: true, characterData: true, subtree: true })
    }
  }

  sendWatchDesktopNotification = (channel, newlyOnline, settings) => {
    if (settings?.watchDesktopNotify !== true || !channel || !newlyOnline?.length) return false
    const NotificationCtor = (typeof window !== 'undefined' && window.Notification) ||
      (typeof globalThis !== 'undefined' && globalThis.Notification) || null
    if (typeof NotificationCtor !== 'function' || NotificationCtor.permission !== 'granted') return false
    try {
      const body = newlyOnline.map(formatWatchNoticeItem).join('、')
      const note = new NotificationCtor(`Twitch 監控上線（${channel}）`, {
        body,
        tag: `ttc-watch-${channel}`,
      })
      note.onclick = () => {
        try { window.focus?.() } catch (_) {}
        try { note.close?.() } catch (_) {}
      }
      return true
    } catch (_) {
      return false
    }
  }

  const openFilterForWatchUser = (state, login = '') => {
    if (!state?.history) return
    if (login) {
      state.history.search = login
      if (state.messageSearch) state.messageSearch.value = login
      state.readerScrollIntent = false
      state.history.follow = true
    }
    if (!state.history.enabled) setEnabled(state, true)
    else if (login) renderMessages(state, true)
    renderCommunityWatchBadge(state)
  }

  const ensureWatchBanner = state => {
    if (!state?.host) return null
    if (state.watchBanner) return state.watchBanner
    const closeBtn = element('button', {
      type: 'button',
      class: 'ttc-watch-banner-close',
      'aria-label': '暫時隱藏在線列',
      title: '暫時隱藏直到下次有人上線',
    }, ['×'])
    closeBtn.addEventListener('click', () => {
      state.watchBannerDismissed = true
      renderWatchBanner(state)
    })
    const banner = element('div', {
      class: 'ttc-watch-banner',
      role: 'region',
      'aria-label': '社群監控在線狀態',
      hidden: '',
    }, [
      element('span', { class: 'ttc-watch-dot', 'aria-hidden': 'true' }),
      element('span', { class: 'ttc-watch-banner-label' }, ['監控在線']),
      element('div', { class: 'ttc-watch-banner-list' }),
      closeBtn,
    ])
    state.watchBanner = banner
    state.watchBannerList = $('.ttc-watch-banner-list', banner)
    state.host.appendChild(banner)
    return banner
  }

  const renderWatchBanner = state => {
    if (!state?.history) return
    const online = getWatchOnlineList(state)
    const show = Boolean(
      !state.history.channel.startsWith('vod:') &&
      online.length > 0 &&
      !state.history.enabled &&
      !state.watchBannerDismissed
    )
    if (!show) {
      if (state.watchBanner) {
        state.watchBanner.hidden = true
        state.watchBannerList?.replaceChildren()
      }
      return
    }
    const banner = ensureWatchBanner(state)
    if (!banner || !state.watchBannerList) return
    state.watchBannerList.replaceChildren()
    for (const item of online) {
      const chip = element('button', {
        type: 'button',
        class: 'ttc-watch-chip',
        title: `開啟篩選並搜尋 ${item.login}（${formatWatchSourceLabel(item.source) || formatWatchRoleLabel(item.role)}）`,
      }, [
        element('span', { class: 'ttc-watch-role', 'data-role': item.role.toLowerCase() }, [formatWatchRoleLabel(item.role)]),
        element('span', { class: 'ttc-watch-name' }, [item.login]),
      ])
      chip.addEventListener('click', () => openFilterForWatchUser(state, item.login))
      state.watchBannerList.appendChild(chip)
    }
    banner.hidden = false
  }

  const ensureWatchToastRegion = state => {
    if (state.watchToastRegion?.isConnected) return state.watchToastRegion
    const live = element('div', { class: 'ttc-visually-hidden ttc-watch-live', 'aria-live': 'polite' })
    const region = element('div', {
      class: 'ttc-watch-toast-region',
      role: 'region',
      'aria-label': '社群監控通知',
    }, [live])
    ;(document.body || document.documentElement)?.appendChild(region)
    state.watchToastRegion = region
    state.watchLiveRegion = live
    return region
  }

  const positionWatchToast = (state, toast = state?.watchToast) => {
    if (!toast) return
    const rect = state.host?.getBoundingClientRect?.() || state.header?.getBoundingClientRect?.()
    if (rect && rect.width > 0) {
      const viewportWidth = typeof window !== 'undefined' && Number.isFinite(window.innerWidth)
        ? window.innerWidth : (document.documentElement?.clientWidth || 0)
      const viewportHeight = typeof window !== 'undefined' && Number.isFinite(window.innerHeight)
        ? window.innerHeight : (document.documentElement?.clientHeight || 0)
      const right = viewportWidth > 0 ? Math.max(8, Math.round(viewportWidth - rect.right + 8)) : 12
      const top = Math.max(8, Math.round(rect.top + 8))
      toast.style.top = viewportHeight > 0 ? `${Math.min(top, Math.max(8, viewportHeight - 64))}px` : `${top}px`
      toast.style.right = `${right}px`
      toast.style.maxWidth = `${Math.max(200, Math.floor(rect.width - 16))}px`
    } else {
      toast.style.top = '56px'
      toast.style.right = '16px'
      toast.style.maxWidth = ''
    }
  }

  const clearWatchToastTimer = state => {
    if (!state?.watchToastTimer) return
    clearTimeout(state.watchToastTimer)
    state.watchToastTimer = 0
  }

  const dismissWatchToast = (state, { restoreFocus = false } = {}) => {
    if (!state) return
    clearWatchToastTimer(state)
    const toast = state.watchToast
    if (!toast) return
    const focusedInside = Boolean(typeof document !== 'undefined' && document.activeElement && toast.contains?.(document.activeElement))
    state.watchToast = null
    try { toast.hidePopover?.() } catch (_) {}
    toast.remove()
    if (restoreFocus && focusedInside) {
      const target = state.watchToastPrevFocus && state.watchToastPrevFocus.isConnected
        ? state.watchToastPrevFocus
        : state.button
      try { target?.focus?.() } catch (_) {}
    }
    state.watchToastPrevFocus = null
  }

  const scheduleWatchToastDismiss = state => {
    clearWatchToastTimer(state)
    if (!state?.watchToast || state.watchToastPaused) return
    state.watchToastTimer = setTimeout(() => {
      state.watchToastTimer = 0
      dismissWatchToast(state)
    }, WATCH_TOAST_DURATION_MS)
  }

  showWatchToast = (state, newlyOnline) => {
    if (!state?.history || state.history.channel.startsWith('vod:') || !newlyOnline?.length) return
    dismissWatchToast(state)
    const region = ensureWatchToastRegion(state)
    if (!region) return
    const itemsText = newlyOnline.slice(0, 3).map(formatWatchNoticeItem).join('、')
    const suffix = newlyOnline.length > 3 ? ` 等 ${newlyOnline.length} 人` : ''
    const visibleText = `監控上線：${itemsText}${suffix}`
    const viewBtn = element('button', {
      type: 'button',
      class: 'ttc-watch-toast-action',
    }, ['查看'])
    viewBtn.addEventListener('click', () => {
      const targetLogin = newlyOnline.length === 1 ? newlyOnline[0].login : ''
      dismissWatchToast(state)
      openFilterForWatchUser(state, targetLogin)
    })
    const closeBtn = element('button', {
      type: 'button',
      class: 'ttc-watch-toast-close',
      popovertargetaction: 'hide',
      'aria-label': '關閉通知',
    }, ['×'])
    closeBtn.addEventListener('click', () => dismissWatchToast(state, { restoreFocus: true }))
    const toast = element('div', {
      class: 'ttc-watch-toast',
      popover: 'manual',
      'data-visible': 'true',
    }, [
      element('span', { class: 'ttc-watch-dot', 'aria-hidden': 'true' }),
      element('span', { class: 'ttc-watch-toast-text' }, [visibleText]),
      viewBtn,
      closeBtn,
    ])
    state.watchToastPrevFocus = typeof document !== 'undefined' ? (document.activeElement || null) : null
    state.watchToastPaused = false
    state.watchToast = toast
    const pause = () => {
      state.watchToastPaused = true
      clearWatchToastTimer(state)
    }
    const resume = () => {
      if (state.watchToastFocusInside || state.watchToastHover) return
      state.watchToastPaused = false
      scheduleWatchToastDismiss(state)
    }
    toast.addEventListener('mouseenter', () => { state.watchToastHover = true; pause() })
    toast.addEventListener('mouseleave', () => { state.watchToastHover = false; resume() })
    toast.addEventListener('focusin', () => { state.watchToastFocusInside = true; pause() })
    toast.addEventListener('focusout', event => {
      const next = event?.relatedTarget
      if (next && toast.contains?.(next)) return
      state.watchToastFocusInside = false
      resume()
    })
    state.watchToastHover = false
    state.watchToastFocusInside = false
    region.appendChild(toast)
    positionWatchToast(state, toast)
    try { toast.showPopover?.() } catch (_) {}
    if (typeof document.ariaNotify === 'function') {
      try { document.ariaNotify(`${visibleText}，有可用操作`) } catch (_) {}
    } else if (state.watchLiveRegion) {
      state.watchLiveRegion.textContent = visibleText
    }
    scheduleWatchToastDismiss(state)
  }

  const syncWatchBarActive = state => {
    if (!state?.watchBar) return
    const currentSearch = normalizeSearch(state.history?.search)
    for (const chip of state.watchBar.children || []) {
      const login = chip.getAttribute?.('data-watch-login') || ''
      if (login) chip.setAttribute('aria-pressed', String(currentSearch === login))
    }
  }

  const renderCommunityWatchBadge = state => {
    if (!state?.history) return
    const online = getWatchOnlineList(state)
    if (state.button) {
      if (online.length > 0) {
        const summaryNames = online.map(item => `${formatWatchRoleLabel(item.role)} ${item.login}`).join('、')
        state.button.setAttribute('data-watch-online', 'true')
        state.button.setAttribute('data-watch-count', String(online.length))
        state.button.setAttribute('aria-label', `切換指定用戶聊天室（社群監控在線 ${online.length} 人：${summaryNames}）`)
        if (state.buttonBadge) {
          state.buttonBadge.textContent = online.length > 99 ? '99+' : String(online.length)
          state.buttonBadge.hidden = false
        }
      } else {
        state.button.removeAttribute('data-watch-online')
        state.button.removeAttribute('data-watch-count')
        state.button.removeAttribute('data-watch-pulse')
        clearWatchPulseTimer(state)
        state.button.setAttribute('aria-label', '切換指定用戶聊天室')
        if (state.buttonBadge) {
          state.buttonBadge.textContent = ''
          state.buttonBadge.hidden = true
        }
        state.watchBannerDismissed = false
        dismissWatchToast(state)
      }
      if (state.tooltipOpen && state.tooltip) {
        state.tooltip.textContent = getToggleTooltipText(state)
        positionTooltip(state)
      }
    }
    renderWatchMeta(state)
    renderWatchBanner(state)
    syncWatchDocumentTitle(mounted === state ? state : null)
    if (state.watchBar) {
      state.watchBar.hidden = online.length === 0
      state.watchBar.replaceChildren()
      const currentSearch = normalizeSearch(state.history.search)
      for (const item of online) {
        const active = currentSearch === item.login
        const chip = element('button', {
          type: 'button',
          class: 'ttc-watch-chip',
          'data-watch-login': item.login,
          'aria-pressed': String(active),
          title: `搜尋 ${item.login} 的發言`,
        }, [
          element('span', { class: 'ttc-watch-dot', 'aria-hidden': 'true' }),
          element('span', { class: 'ttc-watch-role', 'data-role': item.role.toLowerCase() }, [formatWatchRoleLabel(item.role)]),
          element('span', { class: 'ttc-watch-name' }, [item.login]),
        ])
        chip.addEventListener('click', () => {
          const nextQuery = normalizeSearch(state.history.search) === item.login ? '' : item.login
          state.history.search = nextQuery
          if (state.messageSearch) state.messageSearch.value = nextQuery
          state.readerScrollIntent = false
          state.history.follow = true
          renderCommunityWatchBadge(state)
          if (state.history.enabled) renderMessages(state, true)
        })
        state.watchBar.appendChild(chip)
      }
    }
  }

  hasActiveWatchUsers = () => {
    const activeSettings = mounted?.history?.settings || globalSettings
    return getLoginSet(activeSettings?.watchUsers).size > 0
  }

  noteWatchChatSpeech = (message, history) => {
    const channel = history?.channel || ''
    if (!message?.user || !channel || channel.startsWith('vod:')) return
    if (!getLoginSet(history.settings?.watchUsers).has(message.user)) return
    const watchState = getCommunityWatchState(channel)
    if (!watchState) return
    const now = Date.now()
    const nextRole = message.moderator ? 'MOD' : (message.vip ? 'VIP' : 'LIVE')
    const prev = watchState.chatSeen.get(message.user)
    const resolvedRole = prev && now - prev.seenAt <= COMMUNITY_CHAT_SEEN_TTL_MS &&
      (WATCH_ROLE_RANK[prev.role] || 0) > WATCH_ROLE_RANK[nextRole]
      ? prev.role
      : nextRole
    watchState.chatSeen.set(message.user, { role: resolvedRole, seenAt: now })
    recomputeWatchMatches(watchState, history.settings)
    if (mounted?.history === history) {
      notifyNewOnlineUsers(watchState)
      renderCommunityWatchBadge(mounted)
      if (mounted.targetMode === 'watch') renderTargets(mounted)
    }
  }

  onIrcMembershipEvent = (channel, login, verb) => {
    if (!channel || channel.startsWith('vod:') || !login) return
    const activeSettings = mounted?.history?.channel === channel ? mounted.history.settings : globalSettings
    const watchSet = getLoginSet(activeSettings?.watchUsers)
    const watchState = getCommunityWatchState(channel)
    if (!watchState) return
    if (verb === 'JOIN') {
      if (!watchSet.has(login)) return
      watchState.ircOnline.add(login)
    } else if (verb === 'PART') {
      if (!watchState.ircOnline.delete(login)) return
    } else {
      return
    }
    recomputeWatchMatches(watchState, activeSettings)
    if (mounted?.history?.channel === channel) {
      if (verb === 'JOIN') notifyNewOnlineUsers(watchState)
      renderCommunityWatchBadge(mounted)
      if (mounted.targetMode === 'watch') renderTargets(mounted)
    }
  }

  const syncCommunityWatch = (state, { immediate = false } = {}) => {
    if (!state?.history) return
    const channel = state.history.channel || ''
    if (!channel || channel.startsWith('vod:')) {
      stopCommunityWatchTimer(state)
      renderCommunityWatchBadge(state)
      return
    }
    const watchUsers = state.history.settings?.watchUsers || []
    const watchState = getCommunityWatchState(channel)
    recomputeWatchMatches(watchState, state.history.settings)
    if (!watchUsers.length) {
      stopCommunityWatchTimer(state)
      renderCommunityWatchBadge(state)
      return
    }
    ensureIrcMembershipCap()
    if (mounted === state && (watchState.lastCheckedAt > 0 || watchState.ircOnline.size > 0 || watchState.chatSeen.size > 0)) {
      notifyNewOnlineUsers(watchState)
    }
    renderCommunityWatchBadge(state)
    if (document.hidden) {
      stopCommunityWatchTimer(state)
      return
    }
    const elapsed = watchState.lastCheckedAt ? Date.now() - watchState.lastCheckedAt : Infinity
    if (immediate || !watchState.lastCheckedAt || elapsed >= COMMUNITY_POLL_INTERVAL_MS) {
      pollCommunityWatch(state)
    } else {
      scheduleCommunityPoll(state, COMMUNITY_POLL_INTERVAL_MS - elapsed)
    }
  }

  const positionTooltip = state => {
    const { button, tooltip } = state
    if (!state.tooltipOpen || typeof button?.getBoundingClientRect !== 'function' ||
      typeof tooltip?.getBoundingClientRect !== 'function') return
    const rect = button.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) {
      hideTooltip(state)
      return
    }
    const viewportWidth = typeof window !== 'undefined' && Number.isFinite(window.innerWidth)
      ? window.innerWidth : (document.documentElement?.clientWidth || 0)
    const viewportHeight = typeof window !== 'undefined' && Number.isFinite(window.innerHeight)
      ? window.innerHeight : (document.documentElement?.clientHeight || 0)
    const placeLeft = rect.left >= 140
    if (placeLeft) {
      tooltip.setAttribute('data-placement', 'left')
      tooltip.style.maxWidth = `${Math.max(120, Math.floor(rect.left - TOOLTIP_GAP - 8))}px`
    } else {
      tooltip.setAttribute('data-placement', 'bottom')
      tooltip.style.maxWidth = viewportWidth > 0 ? `${Math.max(120, Math.floor(viewportWidth - 16))}px` : ''
    }
    const tipRect = tooltip.getBoundingClientRect()
    if (placeLeft) {
      const left = Math.max(8, Math.round(rect.left - TOOLTIP_GAP - tipRect.width))
      const rawTop = rect.top + (rect.height - tipRect.height) / 2
      const top = viewportHeight > 0
        ? clamp(Math.round(rawTop), 8, Math.max(8, Math.round(viewportHeight - tipRect.height - 8)))
        : Math.round(rawTop)
      tooltip.style.left = `${left}px`
      tooltip.style.top = `${top}px`
    } else {
      const rawLeft = rect.left + (rect.width - tipRect.width) / 2
      const left = viewportWidth > 0
        ? clamp(Math.round(rawLeft), 8, Math.max(8, Math.round(viewportWidth - tipRect.width - 8)))
        : Math.round(rawLeft)
      tooltip.style.left = `${left}px`
      tooltip.style.top = `${Math.round(rect.bottom + TOOLTIP_GAP)}px`
    }
  }

  const ensureTooltip = state => {
    if (state.tooltip) return state.tooltip
    const tooltip = element('div', {
      id: `ttc-tooltip-${++nextTooltipId}`,
      class: 'ttc-tooltip',
      role: 'tooltip',
      popover: 'hint',
      'data-visible': 'false',
      'data-placement': 'left',
    }, [TOOLTIP_TEXT])
    tooltip.addEventListener('mouseenter', () => {
      clearTimeout(state.tooltipHideTimer)
      state.tooltipHideTimer = 0
    })
    tooltip.addEventListener('mouseleave', () => {
      scheduleHideTooltip(state)
    })
    ;(document.body || document.documentElement).appendChild(tooltip)
    state.tooltip = tooltip
    state.tooltipOpen = false
    state.tooltipLayerOpen = false
    state.tooltipFrame = 0
    state.tooltipHideTimer = 0
    return tooltip
  }

  const hideTooltip = state => {
    clearTimeout(state.tooltipHideTimer)
    state.tooltipHideTimer = 0
    if (state.tooltipFrame) {
      cancelAnimationFrame(state.tooltipFrame)
      state.tooltipFrame = 0
    }
    state.tooltipOpen = false
    if (openTooltipState === state) openTooltipState = null
    if (!state.tooltip) return
    state.tooltip.setAttribute('data-visible', 'false')
    state.tooltip.style.visibility = ''
    if (state.tooltipLayerOpen) {
      try { state.tooltip.hidePopover() } catch (_) {}
      state.tooltipLayerOpen = false
    }
  }

  const scheduleHideTooltip = state => {
    clearTimeout(state.tooltipHideTimer)
    state.tooltipHideTimer = setTimeout(() => {
      state.tooltipHideTimer = 0
      hideTooltip(state)
    }, TOOLTIP_HOVER_GRACE)
  }

  const showTooltip = state => {
    if (state.history.enabled || state.button?.isConnected === false) return
    const tooltip = ensureTooltip(state)
    clearTimeout(state.tooltipHideTimer)
    state.tooltipHideTimer = 0
    if (state.tooltipFrame) cancelAnimationFrame(state.tooltipFrame)
    if (openTooltipState && openTooltipState !== state) hideTooltip(openTooltipState)
    openTooltipState = state
    state.tooltipOpen = true
    bindTooltipDismiss()
    tooltip.textContent = getToggleTooltipText(state)
    tooltip.setAttribute('data-visible', 'true')
    tooltip.style.visibility = 'hidden'
    if (!state.tooltipLayerOpen && typeof tooltip.showPopover === 'function') {
      try { tooltip.showPopover(); state.tooltipLayerOpen = true } catch (_) {}
    }
    state.tooltipFrame = requestAnimationFrame(() => {
      state.tooltipFrame = 0
      if (!state.tooltipOpen || state.history.enabled || state.button?.isConnected === false) return
      positionTooltip(state)
      if (state.tooltipOpen) tooltip.style.visibility = ''
    })
  }

  const positionFilterPanel = state => {
    if (!state.inTopLayer) return
    const streamRect = state.stream?.getBoundingClientRect?.()
    const hostRect = state.host?.getBoundingClientRect?.()
    const rect = streamRect && (streamRect.width > 0 || streamRect.height > 0) ? streamRect : hostRect
    if (!rect) return
    const rectBottom = Number.isFinite(rect.bottom) ? rect.bottom : rect.top + rect.height
    const header = state.header?.getBoundingClientRect?.()
    if (state.stream && (!state.chatInput || state.chatInput.isConnected === false || !state.chatInput.parentElement)) {
      state.chatInput = $('.chat-input', state.stream)
    }
    const input = state.chatInput?.getBoundingClientRect?.()
    const hostBottom = hostRect && hostRect.height > 0
      ? (Number.isFinite(hostRect.bottom) ? hostRect.bottom : hostRect.top + hostRect.height)
      : 0
    const top = header && header.height > 0 ? Math.max(rect.top, header.bottom) : rect.top
    const bottom = input?.height > 0 && input.top >= top
      ? input.top
      : (hostBottom >= top ? Math.min(rectBottom, hostBottom) : rectBottom)
    const width = Math.max(0, rect.width)
    const height = Math.max(0, bottom - top)
    const boxKey = width === 0 || height === 0 ? 'hidden' : `${rect.left}|${top}|${width}|${height}`
    if (state._panelBoxKey === boxKey) return
    state._panelBoxKey = boxKey
    if (boxKey === 'hidden') {
      Object.assign(state.panel.style, {
        position: 'fixed', inset: 'auto', margin: '0',
        left: '0px', top: '0px', width: '0px', height: '0px',
        visibility: 'hidden', pointerEvents: 'none',
      })
      return
    }
    Object.assign(state.panel.style, {
      position: 'fixed', inset: 'auto', margin: '0',
      left: `${rect.left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px`,
      visibility: '', pointerEvents: '',
    })
  }
  const schedulePanelPosition = () => {
    if ((!mounted?.inTopLayer && !mounted?.tooltipOpen && !mounted?.watchToast) || panelFramePending) return
    panelFramePending = true
    requestAnimationFrame(() => {
      panelFramePending = false
      if (!mounted) return
      if (mounted.inTopLayer) positionFilterPanel(mounted)
      if (mounted.tooltipOpen) positionTooltip(mounted)
      if (mounted.watchToast) positionWatchToast(mounted, mounted.watchToast)
    })
  }
  const setPanelLayer = (state, enabled) => {
    const { panel } = state
    if (!enabled) {
      if (state.inTopLayer) { try { panel.hidePopover() } catch (_) {} }
      state.inTopLayer = false
      state._panelBoxKey = ''
      state.layerObserver?.disconnect()
      state.layerObserver = null
      state.layoutObserver?.disconnect()
      state.layoutObserver = null
      if (state.layoutTarget && state.onLayoutTransition) {
        state.layoutTarget.removeEventListener?.('transitionend', state.onLayoutTransition)
      }
      state.layoutTarget = null
      state.onLayoutTransition = null
      panel.removeAttribute('popover')
      for (const name of ['position', 'inset', 'margin', 'left', 'top', 'width', 'height', 'visibility', 'pointerEvents']) panel.style[name] = ''
      return
    }
    if (typeof panel.showPopover !== 'function') return
    if (!state.inTopLayer) {
      panel.setAttribute('popover', 'manual')
      try { panel.showPopover() } catch (_) { setPanelLayer(state, false); return }
      state.inTopLayer = true
      if (typeof ResizeObserver === 'function') {
        state.layerObserver = new ResizeObserver(schedulePanelPosition)
        state.layerObserver.observe(state.host)
        if (state.stream) state.layerObserver.observe(state.stream)
        if (state.header) state.layerObserver.observe(state.header)
        const input = state.stream && $('.chat-input', state.stream)
        if (input) state.layerObserver.observe(input)
        if (document.documentElement) state.layerObserver.observe(document.documentElement)
      }
      const layoutTarget = state.stream?.closest?.('.right-column') || state.stream
      if (layoutTarget) {
        state.layoutTarget = layoutTarget
        if (typeof MutationObserver === 'function') {
          state.layoutObserver = new MutationObserver(schedulePanelPosition)
          state.layoutObserver.observe(layoutTarget, { attributes: true, attributeFilter: ['class', 'style'] })
        }
        state.onLayoutTransition = event => {
          if (!event || event.target === layoutTarget) schedulePanelPosition()
        }
        layoutTarget.addEventListener?.('transitionend', state.onLayoutTransition)
      }
    }
    positionFilterPanel(state)
  }

  const setEnabled = (state, enabled) => {
    state.messageResizeObserver?.disconnect()
    cancelListFollow(state)
    state.readerScrollIntent = false
    cancelMessageRender(state)
    if (!enabled && !state.panel.hidden) {
      state.savedReaderAnchor = !state.history.follow ? captureViewportAnchor(state) : null
    }
    state.history.enabled = enabled
    state.host.classList.toggle('ttc-active', enabled)
    state.panel.hidden = !enabled
    setPanelLayer(state, enabled)
    state.button.setAttribute('aria-pressed', String(enabled))
    state.button.removeAttribute('title')
    const tooltip = ensureTooltip(state)
    if (enabled) {
      state.button.removeAttribute('aria-describedby')
      hideTooltip(state)
    } else {
      state.button.setAttribute('aria-describedby', tooltip.id)
      collapseReplyDrawers(state)
    }
    if (enabled) {
      clearHistoryEvictTimer(state.history)
      if (!state.history.archiveReady && !state.history.archiveError && typeof indexedDB !== 'undefined') {
        ensureHistoryRestored(state.history)
      }
      if (state.messageSearch) state.messageSearch.value = state.history.search || ''
      const waitingRestore = state.history.archiveLoading
      const savedAnchor = !waitingRestore && !state.history.follow ? state.savedReaderAnchor : null
      if (!waitingRestore) state.savedReaderAnchor = null
      if (state.history.follow) {
        state.renderLimit = RENDER_BATCH_SIZE
        state.searchRenderLimit = RENDER_BATCH_SIZE
      }
      renderMessages(state, true, savedAnchor)
    } else {
      scheduleHistoryEviction(state.history)
    }
    renderWatchBanner(state)
  }

  const renderTargets = (state) => {
    const { panel, history } = state
    const mode = state.targetMode === 'exclude' || state.targetMode === 'watch' ? state.targetMode : 'include'
    const exclude = mode === 'exclude'
    const watch = mode === 'watch'
    const settings = history.settings
    const targets = exclude ? settings.excludedUsers || [] : (watch ? settings.watchUsers || [] : settings.users)
    const includeButton = $('.ttc-mode-include', panel)
    const excludeButton = $('.ttc-mode-exclude', panel)
    const watchButton = $('.ttc-mode-watch', panel)
    const watchNote = $('.ttc-watch-note', panel)
    const watchMetaRow = $('.ttc-watch-meta-row', panel)
    const watchControls = $('.ttc-watch-controls', panel)
    includeButton.textContent = `＋ 包含（${settings.users.length}）`
    excludeButton.textContent = `－ 排除（${(settings.excludedUsers || []).length}）`
    if (watchButton) watchButton.textContent = `◉ 監控（${(settings.watchUsers || []).length}）`
    includeButton.setAttribute('aria-pressed', String(mode === 'include'))
    excludeButton.setAttribute('aria-pressed', String(exclude))
    watchButton?.setAttribute('aria-pressed', String(watch))
    if (watchNote) watchNote.hidden = !watch
    if (watchMetaRow) {
      watchMetaRow.hidden = !(watch && !history.channel.startsWith('vod:'))
      renderWatchMeta(state)
    }
    if (watchControls) {
      watchControls.hidden = !watch
      const soundInput = $('[name="watch-sound"]', watchControls)
      if (soundInput) soundInput.checked = settings.watchSound !== false
      const desktopInput = $('[name="watch-desktop-notify"]', watchControls)
      if (desktopInput) desktopInput.checked = settings.watchDesktopNotify === true
    }
    const query = $('[name="search-users"]', panel).value.trim().toLowerCase().replace(/^@/, '')
    const users = targets.filter(user => user.includes(query)).sort()
    const list = $('.ttc-target-list', panel)
    list.setAttribute('aria-label', exclude ? '排除帳號清單' : (watch ? '社群監控名單' : '包含帳號清單'))
    list.replaceChildren()
    const onlineRoles = watch && !history.channel.startsWith('vod:')
      ? new Map((communityWatchStates.get(history.channel)?.online || []).map(item => [item.login, item.role]))
      : null
    for (const user of users) {
      const row = document.createElement('li')
      const name = document.createElement('span')
      name.textContent = user
      row.appendChild(name)
      const role = onlineRoles?.get(user)
      if (role) {
        row.appendChild(element('span', { class: 'ttc-watch-role', 'data-role': role.toLowerCase() }, [formatWatchRoleLabel(role)]))
      }
      const remove = document.createElement('button')
      remove.type = 'button'
      remove.textContent = '移除'
      remove.setAttribute('aria-label', `移除 ${user}`)
      remove.addEventListener('click', () => {
        state.updateSettings(changeTargetUsers(history.settings, user, true, mode),
          exclude ? `已取消排除 ${user}。` : (watch ? `已移除監控 ${user}。` : `已移除 ${user}。`))
      })
      row.appendChild(remove)
      list.appendChild(row)
    }
    const empty = $('.ttc-target-empty', panel)
    empty.hidden = users.length > 0
    empty.textContent = targets.length ? '找不到符合搜尋的帳號。'
      : exclude ? '尚未排除任何帳號。' : (watch ? '尚未新增社群監控帳號。' : '尚未新增目標帳號。')
  }

  const showTargetStatus = (state, message = '') => {
    clearTimeout(state.statusTimer)
    state.status.textContent = message
    state.statusTimer = message ? setTimeout(() => {
      state.status.textContent = ''
      state.statusTimer = 0
    }, 3000) : 0
  }

  const renderVodTimeMode = (state) => {
    const { panel, history } = state
    if (!panel || !history) return
    const group = $('.ttc-vod-time-modes', panel)
    if (!group) return
    group.hidden = !history.channel.startsWith('vod:')
    const broadcast = normalizeVodTimeMode(history.settings?.vodTimeMode) === 'broadcast'
    $('.ttc-vod-time-offset', panel)?.setAttribute('aria-pressed', String(!broadcast))
    $('.ttc-vod-time-broadcast', panel)?.setAttribute('aria-pressed', String(broadcast))
  }

  const createPanel = (state) => {
    const panel = element('section', { class: 'ttc-panel', 'aria-label': '指定用戶聊天室' }, [
      element('div', { class: 'ttc-toolbar' }, [
        element('div', { class: 'ttc-options' }, [
          element('button', {
            type: 'button',
            class: 'ttc-target-summary',
            'aria-controls': 'ttc-target-settings',
            'aria-expanded': 'false',
          }, ['目標用戶']),
          element('div', {
            class: 'ttc-vod-time-modes',
            role: 'group',
            'aria-label': 'VOD 時間顯示方式',
            hidden: !state.history.channel.startsWith('vod:'),
          }, [
            element('button', { type: 'button', class: 'ttc-vod-time-offset' }, ['影片時間']),
            element('button', { type: 'button', class: 'ttc-vod-time-broadcast' }, ['直播時刻']),
          ]),
          element('span', { class: 'ttc-count' }),
        ]),
        element('div', { class: 'ttc-watch-bar', 'aria-label': '社群監控在線名單', hidden: '' }),
        element('search', { class: 'ttc-message-search' }, [
          element('label', { class: 'ttc-visually-hidden', for: 'ttc-input-search-messages' }, ['搜尋聊天紀錄']),
          element('input', {
            id: 'ttc-input-search-messages',
            type: 'search',
            name: 'search-messages',
            placeholder: '搜尋帳號或留言',
            autocomplete: 'off',
            autocorrect: 'off',
            autocapitalize: 'none',
            spellcheck: 'false',
          }),
        ]),
        element('div', { class: 'ttc-targets', id: 'ttc-target-settings', hidden: '' }, [
          element('div', { class: 'ttc-roles' }, [
            element('span', { class: 'ttc-role' }, [
              element('input', { type: 'checkbox', id: 'ttc-role-broadcaster', name: 'broadcaster' }),
              element('label', { for: 'ttc-role-broadcaster' }, ['Broadcaster']),
            ]),
            element('span', { class: 'ttc-role' }, [
              element('input', { type: 'checkbox', id: 'ttc-role-moderators', name: 'moderators' }),
              element('label', { for: 'ttc-role-moderators' }, ['Moderator']),
            ]),
            element('span', { class: 'ttc-role' }, [
              element('input', { type: 'checkbox', id: 'ttc-role-vip', name: 'vip' }),
              element('label', { for: 'ttc-role-vip' }, ['VIP']),
            ]),
            element('span', { class: 'ttc-role' }, [
              element('input', { type: 'checkbox', id: 'ttc-role-replies', name: 'replies' }),
              element('label', { for: 'ttc-role-replies' }, ['回覆篩選目標']),
            ]),
          ]),
          element('div', { class: 'ttc-target-modes', role: 'group', 'aria-label': '帳號篩選方式' }, [
            element('button', { type: 'button', class: 'ttc-mode-include' }, ['＋ 包含']),
            element('button', { type: 'button', class: 'ttc-mode-exclude' }, ['－ 排除']),
            element('button', { type: 'button', class: 'ttc-mode-watch' }, ['◉ 監控']),
          ]),
          element('p', { class: 'ttc-watch-note', hidden: '' }, ['獨立於發言篩選：每分鐘查詢直播 MOD／VIP，並即時偵測發言與 IRC 進出（小台未發言亦直接觸發）；有人在線時漏斗變綠並於首次上線音效提醒。']),
          element('div', { class: 'ttc-watch-meta-row', hidden: '' }, [
            element('span', { class: 'ttc-watch-meta' }, ['尚未完成檢查']),
            element('button', { type: 'button', class: 'ttc-watch-refresh', 'aria-disabled': 'false' }, ['立即檢查']),
          ]),
          element('div', { class: 'ttc-watch-controls', hidden: '' }, [
            element('span', { class: 'ttc-role' }, [
              element('input', { type: 'checkbox', id: 'ttc-watch-sound', name: 'watch-sound' }),
              element('label', { for: 'ttc-watch-sound' }, ['提示音']),
            ]),
            element('button', { type: 'button', class: 'ttc-watch-sound-test' }, ['試聽']),
            element('span', { class: 'ttc-role' }, [
              element('input', { type: 'checkbox', id: 'ttc-watch-desktop-notify', name: 'watch-desktop-notify' }),
              element('label', { for: 'ttc-watch-desktop-notify' }, ['桌面通知']),
            ]),
          ]),
          element('form', { class: 'ttc-users' }, [
            element('label', { for: 'ttc-input-users' }, ['新增帳號']),
            element('input', {
              id: 'ttc-input-users',
              type: 'text',
              name: 'users',
              placeholder: '英文帳號',
              autocomplete: 'off',
              autocorrect: 'off',
              autocapitalize: 'none',
              spellcheck: 'false',
            }),
            element('button', { type: 'submit' }, ['新增']),
          ]),
          element('search', { class: 'ttc-target-search' }, [
            element('label', { for: 'ttc-input-search-users' }, ['搜尋帳號']),
            element('input', {
              id: 'ttc-input-search-users',
              type: 'search',
              name: 'search-users',
              placeholder: '搜尋目標帳號',
              autocomplete: 'off',
              autocorrect: 'off',
              autocapitalize: 'none',
              spellcheck: 'false',
            }),
          ]),
          element('ul', { class: 'ttc-target-list', 'aria-label': '目標用戶清單' }),
          element('p', { class: 'ttc-target-empty' }),
          element('p', { class: 'ttc-target-status', role: 'status' }),
        ]),
      ]),
      element('p', { class: 'ttc-history-status' }),
      element('p', { class: 'ttc-empty' }, ['尚無符合條件的發言。新增目標帳號後開始收集。']),
      element('div', { class: 'ttc-list', role: 'log', 'aria-label': '篩選後的聊天訊息', 'aria-live': 'off' }),
      element('button', { class: 'ttc-latest', type: 'button', hidden: '' }, ['回到最新訊息']),
    ])
    state.panel = panel
    state.list = $('.ttc-list', panel)
    if (typeof ResizeObserver === 'function') {
      state.messageResizeObserver = new ResizeObserver(() => scheduleListFollow(state))
    }
    // Image loading may change a row after the initial append and scroll.
    // Capture load/error too, including browsers without ResizeObserver.
    state.list.addEventListener('load', () => scheduleListFollow(state), true)
    state.list.addEventListener('error', () => scheduleListFollow(state), true)
    state.empty = $('.ttc-empty', panel)
    state.count = $('.ttc-count', panel)
    state.watchBar = $('.ttc-watch-bar', panel)
    state.latest = $('.ttc-latest', panel)
    state.messageSearch = $('[name="search-messages"]', panel)
    state.messageSearch.value = state.history.search || ''
    state.messageSearch.addEventListener('input', () => {
      state.history.search = state.messageSearch.value
      state.readerScrollIntent = false
      state.history.follow = true
      syncWatchBarActive(state)
      clearTimeout(state.searchTimer)
      state.searchTimer = 0
      if (!state.history.enabled) return
      const run = () => renderMessages(state, true)
      if (!state.history.search.trim() || state.history.messages.length <= 1000) run()
      else state.searchTimer = setTimeout(() => { state.searchTimer = 0; if (mounted === state && state.history.enabled) run() }, 120)
    })
    const moderators = $('[name="moderators"]', panel)
    const broadcaster = $('[name="broadcaster"]', panel)
    const vip = $('[name="vip"]', panel)
    const replies = $('[name="replies"]', panel)
    const users = $('[name="users"]', panel)
    moderators.checked = state.history.settings.moderators
    broadcaster.checked = state.history.settings.broadcaster
    vip.checked = state.history.settings.vip
    replies.checked = state.history.settings.replies
    state.status = $('.ttc-target-status', panel)
    state.targetMode = 'include'
    const listEqual = (a, b) => a === b || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]))
    state.updateSettings = (settings, message = '') => {
      const prev = state.history.settings || {}
      const vodModeChanged = normalizeVodTimeMode(prev.vodTimeMode) !== normalizeVodTimeMode(settings.vodTimeMode)
      const filterChanged = Boolean(prev.moderators) !== Boolean(settings.moderators) ||
        Boolean(prev.broadcaster) !== Boolean(settings.broadcaster) ||
        Boolean(prev.vip) !== Boolean(settings.vip) ||
        (prev.replies !== false) !== (settings.replies !== false) ||
        !listEqual(prev.users, settings.users) ||
        !listEqual(prev.excludedUsers, settings.excludedUsers)
      const watchUsersChanged = !listEqual(prev.watchUsers, settings.watchUsers)
      state.history.settings = settings
      const saved = saveSettings(state.history)
      if (vodModeChanged) for (const item of histories.values()) syncHistoryTimes(item)
      showTargetStatus(state, saved ? message : '此瀏覽器無法儲存設定；設定僅保留至本次頁面結束。')
      renderTargets(state)
      renderVodTimeMode(state)
      if (watchUsersChanged) syncCommunityWatch(state)
      if (normalizeVodTimeMode(settings.vodTimeMode) === 'broadcast' &&
        state.history.channel.startsWith('vod:') && !Number.isFinite(state.history.vodStartTime)) {
        ensureVodStartTime(state.history)
      }
      if (filterChanged || vodModeChanged) {
        captureTree(state.scroller, state.history)
        if (state.history.enabled) renderMessages(state, true)
      }
    }
    const setVodTimeMode = mode => {
      const nextMode = normalizeVodTimeMode(mode)
      if (normalizeVodTimeMode(state.history.settings.vodTimeMode) === nextMode) return
      state.updateSettings({ ...state.history.settings, vodTimeMode: nextMode })
    }
    $('.ttc-vod-time-offset', panel).addEventListener('click', () => setVodTimeMode('offset'))
    $('.ttc-vod-time-broadcast', panel).addEventListener('click', () => setVodTimeMode('broadcast'))
    const applyRoles = () => state.updateSettings({ ...state.history.settings,
      moderators: moderators.checked, broadcaster: broadcaster.checked, vip: vip.checked, replies: replies.checked })
    for (const input of [moderators, broadcaster, vip, replies]) input.addEventListener('change', applyRoles)
    $('.ttc-users', panel).addEventListener('submit', event => {
      event.preventDefault()
      const mode = state.targetMode === 'exclude' || state.targetMode === 'watch' ? state.targetMode : 'include'
      const key = targetListKey(mode)
      const nextSettings = changeTargetUsers(state.history.settings, users.value, false, mode)
      if (!nextSettings) {
        showTargetStatus(state, '請輸入一個英文帳號。')
        return
      }
      const added = nextSettings[key].length - (state.history.settings[key] || []).length
      state.updateSettings(nextSettings, added
        ? mode === 'exclude' ? '已排除帳號。' : (mode === 'watch' ? '已新增監控帳號。' : '已新增帳號。')
        : '此帳號已在名單中。')
      users.value = ''
    })
    const setTargetMode = mode => {
      state.targetMode = mode
      showTargetStatus(state)
      renderTargets(state)
    }
    state.setTargetMode = setTargetMode
    $('.ttc-mode-include', panel).addEventListener('click', () => setTargetMode('include'))
    $('.ttc-mode-exclude', panel).addEventListener('click', () => setTargetMode('exclude'))
    $('.ttc-mode-watch', panel).addEventListener('click', () => setTargetMode('watch'))
    $('.ttc-watch-refresh', panel).addEventListener('click', event => {
      const btn = event.currentTarget || $('.ttc-watch-refresh', panel)
      if (btn?.getAttribute?.('aria-disabled') === 'true') return
      pollCommunityWatch(state)
    })
    const watchSoundInput = $('[name="watch-sound"]', panel)
    const watchDesktopInput = $('[name="watch-desktop-notify"]', panel)
    if (watchSoundInput) {
      watchSoundInput.checked = state.history.settings.watchSound !== false
      watchSoundInput.addEventListener('change', () => {
        state.updateSettings(
          { ...state.history.settings, watchSound: watchSoundInput.checked },
          watchSoundInput.checked ? '已開啟上線提示音。' : '已靜音上線提示音。'
        )
      })
    }
    $('.ttc-watch-sound-test', panel)?.addEventListener('click', () => {
      if (!playCommunityWatchSound({ force: true })) showTargetStatus(state, '無法播放提示音。')
    })
    if (watchDesktopInput) {
      watchDesktopInput.checked = state.history.settings.watchDesktopNotify === true
      watchDesktopInput.addEventListener('change', () => {
        if (!watchDesktopInput.checked) {
          state.updateSettings({ ...state.history.settings, watchDesktopNotify: false }, '已關閉桌面通知。')
          return
        }
        const NotificationCtor = (typeof window !== 'undefined' && window.Notification) ||
          (typeof globalThis !== 'undefined' && globalThis.Notification) || null
        if (typeof NotificationCtor !== 'function') {
          watchDesktopInput.checked = false
          showTargetStatus(state, '此瀏覽器不支援桌面通知。')
          return
        }
        if (NotificationCtor.permission === 'granted') {
          state.updateSettings({ ...state.history.settings, watchDesktopNotify: true }, '已開啟桌面通知。')
          return
        }
        if (NotificationCtor.permission === 'denied') {
          watchDesktopInput.checked = false
          showTargetStatus(state, '瀏覽器已封鎖通知權限，請於網址列允許通知。')
          return
        }
        if (typeof NotificationCtor.requestPermission !== 'function') {
          watchDesktopInput.checked = false
          showTargetStatus(state, '無法要求桌面通知權限。')
          return
        }
        Promise.resolve(NotificationCtor.requestPermission()).then(perm => {
          if (mounted !== state) return
          if (perm === 'granted') {
            watchDesktopInput.checked = true
            state.updateSettings({ ...state.history.settings, watchDesktopNotify: true }, '已開啟桌面通知。')
          } else {
            watchDesktopInput.checked = false
            state.updateSettings({ ...state.history.settings, watchDesktopNotify: false }, '未授權桌面通知。')
          }
        }).catch(() => {
          if (mounted !== state) return
          watchDesktopInput.checked = false
          showTargetStatus(state, '無法要求桌面通知權限。')
        })
      })
    }
    $('[name="search-users"]', panel).addEventListener('input', () => renderTargets(state))
    const targetSettings = $('.ttc-targets', panel)
    const targetButton = $('.ttc-target-summary', panel)
    const setTargetsOpen = open => {
      targetSettings.hidden = !open
      targetButton.setAttribute('aria-expanded', String(open))
      panel.classList.toggle('ttc-managing', open)
      $('.ttc-message-search', panel).hidden = open
    }
    state.setTargetsOpen = setTargetsOpen
    targetButton.addEventListener('click', () => setTargetsOpen(targetSettings.hidden))
    setTargetsOpen(false)
    renderTargets(state)
    renderVodTimeMode(state)
    state.list.addEventListener('scroll', () => {
      if (!state.history.enabled || state.panel.hidden || state.restoringScroll) return
      if (!state.history.follow && state.locationPinned && !state.readerScrollIntent) return
      const nearBottom = state.list.scrollHeight - state.list.scrollTop - state.list.clientHeight < 40
      const movedUp = Number.isFinite(state.followScrollTop) && state.list.scrollTop < state.followScrollTop - 1
      // A delayed image can invalidate a pending programmatic scroll event.
      // Preserve following unless the reader actually moves up or scrolls.
      if (state.history.follow && !state.readerScrollIntent && !movedUp && !nearBottom) {
        scheduleListFollow(state)
        return
      }
      state.history.follow = nearBottom
      if (nearBottom) {
        state.readerScrollIntent = false
        state.followScrollTop = state.list.scrollTop
      }
      state.latest.hidden = state.history.follow
      if (!state.history.follow && state.hasOlderMessages && state.list.scrollTop <= LOAD_MORE_THRESHOLD) {
        loadOlderMessages(state)
      }
    }, { passive: true })
    for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
      state.list.addEventListener(type, event => {
        if (type === 'pointerdown' && event?.target?.closest?.('.ttc-replies-toggle, a')) return
        if (type === 'keydown' && event?.key && !['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) return
        state.readerScrollIntent = true
        state.locationPinned = false
        if (!state.history.enabled || state.panel.hidden || !state.hasOlderMessages || state.list.scrollTop > LOAD_MORE_THRESHOLD) return
        if (type === 'wheel' && event?.deltaY < 0) loadOlderMessages(state)
        else if (type === 'keydown' && ['ArrowUp', 'PageUp', 'Home'].includes(event?.key)) loadOlderMessages(state)
      }, { passive: true })
    }
    state.latest.addEventListener('click', () => {
      state.readerScrollIntent = false
      state.locationPinned = false
      state.savedReaderAnchor = null
      state.history.follow = true
      const activeLimit = state.inSearchMode ? state.searchRenderLimit : state.renderLimit
      const shouldTrim = activeLimit > RENDER_BATCH_SIZE
      state.renderLimit = RENDER_BATCH_SIZE
      state.searchRenderLimit = RENDER_BATCH_SIZE
      renderMessages(state, shouldTrim)
    })
    state.host.appendChild(panel)
  }

  const unmount = () => {
    if (!mounted) return
    hideTooltip(mounted)
    stopCommunityWatchTimer(mounted)
    clearWatchPulseTimer(mounted)
    clearWatchAudioSuspendTimer()
    if (watchAudioContext?.state === 'running' && typeof watchAudioContext.suspend === 'function') {
      Promise.resolve(watchAudioContext.suspend()).catch(() => {})
    }
    dismissWatchToast(mounted)
    mounted.watchToastRegion?.remove()
    mounted.watchBanner?.remove()
    releaseMessageViews(mounted)
    mounted.openReplyThreads?.clear()
    setPanelLayer(mounted, false)
    clearTimeout(mounted.statusTimer)
    clearTimeout(mounted.searchTimer)
    mounted.observer.disconnect()
    mounted.button.remove()
    mounted.tooltip?.remove()
    mounted.panel.remove()
    mounted.header.classList.remove('ttc-vod-header')
    mounted.host.classList.remove('ttc-host', 'ttc-active')
    mounted.scroller.classList.remove('ttc-source')
    clearVodMentionHighlights(mounted.scroller)
    const prevHistory = mounted.history
    mounted = null
    if (prevHistory && !prevHistory.enabled) scheduleHistoryEviction(prevHistory)
    syncWatchDocumentTitle(null)
  }

  const refresh = () => {
    const channel = getChannel()
    const header = $('.stream-chat-header, .video-chat__header')
    const stream = header?.closest('.stream-chat, .video-chat')
    const vodWrapper = stream && $('.video-chat__message-list-wrapper', stream)
    const scroller = stream && (
      $('[data-a-target="chat-scroller"]', stream) ||
      (vodWrapper && ($('.scrollable-area', vodWrapper) || vodWrapper))
    )
    const host = scroller && (scroller.parentElement && scroller.parentElement !== stream && !scroller.parentElement.contains?.(header)
      ? scroller.parentElement : scroller)
    if (mounted && (mounted.history.channel !== channel || mounted.header !== header ||
      mounted.scroller !== scroller || !mounted.button.isConnected || !mounted.panel.isConnected)) unmount()
    if (mounted || !channel || !header || !host) return
    const state = { history: getHistory(channel), stream, header, scroller, host }
    state.host.classList.add('ttc-host')
    scroller.classList.add('ttc-source')
    const buttonBadge = element('span', { class: 'ttc-toggle-badge', 'aria-hidden': 'true', hidden: '' })
    const button = element('button', {
      type: 'button',
      class: 'ttc-toggle',
      'aria-label': '切換指定用戶聊天室',
    }, [
      svgElement('svg', { width: '20', height: '20', viewBox: '0 0 24 24', 'aria-hidden': 'true' }, [
        svgElement('path', { fill: 'currentColor', d: 'M3 3h18v2l-7 8v6l-4 2v-8L3 5V3zm3 2 6 7 6-7H6z' }),
      ]),
      buttonBadge,
    ])
    button.type = 'button'
    state.button = button
    state.buttonBadge = buttonBadge
    const community = $('[data-test-selector="chat-viewer-list"]', header)
    const actions = community?.parentElement?.parentElement
    if (actions && header.contains(actions)) actions.insertBefore(button, community.parentElement)
    else {
      if (header.matches?.('.video-chat__header')) header.classList.add('ttc-vod-header')
      header.appendChild(button)
    }
    button.addEventListener('click', () => setEnabled(state, !state.history.enabled))
    button.addEventListener('mouseenter', () => showTooltip(state))
    button.addEventListener('mouseleave', () => scheduleHideTooltip(state))
    button.addEventListener('focus', () => showTooltip(state))
    button.addEventListener('blur', () => hideTooltip(state))
    createPanel(state)
    captureTree(scroller, state.history)
    state.observer = new MutationObserver(mutations => {
      if (getChannel() !== state.history.channel) { scheduleRefresh(); return }
      if (captureMutations(mutations, state.history)) scheduleMessageRender(state)
    })
    state.observer.observe(scroller, { childList: true, subtree: true, characterData: true,
      attributes: true, attributeFilter: ['data-a-user', 'alt', 'src', 'srcset'] })
    mounted = state
    setEnabled(state, state.history.enabled)
    updateArchiveStatus(state.history)
    syncCommunityWatch(state, { immediate: true })
  }

  const scheduleRefresh = () => {
    if (refreshTimer) return
    refreshTimer = setTimeout(() => { refreshTimer = 0; refresh() }, 250)
  }

  const syncSettings = () => {
    globalSettings = defaultSettings()
    for (const history of histories.values()) {
      history.settings = loadSettings(history.channel)
      syncHistoryTimes(history)
    }
    if (!mounted) return
    const { panel, history } = mounted
    $('[name="moderators"]', panel).checked = history.settings.moderators
    $('[name="broadcaster"]', panel).checked = history.settings.broadcaster
    $('[name="vip"]', panel).checked = history.settings.vip
    const repliesInput = $('[name="replies"]', panel)
    if (repliesInput) repliesInput.checked = history.settings.replies
    const watchSoundInput = $('[name="watch-sound"]', panel)
    if (watchSoundInput) watchSoundInput.checked = history.settings.watchSound !== false
    const watchDesktopInput = $('[name="watch-desktop-notify"]', panel)
    if (watchDesktopInput) watchDesktopInput.checked = history.settings.watchDesktopNotify === true
    renderTargets(mounted)
    renderVodTimeMode(mounted)
    syncCommunityWatch(mounted)
    if (normalizeVodTimeMode(history.settings.vodTimeMode) === 'broadcast' &&
      history.channel.startsWith('vod:') && !Number.isFinite(history.vodStartTime)) {
      ensureVodStartTime(history)
    }
    captureTree(mounted.scroller, history)
    if (history.enabled) renderMessages(mounted, true)
  }

  let domInitialized = false
  const initDom = () => {
    if (domInitialized || !document.body) return
    domInitialized = true
    const style = document.createElement('style')
    style.textContent = `
      .ttc-toggle { position: relative; display: inline-flex; align-items: center; justify-content: center; flex: 0 0 32px; width: 32px; height: 32px; padding: 0; border: 0; border-radius: 50%; color: inherit; background: transparent; cursor: pointer; }
      .ttc-vod-header { position: relative; box-sizing: border-box; padding-inline: 48px; }
      .ttc-vod-header > .ttc-toggle { position: absolute; inset-inline-end: 8px; inset-block-start: 50%; transform: translateY(-50%); }
      .ttc-toggle:not(:last-child) { margin-right: 8px; }
      .ttc-toggle:hover { background: var(--color-background-button-text-hover, #ffffff22); }
      .ttc-toggle:active { background: var(--color-background-button-text-active, #ffffff33); }
      .ttc-toggle[aria-pressed="true"] { color: var(--color-text-link, #bf94ff); background: var(--color-background-button-text-hover, #ffffff22); }
      .ttc-toggle[data-watch-online="true"], .ttc-toggle[aria-pressed="true"][data-watch-online="true"] { color: #22c55e; background: rgba(34, 197, 94, 0.2); box-shadow: inset 0 0 0 1px rgba(34, 197, 94, 0.55); }
      .ttc-toggle-badge { position: absolute; top: 1px; right: 0; min-width: 15px; height: 15px; padding: 0 3px; box-sizing: border-box; border: 1.5px solid var(--color-background-base, #18181b); border-radius: 999px; color: #052e16; background: #22c55e; font-size: 9px; font-weight: 800; line-height: 12px; text-align: center; pointer-events: none; }
      .ttc-toggle-badge[hidden] { display: none !important; }
      @keyframes ttc-watch-pulse {
        0% { box-shadow: 0 0 0 0 rgba(34, 197, 94, 0.72), inset 0 0 0 1px rgba(34, 197, 94, 0.7); }
        70% { box-shadow: 0 0 0 8px rgba(34, 197, 94, 0), inset 0 0 0 1px rgba(34, 197, 94, 0.55); }
        100% { box-shadow: 0 0 0 0 rgba(34, 197, 94, 0), inset 0 0 0 1px rgba(34, 197, 94, 0.55); }
      }
      @media (prefers-reduced-motion: no-preference) {
        .ttc-toggle[data-watch-pulse="true"] { animation: ttc-watch-pulse 1s ease-out 3; }
      }
      .ttc-toggle:focus-visible, .ttc-panel button:focus-visible, .ttc-panel input:focus-visible { outline: 2px solid #9147ff; outline-offset: -2px; }
      .ttc-visually-hidden:where(:not(:focus-within, :active)) { position: absolute; clip-path: inset(50%); overflow: hidden; width: 1px; height: 1px; margin: -1px; padding: 0; border: 0; white-space: nowrap; }
      .ttc-tooltip { position: fixed; inset: auto; z-index: 2147483647; display: none; overflow: visible; box-sizing: border-box; width: max-content; min-height: 27.6px; margin: 0; padding: 4px 8px; border: 0; border-radius: 4px; color: var(--color-text-tooltip, #0e0e10); background: var(--color-background-tooltip, #ffffff); font-family: Inter, "Noto Sans Arabic", Roobert, "Helvetica Neue", Helvetica, Arial, sans-serif; font-size: 14px; font-weight: 600; line-height: 19.6px; overflow-wrap: break-word; pointer-events: none; }
      .ttc-tooltip::after { position: absolute; top: 50%; right: -4px; width: 8px; height: 8px; background: inherit; content: ''; transform: translateY(-50%) rotate(45deg); }
      .ttc-tooltip[data-placement="bottom"]::after { top: -4px; right: auto; left: 50%; transform: translateX(-50%) rotate(45deg); }
      .ttc-tooltip[data-visible="true"] { display: inline-block; pointer-events: auto; }
      .ttc-host { position: relative; }
      .ttc-active > .ttc-source, .ttc-active.ttc-source { visibility: hidden; pointer-events: none; }
      .ttc-panel { position: absolute; inset: 0; z-index: 2147483647; visibility: visible; pointer-events: auto; display: flex; flex-direction: column; box-sizing: border-box; min-height: 0; max-width: none; max-height: none; margin: 0; padding: 0; border: 0; color: var(--color-text-base, #efeff1); background: var(--color-background-base, #18181b); font-size: 13px; }
      .ttc-panel [hidden]:not([hidden="until-found" i]), .ttc-panel[hidden] { display: none !important; }
      .ttc-toolbar { flex: 0 0 auto; padding: 10px; border-bottom: 1px solid var(--color-border-base, #ffffff22); }
      .ttc-options { display: flex; align-items: center; gap: 6px; flex-wrap: nowrap; font-size: 12px; }
      .ttc-message-search { display: block; margin-top: 8px; }
      .ttc-message-search input[type="search"] { box-sizing: border-box; width: 100%; min-width: 0; height: 30px; padding: 5px 8px; border: 1px solid var(--color-border-base, #ffffff44); border-radius: 4px; color: inherit; background: var(--color-background-input, #ffffff11); font: inherit; }
      .ttc-managing .ttc-message-search { display: none; }
      .ttc-roles { display: flex; align-items: center; gap: 8px 12px; flex-wrap: wrap; flex-shrink: 0; margin-bottom: 12px; }
      .ttc-role { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; }
      .ttc-role label, .ttc-roles input { cursor: pointer; }
      .ttc-roles input { width: 13px; height: 13px; margin: 0; accent-color: #9147ff; }
      .ttc-roles input:focus-visible { outline-offset: 2px; }
      .ttc-count { margin-left: auto; flex-shrink: 0; white-space: nowrap; color: var(--color-text-alt-2, #adadb8); }
      .ttc-users { display: flex; align-items: center; gap: 6px; }
      .ttc-users label { white-space: nowrap; }
      .ttc-users input { display: block; box-sizing: border-box; flex: 1; min-width: 0; width: 100%; padding: 5px 8px; border: 1px solid var(--color-border-base, #ffffff44); border-radius: 4px; color: inherit; background: var(--color-background-input, #ffffff11); font-size: 12px; }
      .ttc-toolbar button, .ttc-latest { padding: 6px 10px; border: 0; border-radius: 4px; color: #fff; background: #9147ff; cursor: pointer; }
      .ttc-users input, .ttc-users button[type="submit"] { box-sizing: border-box; height: 30px; font: inherit; }
      .ttc-users button[type="submit"] { display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; padding: 0 10px; border: 1px solid transparent; border-radius: 4px; font-weight: 600; line-height: 1; }
      .ttc-empty { padding: 16px 12px; color: var(--color-text-alt-2, #adadb8); }
      .ttc-history-status { margin: 0; padding: 8px 12px; color: var(--color-text-alt-2, #adadb8); font-size: 12px; }
      .ttc-list, .ttc-target-list, .ttc-managing > .ttc-toolbar { --ttc-scrollbar-thumb: rgba(255, 255, 255, 0.45); --ttc-scrollbar-track: transparent; scrollbar-color: var(--ttc-scrollbar-thumb) var(--ttc-scrollbar-track); scrollbar-width: auto; overscroll-behavior: contain; }
      :is(.video-chat, .stream-chat) :is(.vod-message, .chat-line__message, [data-a-target="chat-line-message"], [data-test-selector="message-layout"]).ttc-vod-target-line { background: rgba(245, 158, 11, 0.16); background: color-mix(in srgb, #f59e0b 16%, transparent); box-shadow: inset 3px 0 0 #f59e0b; border-radius: 4px; }
      :is(.video-chat, .stream-chat) :is(.vod-message, .chat-line__message, [data-a-target="chat-line-message"], [data-test-selector="message-layout"]).ttc-vod-target-line:hover { background: rgba(245, 158, 11, 0.24); background: color-mix(in srgb, #f59e0b 24%, transparent); }
      :is(.video-chat, .stream-chat) :is(.vod-message, .chat-line__message, [data-a-target="chat-line-message"], [data-test-selector="message-layout"]).ttc-vod-mention-line { background: var(--color-background-button-text-hover, rgba(145, 71, 255, 0.14)); background: color-mix(in srgb, var(--color-text-link, #9147ff) 14%, transparent); box-shadow: inset 3px 0 0 var(--color-text-link, #9147ff); border-radius: 4px; }
      :is(.video-chat, .stream-chat) :is(.vod-message, .chat-line__message, [data-a-target="chat-line-message"], [data-test-selector="message-layout"]).ttc-vod-mention-line:hover { background: var(--color-background-button-text-active, rgba(145, 71, 255, 0.22)); background: color-mix(in srgb, var(--color-text-link, #9147ff) 22%, transparent); }
      :is(.video-chat, .stream-chat) :is(.vod-message, .chat-line__message, [data-a-target="chat-line-message"], [data-test-selector="message-layout"]).ttc-vod-mention-line .mention-fragment { color: var(--color-text-link, #bf94ff); font-weight: 600; }
      @media (prefers-contrast: more) {
        .ttc-list, .ttc-target-list, .ttc-managing > .ttc-toolbar { --ttc-scrollbar-thumb: #ffffff; --ttc-scrollbar-track: #000000; }
        .ttc-toggle:focus-visible, .ttc-panel button:focus-visible, .ttc-panel input:focus-visible, .ttc-replies-toggle:focus-visible { outline: 2px solid currentColor; }
        :is(.video-chat, .stream-chat) :is(.vod-message, .chat-line__message, [data-a-target="chat-line-message"], [data-test-selector="message-layout"]).ttc-vod-target-line { outline: 2px solid currentColor; outline-offset: -2px; box-shadow: inset 4px 0 0 #f59e0b; }
        :is(.video-chat, .stream-chat) :is(.vod-message, .chat-line__message, [data-a-target="chat-line-message"], [data-test-selector="message-layout"]).ttc-vod-mention-line { outline: 1px solid currentColor; outline-offset: -1px; box-shadow: inset 4px 0 0 currentColor; }
      }
      .ttc-list { flex: 1; min-height: 0; overflow: auto; padding: 6px 0; }
      .ttc-message { padding: 5px 10px; overflow-wrap: anywhere; line-height: 1.6; content-visibility: auto; contain-intrinsic-size: auto none auto 30px; }
      .ttc-message.ttc-has-reply { contain-intrinsic-size: auto none auto 52px; }
      .ttc-thread, .ttc-reply-group { padding: 5px 10px; content-visibility: auto; contain-intrinsic-size: auto none auto 30px; }
      .ttc-thread:hover, .ttc-reply-group:hover { background: var(--color-background-button-text-hover, #ffffff11); }
      .ttc-thread-head { overflow-wrap: anywhere; line-height: 1.6; }
      .ttc-thread-head > .ttc-message { display: inline; padding: 0; content-visibility: visible; contain-intrinsic-size: auto; }
      .ttc-thread-head > .ttc-message:hover { background: transparent; }
      .ttc-thread-head > .ttc-message > :last-child:not(.ttc-reply) { display: inline; }
      .ttc-reply { display: flex; align-items: baseline; gap: 4px; margin-bottom: 2px; padding-left: 6px; border-left: 2px solid var(--color-border-base, #ffffff33); color: var(--color-text-alt-2, #adadb8); font-size: 12px; line-height: 1.4; overflow-wrap: anywhere; }
      .ttc-reply::before { content: '↩'; content: '↩' / ''; flex: 0 0 auto; opacity: 0.85; }
      .ttc-reply-text { flex: 1; min-inline-size: 0; }
      .ttc-reply-author { font-weight: 600; }
      .ttc-reply-deleted { font-style: italic; }
      .ttc-orphan-tag { display: inline-block; margin-right: 6px; padding: 0 4px; border-radius: 3px; color: var(--color-text-alt-2, #adadb8); background: var(--color-background-button-text-hover, #ffffff18); font-size: 10px; line-height: 1.4; vertical-align: baseline; }
      .ttc-replies-toggle { display: inline-flex; align-items: center; gap: 3px; margin-left: 6px; padding: 1px 5px; border: 0; border-radius: 4px; color: var(--color-text-link, #bf94ff); background: transparent; font: inherit; font-size: 12px; font-weight: 600; line-height: 1.4; white-space: nowrap; vertical-align: baseline; cursor: pointer; user-select: none; }
      .ttc-replies-toggle:hover { background: var(--color-background-button-text-hover, #ffffff18); }
      .ttc-replies-toggle:focus-visible { outline: 2px solid #9147ff; outline-offset: 1px; }
      .ttc-replies-toggle::before { content: '▸'; content: '▸' / ''; display: inline-block; flex-shrink: 0; font-size: 11px; line-height: 1; }
      .ttc-replies-toggle[aria-expanded="true"]::before { transform: rotate(90deg); }
      @media (prefers-reduced-motion: no-preference) {
        .ttc-replies-toggle::before { transition: transform 0.15s ease; }
      }
      .ttc-replies-list { margin: 4px 0 2px 12px; padding-left: 8px; border-left: 2px solid var(--color-border-base, #ffffff33); }
      .ttc-replies-list > .ttc-message { padding: 3px 6px; }
      .ttc-replies-list > .ttc-message.ttc-has-reply { contain-intrinsic-size: auto none auto 30px; }
      .ttc-replies-list > .ttc-message > .ttc-reply { display: none; }
      .ttc-message[data-date]::before, .ttc-thread[data-date]::before, .ttc-reply-group[data-date]::before { content: attr(data-date); display: block; margin: 2px 0 6px; padding: 2px 0 4px; border-bottom: 1px solid var(--color-border-base, #ffffff22); color: var(--color-text-alt-2, #adadb8); font-size: 11px; font-weight: 600; text-align: center; letter-spacing: 0.04em; }
      .ttc-message:hover { background: var(--color-background-button-text-hover, #ffffff11); }
      .ttc-time { margin-right: 6px; color: var(--color-text-alt-2, #adadb8); font-size: 10px; }
      .ttc-message > img { width: 18px; height: 18px; margin-right: 3px; vertical-align: middle; }
      .ttc-message .chat-image { max-height: 28px; vertical-align: middle; }
      .ttc-latest { position: absolute; bottom: 8px; align-self: center; }
      .ttc-managing > .ttc-toolbar { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow-y: auto; }
      .ttc-managing > .ttc-empty, .ttc-managing > .ttc-list, .ttc-managing > .ttc-latest { display: none !important; }
      .ttc-options { flex-shrink: 0; }
      .ttc-panel .ttc-target-summary { display: inline-flex; align-items: center; gap: 3px; flex-shrink: 0; padding: 0; color: var(--color-text-link, #bf94ff); background: transparent; white-space: nowrap; font: inherit; cursor: pointer; }
      .ttc-target-summary::before { content: '▸'; content: '▸' / ''; }
      .ttc-target-summary[aria-expanded="true"]::before { content: '▾'; content: '▾' / ''; }
      .ttc-targets { margin-top: 12px; flex: 1; min-height: 0; display: flex; flex-direction: column; }
      .ttc-targets > :not(.ttc-target-list) { flex-shrink: 0; }
      .ttc-target-modes { display: flex; gap: 6px; margin-bottom: 8px; }
      .ttc-target-modes button { flex: 1; min-inline-size: 0; padding: 4px 6px; color: inherit; background: var(--color-background-button-text-hover, #ffffff22); font-size: 12px; white-space: nowrap; }
      .ttc-target-modes button[aria-pressed="true"] { color: #fff; background: #9147ff; }
      .ttc-watch-note { margin: 0 0 6px; font-size: 11px; line-height: 1.4; color: var(--color-text-alt-2, #adadb8); }
      .ttc-watch-meta-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 6px; font-size: 11px; color: var(--color-text-alt-2, #adadb8); }
      .ttc-watch-controls { display: flex; align-items: center; gap: 8px 10px; flex-wrap: wrap; margin-bottom: 8px; font-size: 11px; color: var(--color-text-base, #efeff1); }
      .ttc-watch-controls input { width: 13px; height: 13px; margin: 0; accent-color: #9147ff; cursor: pointer; }
      .ttc-watch-sound-test { min-block-size: 22px; padding: 1px 7px; border: 1px solid var(--color-border-base, #ffffff33); border-radius: 4px; color: inherit; background: var(--color-background-button-text-hover, #ffffff22); font: inherit; font-size: 11px; font-weight: 600; cursor: pointer; }
      .ttc-watch-meta { min-inline-size: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .ttc-watch-refresh { flex-shrink: 0; min-block-size: 24px; padding: 2px 8px; border: 1px solid var(--color-border-base, #ffffff33); border-radius: 4px; color: var(--color-text-base, #efeff1); background: var(--color-background-button-text-hover, #ffffff22); font: inherit; font-size: 11px; font-weight: 600; cursor: pointer; }
      .ttc-watch-refresh[aria-disabled="true"] { opacity: 0.6; cursor: default; }
      .ttc-watch-chip:focus-visible, .ttc-watch-refresh:focus-visible, .ttc-watch-sound-test:focus-visible, .ttc-watch-banner-close:focus-visible, .ttc-watch-toast button:focus-visible { outline: 2px solid #9147ff; outline-offset: 1px; }
      .ttc-watch-dot { width: 7px; height: 7px; flex-shrink: 0; border-radius: 50%; border: 1px solid transparent; background: #22c55e; }
      .ttc-watch-bar { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
      .ttc-managing .ttc-watch-bar, .ttc-watch-bar[hidden], .ttc-watch-banner[hidden] { display: none !important; }
      .ttc-watch-banner { position: absolute; top: 6px; inset-inline: 8px; z-index: 20; display: flex; align-items: center; gap: 6px; min-inline-size: 0; padding: 4px 8px; border: 1px solid rgba(34, 197, 94, 0.45); border-radius: 8px; color: var(--color-text-base, #efeff1); background: var(--color-background-base, #18181b); box-shadow: 0 4px 12px rgba(0, 0, 0, 0.35); font-size: 11px; line-height: 1.3; pointer-events: auto; }
      .ttc-watch-banner-label { flex-shrink: 0; font-weight: 700; color: #4ade80; }
      .ttc-watch-banner-list { display: flex; align-items: center; gap: 4px; flex: 1; min-inline-size: 0; flex-wrap: wrap; }
      .ttc-watch-banner-close { flex-shrink: 0; width: 20px; height: 20px; padding: 0; border: 0; border-radius: 4px; color: var(--color-text-alt-2, #adadb8); background: transparent; font-size: 14px; line-height: 20px; text-align: center; cursor: pointer; }
      .ttc-watch-toast-region { position: fixed; inset: 0; z-index: 2147483647; pointer-events: none; }
      .ttc-watch-toast { position: fixed; inset: auto; z-index: 2147483647; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; box-sizing: border-box; max-inline-size: min(340px, calc(100vw - 16px)); margin: 0; padding: 8px 10px; border: 1px solid rgba(34, 197, 94, 0.55); border-radius: 8px; color: var(--color-text-base, #efeff1); background: var(--color-background-base, #18181b); box-shadow: 0 8px 24px rgba(0, 0, 0, 0.48); font-family: inherit; font-size: 12px; line-height: 1.4; pointer-events: auto; }
      .ttc-watch-toast-text { flex: 1 1 auto; min-inline-size: 0; overflow-wrap: anywhere; font-weight: 600; }
      .ttc-watch-toast-action { flex-shrink: 0; min-block-size: 24px; padding: 2px 8px; border: 0; border-radius: 4px; color: #fff; background: #9147ff; font: inherit; font-size: 11px; font-weight: 600; cursor: pointer; }
      .ttc-watch-toast-close { flex-shrink: 0; width: 22px; height: 22px; padding: 0; border: 0; border-radius: 4px; color: var(--color-text-alt-2, #adadb8); background: transparent; font-size: 15px; line-height: 22px; text-align: center; cursor: pointer; }
      .ttc-watch-chip { display: inline-flex; align-items: center; gap: 4px; min-inline-size: 0; max-inline-size: 100%; min-block-size: 24px; padding: 2px 8px; border: 1px solid rgba(34, 197, 94, 0.4); border-radius: 999px; color: var(--color-text-base, #efeff1); background: rgba(34, 197, 94, 0.14); font: inherit; font-size: 11px; line-height: 1.3; cursor: pointer; }
      .ttc-watch-chip[aria-pressed="true"] { border-color: #9147ff; background: rgba(145, 71, 255, 0.24); }
      .ttc-watch-role { flex-shrink: 0; padding: 0 4px; border: 1px solid transparent; border-radius: 3px; font-size: 10px; font-weight: 700; line-height: 1.4; letter-spacing: 0.02em; }
      .ttc-watch-role[data-role="mod"] { color: #22c55e; background: rgba(34, 197, 94, 0.18); }
      .ttc-watch-role[data-role="vip"] { color: #e879f9; background: rgba(224, 5, 185, 0.18); }
      .ttc-watch-role[data-role="live"] { color: #38bdf8; background: rgba(56, 189, 248, 0.18); }
      .ttc-watch-name { min-inline-size: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      @media (hover: hover) {
        .ttc-watch-chip:hover { background: rgba(34, 197, 94, 0.25); }
        .ttc-watch-chip[aria-pressed="true"]:hover { background: rgba(145, 71, 255, 0.34); }
        .ttc-watch-refresh:not([aria-disabled="true"]):hover, .ttc-watch-sound-test:hover, .ttc-watch-banner-close:hover, .ttc-watch-toast-close:hover { background: var(--color-background-button-text-active, #ffffff33); color: var(--color-text-base, #efeff1); }
        .ttc-watch-toast-action:hover { background: #772ce8; }
      }
      @media (prefers-reduced-motion: no-preference) {
        .ttc-watch-chip { transition: background-color 0.15s ease, border-color 0.15s ease; }
        .ttc-watch-toast { transition: opacity 0.18s ease, transform 0.18s ease, display 0.18s, overlay 0.18s; transition-behavior: allow-discrete; }
      }
      @media (prefers-contrast: more) {
        .ttc-toggle[data-watch-online="true"] { outline: 1px solid currentColor; }
        .ttc-watch-chip, .ttc-watch-refresh, .ttc-watch-sound-test, .ttc-watch-banner, .ttc-watch-toast { border-color: currentColor; }
        .ttc-watch-chip:focus-visible, .ttc-watch-refresh:focus-visible, .ttc-watch-sound-test:focus-visible, .ttc-watch-banner-close:focus-visible, .ttc-watch-toast button:focus-visible { outline: 2px solid currentColor; }
      }
      @media (forced-colors: active) {
        .ttc-toggle[data-watch-online="true"] { color: Highlight; forced-color-adjust: none; }
        .ttc-toggle-badge { border-color: ButtonFace; color: HighlightText; background: Highlight; forced-color-adjust: none; }
        .ttc-watch-chip, .ttc-watch-refresh, .ttc-watch-sound-test, .ttc-watch-banner, .ttc-watch-toast { border: 1px solid ButtonText; color: ButtonText; background: ButtonFace; }
        .ttc-watch-chip[aria-pressed="true"] { outline: 2px solid Highlight; }
        .ttc-watch-dot { border-color: ButtonText; background: Highlight; forced-color-adjust: none; }
      }
      .ttc-vod-time-modes { display: inline-flex; align-items: center; gap: 4px; flex-shrink: 0; }
      .ttc-vod-time-modes button { padding: 2px 6px; color: inherit; background: var(--color-background-button-text-hover, #ffffff22); font-size: 11px; line-height: 1.4; white-space: nowrap; }
      .ttc-vod-time-modes button[aria-pressed="true"] { color: #fff; background: #9147ff; }
      .ttc-target-search { display: flex; align-items: center; gap: 6px; margin-top: 8px; white-space: nowrap; }
      .ttc-target-search input { display: block; box-sizing: border-box; flex: 1; min-width: 0; width: 100%; padding: 5px 8px; border: 1px solid var(--color-border-base, #ffffff44); border-radius: 4px; color: inherit; background: var(--color-background-input, #ffffff11); font-size: 12px; }
      .ttc-target-list { list-style: none; padding: 0; margin: 6px 0 0; flex: 1; min-height: 40px; overflow-y: auto; }
      .ttc-target-list li { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 3px 0; }
      .ttc-target-list span { overflow-wrap: anywhere; }
      .ttc-target-list button { flex-shrink: 0; padding: 3px 8px; background: var(--color-background-button-text-hover, #ffffff22); color: inherit; font-size: 11px; }
      .ttc-target-empty, .ttc-target-status { margin: 6px 0 0; font-size: 11px; color: var(--color-text-alt-2, #adadb8); }
      .ttc-target-status:empty { display: none; }
      .right-column--below .chat-room__content > :has(~ [class*="chat-list--"]),
      .right-column--below .chat-room__notifications,
      .right-column--below .chat-room__overlay,
      .right-column--below :is(.chat-input__buttons-container, [data-test-selector="chat-input-buttons-container"]) { display: none !important; }
      .right-column--below .chat-scrollable-area__message-container { padding-top: 0 !important; }
    `
    ;(document.head || document.documentElement).appendChild(style)
    window.addEventListener('storage', event => {
      if (event.key === STORAGE_KEY || event.key === null) syncSettings()
    })
    const handleViewportScroll = event => {
      if (!mounted || (!mounted.inTopLayer && !mounted.tooltipOpen && !mounted.watchToast)) return
      const target = event?.target
      if (target && target.nodeType === 1 && (
        mounted.panel?.contains?.(target) ||
        mounted.scroller?.contains?.(target) ||
        mounted.stream?.contains?.(target)
      )) return
      schedulePanelPosition()
    }
    window.addEventListener('resize', schedulePanelPosition)
    window.addEventListener('scroll', handleViewportScroll, { capture: true, passive: true })
    document.addEventListener('fullscreenchange', schedulePanelPosition)
    const observer = new MutationObserver(mutations => {
      if (mounted?.button.isConnected && mounted.panel.isConnected &&
        mounted.scroller.isConnected && getChannel() === mounted.history.channel) return
      if (mutations.some(mutation => {
        const element = mutation.target.nodeType === 1 ? mutation.target : mutation.target.parentElement
        return !element?.closest('.ttc-panel, .ttc-toggle, .ttc-tooltip, .ttc-watch-banner, .ttc-watch-toast-region, [data-a-target="chat-scroller"], .video-chat__message-list-wrapper')
      })) scheduleRefresh()
    })
    observer.observe(document.body, { childList: true, subtree: true })
    window.addEventListener('popstate', scheduleRefresh)
    try {
      const hist = window.history || (typeof history !== 'undefined' ? history : null)
      if (hist && typeof hist.pushState === 'function' && !hist.pushState.__ttcNavHook) {
        const wrapNav = orig => {
          const wrapped = function (...args) {
            const ret = orig.apply(this, args)
            scheduleRefresh()
            return ret
          }
          wrapped.__ttcNavHook = true
          return wrapped
        }
        hist.pushState = wrapNav(hist.pushState)
        if (typeof hist.replaceState === 'function' && !hist.replaceState.__ttcNavHook) {
          hist.replaceState = wrapNav(hist.replaceState)
        }
      }
    } catch (_) {}
    document.addEventListener('visibilitychange', () => {
      handleMessageVisibility()
      if (document.hidden) {
        if (mounted) stopCommunityWatchTimer(mounted)
        for (const history of histories.values()) {
          if (history.saveQueue?.size || history.deleteQueue?.size) flushHistory(history).catch(() => {})
        }
      } else {
        pruneHistories()
        if (mounted) syncCommunityWatch(mounted)
      }
    })
    window.addEventListener('pagehide', () => { for (const history of histories.values()) flushHistory(history).catch(() => {}) })
    setInterval(() => { if (!document.hidden) pruneHistories() }, 60000)
    // Twitch's SPA can reuse the same chat nodes on pushState without adding DOM.
    let lastPath = location.pathname
    setInterval(() => {
      if (document.hidden || lastPath === location.pathname) return
      lastPath = location.pathname
      scheduleRefresh()
    }, 1000)
    refresh()
  }

  if (document.readyState === 'loading' || !document.body) {
    document.addEventListener?.('DOMContentLoaded', initDom, { once: true })
    window.addEventListener?.('load', initDom, { once: true })
  } else {
    initDom()
  }
})()
