// Twitch Tweaks Extension — Live Chat Tweaks (MAIN world)
// Adapted from TwitchLiveChatTweaks.user.js for MV3 extension runtime.

(() => {
  'use strict'

  if (window.__twitchTweaksExtChat) return
  window.__twitchTweaksExtChat = true

  const ext = window.__twitchTweaksExt || null
  const isChatEnabled = () => !ext || ext.getConfig().chatEnabled !== false

  const MESSAGE_SELECTOR = '[data-a-target="chat-line-message"], .chat-line__message, .vod-message, [data-test-selector="message-layout"]'
  const USER_SELECTOR = '[data-a-target="chat-message-username"], .chat-author__display-name, [data-test-selector="message-author"], [data-test-selector="message-username"]'
  const BODY_SELECTOR = '[data-a-target="chat-line-message-body"], [data-test-selector="message-text"]'
  const STORAGE_KEY = 'twitch-live-chat-tweaks-settings-v1'
  const FAVORITE_EMOTES_KEY = 'twitch-live-chat-tweaks-favorite-emotes-v1'
  const MAX_FAVORITE_EMOTES = 200
  const EMOTE_PICKER_SELECTOR = '[data-a-target="emote-picker"], .emote-picker'
  const PINNED_STREAMERS_KEY = 'twitch-live-chat-tweaks-pinned-streamers-v1'
  const MAX_PINNED_STREAMERS = 200
  const MAX_CHANNELS = 5
  const MAX_DISPLAY_NAMES = 500
  const MAX_DELETED_CACHE = 500
  const CLEARCHAT_HISTORY_WINDOW_MS = 10 * 60 * 1000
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
  const COMMUNITY_PART_GRACE_MS = 3 * 60 * 1000
  const COMMUNITY_RENOTIFY_COOLDOWN_MS = 5 * 60 * 1000
  const WATCH_TITLE_PREFIX_RE = /^🟢(?:\(\d+\))?\s+/
  const COMMUNITY_WATCH_QUERY = 'query($login: String!) { channel(name: $login) { chatters { moderators { login } vips { login } } } }'
  const IRC_WS_URL = 'wss://irc-ws.chat.twitch.tv'
  const IRC_MEMBERSHIP_LINE = /^:([a-z0-9_]{1,25})![a-z0-9_]+@[a-z0-9_]+\.tmi\.twitch\.tv (JOIN|PART) #([a-z0-9_]{1,25})$/i
  const IRC_WELCOME_LINE = /^:tmi\.twitch\.tv 001 ([a-z0-9_]{1,25})\b/i
  const IRC_CLEARMSG_LINE = /^(?:@([^\r\n ]+) )?:tmi\.twitch\.tv CLEARMSG #([a-z0-9_]{1,25})(?: :.*)?$/i
  const IRC_CLEARCHAT_USER_LINE = /^(?:@([^\r\n ]+) )?:tmi\.twitch\.tv CLEARCHAT #([a-z0-9_]{1,25}) :([a-z0-9_]{1,25})\s*$/i
  const MAX_VOD_START_CACHE = 50
  const SAVE_DEBOUNCE_MS = 500
  const ARCHIVE_PRUNE_INTERVAL_MS = 10 * 60 * 1000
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
  const VERIFIED_BADGE = 'd12a2e27-16f6-41d0-ab77-b780518f00a3'
  const RESERVED_PATHS = new Set(['directory', 'downloads', 'settings', 'subscriptions', 'wallet', 'inventory', 'videos', 'popout', 'moderator', 'search', 'p', 'jobs', 'turbo', 'prime'])
  const histories = new Map()
  const vodStartCache = new Map()
  const vodOwnerCache = new Map()
  const vodStartRequests = new Map()
  const communityWatchStates = new Map()
  const deletedMessages = new Map()
  const watchSpeechNotedLines = new WeakMap()
  const watchSpeechNotedIds = new Set()
  const ircMembershipSockets = new WeakSet()
  const ircFilteredEvents = new WeakMap()
  const activeIrcSockets = new Set()
  let ircCurrentUser = ''
  let fiberSelfUserLogin = ''
  let fiberSelfUserDisplayName = ''
  let cachedSelfCookieRaw = null
  let cachedSelfCookieAt = 0
  const SELF_COOKIE_TTL_MS = 10_000
  let cachedSelfCookieIdentity = { login: '', displayName: '' }
  let cachedSelfPatternKey = ''
  let cachedSelfLoginRe = null
  let cachedSelfDisplayRe = null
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
  let onIrcMessageDelete = () => {}
  let onIrcSelfUserChange = () => {}
  let hasActiveWatchUsers = () => false
  const viewDates = new WeakMap()
  const rowAnchorKeys = new WeakMap()
  const normalizeVodTimeMode = value => value === 'broadcast' ? 'broadcast' : 'offset'
  const defaultSettings = () => ({ moderators: true, broadcaster: true, vip: true, verified: true, replies: true, vodTimeMode: 'offset', watchSound: true, users: [], excludedUsers: [], watchUsers: [] })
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
      if (!isChatEnabled()) return origFetch.apply(this, args)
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

  const parseIrcTags = rawTags => {
    const tags = new Map()
    if (typeof rawTags !== 'string' || !rawTags) return tags
    for (const part of rawTags.split(';')) {
      if (!part) continue
      const eq = part.indexOf('=')
      const key = (eq === -1 ? part : part.slice(0, eq)).trim()
      if (!key) continue
      const rawVal = eq === -1 ? '' : part.slice(eq + 1)
      const value = rawVal.replace(/\\([s:\\rn])/g, (_, ch) => {
        if (ch === 's') return ' '
        if (ch === ':') return ';'
        if (ch === 'r') return '\r'
        if (ch === 'n') return '\n'
        return '\\'
      })
      tags.set(key, value)
    }
    return tags
  }

  const formatDeletedDuration = seconds => {
    const total = Math.max(1, Math.floor(seconds))
    if (total < 60) return `${total} 秒`
    if (total < 3600) {
      const mins = Math.floor(total / 60)
      const secs = total % 60
      return secs > 0 ? `${mins} 分 ${secs} 秒` : `${mins} 分鐘`
    }
    const hours = Math.floor(total / 3600)
    const mins = Math.floor((total % 3600) / 60)
    return mins > 0 ? `${hours} 小時 ${mins} 分` : `${hours} 小時`
  }

  const formatDeletedLabel = (reason, duration = null) => {
    if (reason === 'timeout') {
      return Number.isFinite(duration) && duration > 0
        ? `已禁言 ${formatDeletedDuration(duration)}`
        : '已禁言'
    }
    if (reason === 'ban') return '已永久封鎖'
    return '已刪除'
  }

  const recordDeletedMessage = (msgId, info) => {
    const id = typeof msgId === 'string' ? msgId.trim() : ''
    if (!id || !info) return
    deletedMessages.delete(id)
    deletedMessages.set(id, info)
    if (deletedMessages.size > MAX_DELETED_CACHE) {
      deletedMessages.delete(deletedMessages.keys().next().value)
    }
  }

  const processIrcMessageData = (raw, target) => {
    trackIrcSocket(target)
    requestIrcMembershipCap(target)
    const hasWatchLine = raw.includes(' 001 ') || (raw.includes('#') && / (?:JOIN|PART) #/i.test(raw))
    const hasClearLine = raw.includes('#') && / (?:CLEARMSG|CLEARCHAT) #/i.test(raw)
    if (!hasWatchLine && !hasClearLine) return raw
    const hadTrailingCrlf = raw.endsWith('\r\n')
    const lines = raw.split('\r\n')
    if (hadTrailingCrlf && lines.at(-1) === '') lines.pop()
    const kept = []
    let stripped = false
    for (const line of lines) {
      const welcomeMatch = IRC_WELCOME_LINE.exec(line)
      if (welcomeMatch) {
        const selfLogin = String(welcomeMatch[1] || '').trim().toLowerCase()
        if (/^[a-z0-9_]{1,25}$/.test(selfLogin) && selfLogin !== ircCurrentUser) {
          ircCurrentUser = selfLogin
          onIrcSelfUserChange()
        }
        kept.push(line)
        continue
      }
      const clearMsgMatch = IRC_CLEARMSG_LINE.exec(line)
      if (clearMsgMatch) {
        const tags = parseIrcTags(clearMsgMatch[1] || '')
        const channel = String(clearMsgMatch[2] || '').trim().toLowerCase()
        const msgId = String(tags.get('target-msg-id') || '').trim()
        const login = normalizeLogin(tags.get('login') || '')
        onIrcMessageDelete({ type: 'clearmsg', channel, msgId, login, reason: 'deleted', duration: null })
        stripped = true
        continue
      }
      const clearChatMatch = IRC_CLEARCHAT_USER_LINE.exec(line)
      if (clearChatMatch) {
        const tags = parseIrcTags(clearChatMatch[1] || '')
        const channel = String(clearChatMatch[2] || '').trim().toLowerCase()
        const login = normalizeLogin(clearChatMatch[3] || '')
        const rawDuration = tags.get('ban-duration')
        const duration = rawDuration != null && /^\d+$/.test(rawDuration) && Number(rawDuration) > 0
          ? Number(rawDuration) : null
        const reason = duration ? 'timeout' : 'ban'
        onIrcMessageDelete({ type: 'clearchat', channel, msgId: '', login, reason, duration })
        stripped = true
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
      if (!isChatEnabled()) return raw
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
  const nextSiblingElement = node => {
    if (!node) return null
    if ('nextElementSibling' in node) return node.nextElementSibling
    const siblings = node.parentElement?.children
    if (!siblings) return null
    const index = siblings.indexOf(node)
    return index !== -1 ? (siblings[index + 1] || null) : null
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
      const isChannelPath = path.length === 1 || (path.length === 2 && /^(?:videos|home|about|schedule|clips)$/.test(path[1]))
      return isChannelPath && /^[a-z0-9_]{1,25}$/.test(path[0]) && !RESERVED_PATHS.has(path[0]) ? path[0] : ''
    } catch (_) { return '' }
  }

  const setVodOwnerCache = (vodId, login) => {
    const normalized = normalizeLogin(login)
    if (!vodId || !normalized) return ''
    vodOwnerCache.delete(vodId)
    vodOwnerCache.set(vodId, normalized)
    if (vodOwnerCache.size > MAX_VOD_START_CACHE) vodOwnerCache.delete(vodOwnerCache.keys().next().value)
    return normalized
  }

  const getVodOwner = (history = null) => {
    const activeChannel = history?.channel || getChannel()
    const vodId = activeChannel?.startsWith('vod:') ? activeChannel.slice(4) : ''
    let found = ''
    for (const container of $$('.channel-info-content, [data-a-target="user-channel-header-item"], [data-a-target="watch-mode-to-channel-link"]')) {
      for (const link of container.tagName?.toLowerCase() === 'a' ? [container] : $$('a', container)) {
        const login = loginFromHref(link.getAttribute('href'))
        if (login) { found = login; break }
      }
      if (found) break
    }
    if (!found) {
      const parts = location.pathname.toLowerCase().split('/').filter(Boolean)
      if (parts.length >= 3 && parts[1] === 'video' && /^\d+$/.test(parts[2]) &&
        /^[a-z0-9_]{1,25}$/.test(parts[0]) && !RESERVED_PATHS.has(parts[0])) found = parts[0]
    }
    if (!found) found = normalizeLogin(history?.vodOwner) || (vodId ? (vodOwnerCache.get(vodId) || '') : '')
    if (found && vodId) {
      setVodOwnerCache(vodId, found)
      if (history?.channel?.startsWith('vod:')) history.vodOwner = found
    }
    return found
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
    const syncedData = ext?.getSyncedData?.()
    if (syncedData?.hydrated && syncedData.chatSettings && typeof syncedData.chatSettings === 'object' && !Array.isArray(syncedData.chatSettings)) {
      return Object.assign(Object.create(null), syncedData.chatSettings)
    }
    try {
      const raw = localStorage.getItem(STORAGE_KEY)
      if (raw) {
        const value = JSON.parse(raw)
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          return Object.assign(Object.create(null), value)
        }
      }
    } catch (_) {}
    const synced = syncedData?.chatSettings
    if (synced && typeof synced === 'object' && !Array.isArray(synced)) {
      return Object.assign(Object.create(null), synced)
    }
    return Object.create(null)
  }

  const cloneSettings = settings => ({
    moderators: settings.moderators !== false,
    broadcaster: settings.broadcaster !== false,
    vip: settings.vip !== false,
    verified: settings.verified !== false,
    replies: true,
    vodTimeMode: normalizeVodTimeMode(settings.vodTimeMode),
    watchSound: settings.watchSound !== false,
    users: [...(settings.users || [])],
    excludedUsers: [...(settings.excludedUsers || [])],
    watchUsers: [...(settings.watchUsers || [])],
  })

  const loadSettings = (channel = '') => {
    try {
      const stored = readSavedSettings()
      const flat = 'moderators' in stored || 'broadcaster' in stored || 'vip' in stored || 'verified' in stored || 'replies' in stored ||
        'vodTimeMode' in stored || 'watchSound' in stored ||
        Array.isArray(stored.users) || Array.isArray(stored.excludedUsers) ||
        Array.isArray(stored.watchUsers)
      if (flat) {
        globalSettings = {
          moderators: stored.moderators !== false,
          broadcaster: stored.broadcaster !== false,
          vip: stored.vip !== false,
          verified: stored.verified !== false,
          replies: true,
          vodTimeMode: normalizeVodTimeMode(stored.vodTimeMode),
          watchSound: stored.watchSound !== false,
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
        verified: legacyGlobal?.verified ?? legacyChannel?.verified ?? !entries.some(entry => entry.verified === false),
        replies: true,
        vodTimeMode: normalizeVodTimeMode(legacyGlobal?.vodTimeMode ?? legacyChannel?.vodTimeMode ?? entries.find(entry => entry.vodTimeMode === 'broadcast')?.vodTimeMode),
        watchSound: true,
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
      verified: history.settings.verified !== false,
      replies: true,
      vodTimeMode: normalizeVodTimeMode(history.settings.vodTimeMode),
      watchSound: history.settings.watchSound !== false,
      users: normalizeUsers((history.settings.users || []).join(' ')),
      excludedUsers: normalizeUsers((history.settings.excludedUsers || []).join(' ')),
      watchUsers: normalizeUsers((history.settings.watchUsers || []).join(' ')),
    }
    globalSettings = cloneSettings(next)
    for (const item of histories.values()) item.settings = cloneSettings(next)
    if (mounted?.liveHistory) mounted.liveHistory.settings = cloneSettings(next)
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
      ext?.saveChatSettings?.(next)
      return true
    } catch (_) {
      if (typeof ext?.saveChatSettings === 'function') {
        ext.saveChatSettings(next)
        return true
      }
      return false
    }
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
      parentVerified: reply.parentVerified === true,
    }
  }
  const stripLoginSuffix = (name, user) => {
    const cleaned = String(name || '').replace(/\s+/g, ' ').trim()
    if (!cleaned || !user) return cleaned
    const suffix = ` (${user})`
    if (cleaned.toLowerCase().endsWith(suffix)) return cleaned.slice(0, -suffix.length).trim()
    return cleaned
  }
  const rememberUser = (history, user, displayName, { moderator = false, broadcaster = false, vip = false, verified = false, color = '' } = {}, settings = null) => {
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
        verified: Boolean(verified),
        color: nextColor,
      }
      if (nextRole.moderator || nextRole.broadcaster || nextRole.vip || nextRole.verified || nextColor) {
        if (Boolean(prev?.moderator) !== nextRole.moderator ||
          Boolean(prev?.broadcaster) !== nextRole.broadcaster ||
          Boolean(prev?.vip) !== nextRole.vip ||
          Boolean(prev?.verified) !== nextRole.verified) {
          roleChanged = true
        }
        history.knownRoles.delete(login)
        history.knownRoles.set(login, nextRole)
        if (history.knownRoles.size > MAX_DISPLAY_NAMES) {
          for (const [key, entry] of history.knownRoles) {
            if (!entry.moderator && !entry.broadcaster && !entry.vip && !entry.verified) {
              history.knownRoles.delete(key)
              break
            }
          }
        }
      } else {
        if (prev && (prev.moderator || prev.broadcaster || prev.vip || prev.verified)) roleChanged = true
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
      verified: Boolean(verified),
    }, settings))
  }
  const archiveRecord = (history, record) => ({
    scope: history.scope, storageId: record.storageId, id: record.id, user: record.user,
    createdAt: record.createdAt, order: record.order, expiresAt: record.createdAt + RETENTION_MS,
    vodOffset: hasVodOffset(record) ? Math.floor(record.vodOffset) : null,
    broadcastAt: Number.isFinite(record.broadcastAt) ? record.broadcastAt : null,
    moderator: record.moderator, broadcaster: record.broadcaster, vip: record.vip, verified: record.verified,
    reply: sanitizeReply(record.reply),
    deletedReason: record.deletedReason || '',
    deletedDuration: Number.isFinite(record.deletedDuration) && record.deletedDuration > 0 ? Math.floor(record.deletedDuration) : null,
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
            query: 'query($id: ID!) { video(id: $id) { id createdAt publishedAt broadcastType owner { login } } }',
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
        const ownerLogin = normalizeLogin(video.owner?.login)
        if (ownerLogin) setVodOwnerCache(vodId, ownerLogin)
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
      syncDeletedView(this)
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
    const deletedReason = ['deleted', 'timeout', 'ban'].includes(saved.deletedReason) ? saved.deletedReason : ''
    const deletedDuration = deletedReason === 'timeout' && Number.isFinite(saved.deletedDuration) && saved.deletedDuration > 0
      ? Math.floor(saved.deletedDuration) : null
    const fingerprint = typeof saved.fingerprint === 'string' && !saved.fingerprint.startsWith('h:') && saved.fingerprint.includes('\n')
      ? hashFingerprint(saved.fingerprint)
      : saved.fingerprint
    return Object.assign(Object.create(ChatRecordProto), {
      id: saved.id, storageId: saved.storageId, user: saved.user, createdAt: saved.createdAt,
      vodOffset, broadcastAt,
      order: Number.isSafeInteger(saved.order) ? saved.order : 0,
      moderator: saved.moderator === true, broadcaster: saved.broadcaster === true, vip: saved.vip === true, verified: saved.verified === true,
      reply, deletedReason, deletedDuration,
      fingerprint, retained: true,
      _savedTree: packSavedTree(savedTree), _hydratedView: null, _hasView: false,
      _authorName: authorMeta.name, _authorColor: authorMeta.color, _history: history,
    })
  }
  const getViewHistory = state => {
    if (!state?.history) return null
    if (state.history.channel.startsWith('vod:') && state.vodSource === 'live') {
      const owner = getVodOwner(state.history)
      if (owner) {
        if (state.liveHistory?.channel !== owner) state.liveHistory = getHistory(owner)
        return state.liveHistory
      }
    }
    return state.history
  }

  const updateArchiveStatus = history => {
    if (!mounted || getViewHistory(mounted) !== history || !mounted.panel) return
    const status = $('.ttc-history-status', mounted.panel)
    if (!status) return
    if (history.archiveError) status.setAttribute('role', 'status')
    else status.removeAttribute('role')
    status.hidden = history.archiveReady && !history.archiveError
    status.textContent = history.archiveError ? '此瀏覽器無法保存紀錄；目前僅暫存於本次頁面。'
      : history.archiveReady ? '' : '正在載入已保存的紀錄…'
  }

  const flushHistory = async history => {
    if (history.saveTimer) {
      clearTimeout(history.saveTimer)
      history.saveTimer = 0
    }
    if (!history.archiveReady || history.archiveError) return
    if (history.writePromise) {
      try { await history.writePromise } catch (_) {}
      return flushHistory(history)
    }
    if (!history.saveQueue.size && !history.deleteQueue.size) return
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
  }
  const PROVISIONAL_MSG_ID_RE = /^\d{10,16}$/
  const isProvisionalMessageId = id => PROVISIONAL_MSG_ID_RE.test(String(id || ''))
  const PROVISIONAL_RECONCILE_WINDOW_MS = 30_000
  const MAX_TRACKED_NONCES = 200

  const rememberNonce = (history, nonce, record) => {
    if (!history?.nonces || !nonce || !record) return
    history.nonces.delete(nonce)
    if (history.nonces.size >= MAX_TRACKED_NONCES) {
      history.nonces.delete(history.nonces.keys().next().value)
    }
    history.nonces.set(nonce, record)
  }

  const findRecentProvisionalRecord = (history, user, fingerprint, rawFingerprint = fingerprint, now = Date.now()) => {
    const msgs = history?.messages
    if (!msgs?.length || !user || !fingerprint) return null
    for (let i = msgs.length - 1, scanned = 0; i >= 0 && scanned < 60; i--, scanned++) {
      const candidate = msgs[i]
      if (!candidate?.retained) continue
      if (now - candidate.createdAt > PROVISIONAL_RECONCILE_WINDOW_MS) break
      if (candidate.user !== user || !isProvisionalMessageId(candidate.id)) continue
      if (Math.abs(now - candidate.createdAt) <= PROVISIONAL_RECONCILE_WINDOW_MS &&
        (candidate.fingerprint === fingerprint || candidate.fingerprint === rawFingerprint)) {
        return candidate
      }
    }
    return null
  }

  const promoteProvisionalRecord = (history, record, nextId) => {
    if (!history || !record || !nextId || record.id === nextId) return false
    if (record.id && !isProvisionalMessageId(record.id)) return false
    const oldId = record.id
    const oldStorageId = record.storageId
    if (oldId && history.ids?.get(oldId) === record) history.ids.delete(oldId)
    if (oldStorageId && history.byStorageId?.get(oldStorageId) === record) history.byStorageId.delete(oldStorageId)
    if (oldStorageId && oldStorageId !== nextId) {
      history.saveQueue?.delete(oldStorageId)
      history.deleteQueue?.add(oldStorageId)
    }
    record.id = nextId
    record.storageId = nextId
    history.ids?.set(nextId, record)
    history.byStorageId?.set(nextId, record)
    if (record.renderedView) rowAnchorKeys.set(record.renderedView, `msg:${nextId}`)
    if (record._hasView !== false && record._hydratedView) rowAnchorKeys.set(record._hydratedView, `msg:${nextId}`)
    saveRecord(history, record)
    return true
  }

  const dedupeProvisionalArchiveRecords = (records, history) => {
    if (!records.some(item => isProvisionalMessageId(item.id))) return records
    const confirmedByKey = new Map()
    for (const item of records) {
      if (!item.id || isProvisionalMessageId(item.id)) continue
      const key = `${item.user}\0${item.fingerprint || ''}`
      let list = confirmedByKey.get(key)
      if (!list) {
        list = []
        confirmedByKey.set(key, list)
      }
      list.push(item)
    }
    if (!confirmedByKey.size) return records
    const matchedConfirmed = new WeakSet()
    return records.filter(item => {
      if (!isProvisionalMessageId(item.id)) return true
      const candidates = confirmedByKey.get(`${item.user}\0${item.fingerprint || ''}`)
      const match = candidates?.find(confirmed =>
        !matchedConfirmed.has(confirmed) &&
        Math.abs(confirmed.createdAt - item.createdAt) <= PROVISIONAL_RECONCILE_WINDOW_MS
      )
      if (!match) return true
      matchedConfirmed.add(match)
      if (item.storageId) history?.deleteQueue?.add(item.storageId)
      return false
    })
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
    if (typeof indexedDB === 'undefined') {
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
      let records = saved.filter(item => validArchiveRecord(item, history.scope)).sort(compareRecords)
      saved = null
      const restored = []
      const isVod = history.channel.startsWith('vod:')
      if (!isVod) records = dedupeProvisionalArchiveRecords(records, history)
      let deadline = nowMs() + 50
      for (let i = 0; i < records.length; i++) {
        const item = records[i]
        records[i] = null
        if (isVod && item.reply) {
          const isRoleOrTarget = item.moderator === true || item.broadcaster === true || item.vip === true ||
            item.verified === true || matchesTarget(item, history.settings)
          if (!isRoleOrTarget) {
            if (item.storageId) history.deleteQueue.add(item.storageId)
            continue
          }
        }
        let current = item.id ? history.ids.get(item.id) : null
        if (!current && !isVod && item.id && !isProvisionalMessageId(item.id)) {
          const provisional = findRecentProvisionalRecord(history, item.user, item.fingerprint, item.fingerprint, item.createdAt)
          if (provisional && promoteProvisionalRecord(history, provisional, item.id)) current = provisional
        } else if (!current && !isVod && isProvisionalMessageId(item.id)) {
          const liveConfirmed = history.messages.find(record =>
            record.retained && record.id && !isProvisionalMessageId(record.id) &&
            record.user === item.user && record.fingerprint === item.fingerprint &&
            Math.abs(record.createdAt - item.createdAt) <= PROVISIONAL_RECONCILE_WINDOW_MS
          )
          if (liveConfirmed) {
            if (item.storageId) history.deleteQueue.add(item.storageId)
            continue
          }
        }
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
          if (item.deletedReason && !current.deletedReason) {
            current.deletedReason = ['deleted', 'timeout', 'ban'].includes(item.deletedReason) ? item.deletedReason : ''
            current.deletedDuration = current.deletedReason === 'timeout' && Number.isFinite(item.deletedDuration) && item.deletedDuration > 0
              ? Math.floor(item.deletedDuration) : null
            syncDeletedView(current)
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
          verified: record.verified,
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
        const nextVerified = Boolean(record.reply.parentVerified || parentRecord?.verified || known?.verified)
        if (nextParentId !== record.reply.parentId ||
          resolvedUser !== record.reply.parentUser ||
          nextModerator !== record.reply.parentModerator ||
          nextBroadcaster !== record.reply.parentBroadcaster ||
          nextVip !== record.reply.parentVip ||
          nextVerified !== record.reply.parentVerified) {
          record.reply = sanitizeReply({
            ...record.reply,
            parentId: nextParentId,
            parentUser: resolvedUser,
            parentModerator: nextModerator,
            parentBroadcaster: nextBroadcaster,
            parentVip: nextVip,
            parentVerified: nextVerified,
          })
          syncReplyView(record)
          record._searchText = ''
          history.dirty.add(record)
          saveRecord(history, record)
        }
      }
      if (mounted?.history === history && mounted.scroller) captureTree(mounted.scroller, history)
      history.archiveReady = true
      await flushHistory(history)
      if (mounted && getViewHistory(mounted) === history && mounted.history.enabled) renderMessages(mounted, true)
    } catch (_) { history.archiveReady = true; history.archiveError = true }
    updateArchiveStatus(history)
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
    const cachedOwner = vodOwnerCache.get(vodId) || ''
    if (cachedOwner) history.vodOwner = cachedOwner
    if (Number.isFinite(startMs)) {
      history.vodStartTime = startMs
      syncHistoryTimes(history)
      if (mounted && getViewHistory(mounted) === history && mounted.history.enabled) renderMessages(mounted, true)
    }
    if (mounted?.history === history) renderVodHistoryControls(mounted)
    return startMs
  }

  const getHistory = (channel) => {
    let history = histories.get(channel)
    if (!history) {
      history = {
        channel, settings: loadSettings(channel), vodStartTime: null, vodOwner: '', messages: [], nodes: new WeakMap(),
        scope: channel, ids: new Map(), byStorageId: new Map(), nonces: new Map(), knownRoles: new Map(), displayNames: new Map(),
        saveQueue: new Map(), deleteQueue: new Set(), saveTimer: 0,
        archiveReady: false, archiveError: false,
        enabled: false, follow: true, search: '', dirty: new Set(), removed: new Set(),
      }
      history.restorePromise = restoreHistory(history)
      if (channel.startsWith('vod:')) history.vodStartPromise = ensureVodStartTime(history)
    }
    histories.delete(channel)
    histories.set(channel, history)
    if (histories.size > MAX_CHANNELS) {
      const oldest = histories.keys().next().value
      const evicted = histories.get(oldest)
      histories.delete(oldest)
      if (evicted?.saveQueue?.size || evicted?.deleteQueue?.size) {
        Promise.resolve(evicted.restorePromise).then(() => flushHistory(evicted)).catch(() => {})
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
      let sawSelfLogin = false
      let sawSelfDisplay = false
      for (let step = 0; step < 20 && current; step++) {
        const props = current.memoizedProps
        if (props && typeof props === 'object') {
          if (!sawSelfLogin && 'currentUserLogin' in props) {
            sawSelfLogin = true
            fiberSelfUserLogin = typeof props.currentUserLogin === 'string' ? normalizeLogin(props.currentUserLogin) : ''
          }
          if (!sawSelfDisplay && 'currentUserDisplayName' in props) {
            sawSelfDisplay = true
            fiberSelfUserDisplayName = typeof props.currentUserDisplayName === 'string'
              ? props.currentUserDisplayName.replace(/\s+/g, ' ').trim().toLowerCase()
              : ''
          }
        }
        const message = props?.message || props?.msg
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
      parentVerified: Boolean(existing?.parentVerified || (parentRecord ? parentRecord.verified : known?.verified)),
    }
  }

  const getLineAuthorParts = line => {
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
    return { author, authorContainer, user }
  }

  const getLineMessageBody = (line, authorContainer) => {
    const direct = $(BODY_SELECTOR, line)
    if (direct) return direct
    const contentParent = $('[data-a-target="chat-message-text"], .text-fragment, .chat-line__message--emote-button, [data-a-target="chat-message-mention"], .mention-fragment', line)?.parentElement ||
      $('.video-chat__message', line)?.lastElementChild
    return contentParent && contentParent !== authorContainer ? contentParent : null
  }

  const getLineMessageId = (line, user = '', fiber = getReactFiber(line)) => {
    const direct = line?.getAttribute?.('data-id') || line?.getAttribute?.('data-message-id') ||
      line?.getAttribute?.('data-a-id') || line?.id || ''
    if (direct) return direct
    const fiberMsg = readFiberMessage(line, user, fiber)
    return typeof fiberMsg?.id === 'string' ? fiberMsg.id : ''
  }

  const readMessage = (line, channel, history = null, isVod = false) => {
    const { author, authorContainer, user } = getLineAuthorParts(line)
    const body = getLineMessageBody(line, authorContainer)
    if (!user || !author || !body || body.contains?.(author)) return null
    const badges = $$('[data-a-target="chat-badge"] img, img.chat-badge', authorContainer).filter(badge => !body.contains?.(badge))
    const moderator = badges.some(badge =>
      (badge.getAttribute('src') || '').includes(MODERATOR_BADGE) ||
      (badge.getAttribute('srcset') || '').includes(MODERATOR_BADGE) ||
      /^(moderator|管理員(?:徽章)?|モデレーター)$/i.test((badge.getAttribute('alt') || '').trim()))
    const broadcaster = (Boolean(channel) && user === channel) || badges.some(badge =>
      (badge.getAttribute('src') || '').includes(BROADCASTER_BADGE) ||
      (badge.getAttribute('srcset') || '').includes(BROADCASTER_BADGE) ||
      /^(broadcaster|實況主|頻道主|配信者)$/i.test(badge.getAttribute('alt') || ''))
    const vip = badges.some(badge =>
      (badge.getAttribute('src') || '').includes(VIP_BADGE) ||
      (badge.getAttribute('srcset') || '').includes(VIP_BADGE) ||
      /^(vip|vip\s*(?:徽章|バッジ))$/i.test((badge.getAttribute('alt') || '').trim()))
    const verified = badges.some(badge =>
      (badge.getAttribute('src') || '').includes(VERIFIED_BADGE) ||
      (badge.getAttribute('srcset') || '').includes(VERIFIED_BADGE) ||
      /^(?:verified|partner|已驗證|驗證|已認證|認證|合作夥伴|認証済み|パートナー)(?:\s*(?:徽章|バッジ|badge))?$/i.test((badge.getAttribute('alt') || badge.getAttribute('aria-label') || '').trim()))
    const fiber = getReactFiber(line)
    const fiberMsg = readFiberMessage(line, user, fiber)
    const vodLine = Boolean(isVod || line.matches?.('.vod-message') || (!(history?.channel && !history.channel.startsWith('vod:')) && line.closest?.('.video-chat')))
    const vodMeta = vodLine ? readVodMeta(line, user, fiber) : null
    const id = getLineMessageId(line, user, fiber) || vodMeta?.id || ''
    const nonce = typeof fiberMsg?.nonce === 'string' ? fiberMsg.nonce.trim() : ''
    const rawReply = fiberMsg?.reply && typeof fiberMsg.reply === 'object' ? fiberMsg.reply : null
    const domReply = vodLine || (fiberMsg && !rawReply && 'reply' in fiberMsg) ? null : readDomReply(line, authorContainer, body)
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
    let mentionsSelf = false
    if (vodLine) {
      for (const raw of vodMeta?.mentions || []) pushVodMention(mentions, seenMentions, raw)
    }
    const hasFiberParts = Array.isArray(fiberMsg?.messageParts)
    if (hasFiberParts) {
      for (const part of fiberMsg.messageParts) {
        if (part?.type !== 4) continue
        if (typeof part.content?.recipient === 'string') pushVodMention(mentions, seenMentions, part.content.recipient)
        if (part.content?.currentUserMentionRelation === 1) mentionsSelf = true
      }
    } else if (body.children?.length) {
      for (const raw of readVodMentionsFromDom(body)) pushVodMention(mentions, seenMentions, raw)
    }
    return { user, moderator, broadcaster, vip, verified, reply, author, body, badges, id, nonce,
      vodOffset: vodMeta ? vodMeta.vodOffset : null,
      broadcastAt: vodMeta ? vodMeta.broadcastAt : null,
      mentions,
      mentionsSelf,
      hasFiberParts }
  }

  const escapeRegex = str => String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

  const readSelfCookieIdentity = () => {
    const now = Date.now()
    if (cachedSelfCookieAt && now - cachedSelfCookieAt < SELF_COOKIE_TTL_MS) {
      return cachedSelfCookieIdentity
    }
    cachedSelfCookieAt = now
    const rawCookie = String(document.cookie || '')
    if (rawCookie === cachedSelfCookieRaw) return cachedSelfCookieIdentity
    cachedSelfCookieRaw = rawCookie
    let login = ''
    let displayName = ''
    if (rawCookie) {
      for (const part of rawCookie.split(';')) {
        const idx = part.indexOf('=')
        if (idx === -1) continue
        const k = part.slice(0, idx).trim()
        const v = part.slice(idx + 1).trim()
        if (k === 'twilight-user') {
          try {
            const parsed = JSON.parse(decodeURIComponent(v))
            if (!login && parsed?.login) login = normalizeLogin(parsed.login)
            if (!displayName && typeof parsed?.displayName === 'string') {
              displayName = parsed.displayName.replace(/\s+/g, ' ').trim().toLowerCase()
            }
          } catch (_) {}
        } else if (k === 'name' && !login) {
          try { login = normalizeLogin(decodeURIComponent(v)) } catch (_) { login = normalizeLogin(v) }
        }
      }
    }
    cachedSelfCookieIdentity = { login, displayName }
    return cachedSelfCookieIdentity
  }

  const getSelfIdentity = () => {
    const cookieSelf = readSelfCookieIdentity()
    return {
      login: cookieSelf.login || fiberSelfUserLogin || ircCurrentUser || '',
      displayName: cookieSelf.displayName || fiberSelfUserDisplayName || '',
    }
  }

  const getSelfMentionPatterns = self => {
    const key = `${self.login}|${self.displayName}`
    if (key === cachedSelfPatternKey) {
      return { loginRe: cachedSelfLoginRe, displayRe: cachedSelfDisplayRe }
    }
    cachedSelfPatternKey = key
    cachedSelfLoginRe = self.login
      ? new RegExp(`(?<![a-z0-9_])@${escapeRegex(self.login)}(?![a-z0-9_])`, 'i')
      : null
    cachedSelfDisplayRe = self.displayName && self.displayName !== self.login
      ? new RegExp(
        `(?:^|[\\s\\u3000([{「『【（,.:;!?，。！？、：；])@${escapeRegex(self.displayName)}(?=$|[\\s\\u3000)\\]}」』】）,.:;!?~～，。！？、：；])`,
        'i'
      )
      : null
    return { loginRe: cachedSelfLoginRe, displayRe: cachedSelfDisplayRe }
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
      verified: roles.parentVerified,
    }, history.settings)
  }

  const isSelfMentioned = (line, message, history) => {
    if (!line || !message) return false
    const self = getSelfIdentity()
    if (self.login && message.user === self.login) return false
    if (message.mentionsSelf) return true
    if (!message.hasFiberParts && message.body?.children?.length && $('.mention-fragment--recipient', message.body)) return true
    if (message.mentions?.length && (self.login || self.displayName)) {
      for (const raw of message.mentions) {
        const clean = String(raw || '').replace(/^@/, '').trim().toLowerCase()
        if (!clean) continue
        if (self.login && (clean === self.login || resolveMentionUser(raw, history) === self.login)) return true
        if (self.displayName && clean === self.displayName) return true
      }
    }
    if (message.reply) {
      if (self.login && message.reply.parentUser === self.login) return true
      if (self.displayName && message.reply.parentDisplayName &&
        message.reply.parentDisplayName.replace(/\s+/g, ' ').trim().toLowerCase() === self.displayName) {
        return true
      }
    }
    if (self.login || self.displayName) {
      const bodyText = String(message.body?.textContent || '')
      if (bodyText.includes('@')) {
        const { loginRe, displayRe } = getSelfMentionPatterns(self)
        if ((loginRe && loginRe.test(bodyText)) || (displayRe && displayRe.test(bodyText))) return true
      }
    }
    return false
  }

  const VOD_HIGHLIGHT_CLASSES = ['ttc-vod-target-line', 'ttc-vod-mention-line', 'ttc-self-mention-line']

  const applyVodMentionHighlight = (line, message, owner, history, skipPanelCheck = false) => {
    if (!line?.classList) return false
    const nativeLine = isVodNativeLine(line, history, skipPanelCheck) && Boolean(history?.settings)
    const isTarget = Boolean(nativeLine && message && matchesTarget(message, history.settings))
    const notExcluded = Boolean(message && !getLoginSet(history.settings.excludedUsers).has(message.user))
    const isSelfMention = Boolean(nativeLine && message && notExcluded && isSelfMentioned(line, message, history))
    const mentionsTarget = Boolean(
      !isSelfMention &&
      message?.mentions?.length &&
      message.mentions.some(mentionText => matchesVodMentionTarget(mentionText, message.user, owner, history))
    )
    const repliesTarget = Boolean(
      !isSelfMention &&
      !history?.channel?.startsWith('vod:') &&
      matchesReplyTarget(message?.reply, history?.settings)
    )
    const isMention = Boolean(nativeLine && !isSelfMention && !isTarget && notExcluded && (mentionsTarget || repliesTarget))
    line.classList.toggle('ttc-self-mention-line', isSelfMention)
    line.classList.toggle('ttc-vod-target-line', isTarget && !isSelfMention)
    line.classList.toggle('ttc-vod-mention-line', isMention && !isSelfMention)
    return isSelfMention || isTarget || isMention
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

  onIrcSelfUserChange = () => {
    if (!isChatEnabled()) return
    if (mounted?.history && mounted.scroller?.isConnected) {
      syncVodMentionHighlights(mounted.scroller, mounted.history)
    }
  }

  const clearVodMentionHighlights = root => {
    if (!root) return
    for (const cls of VOD_HIGHLIGHT_CLASSES) {
      root.classList?.remove(cls)
      for (const line of $$(`.${cls}`, root)) line.classList?.remove(cls)
    }
  }

  const syncDeletedView = record => {
    if (!record || record._hasView === false || !record.view) return
    const reason = ['deleted', 'timeout', 'ban'].includes(record.deletedReason) ? record.deletedReason : ''
    record.view.classList?.toggle('ttc-deleted-message', Boolean(reason))
    const existing = $('.ttc-deleted-tag', record.view)
    if (!reason) {
      existing?.remove()
      return
    }
    const label = `（${formatDeletedLabel(reason, record.deletedDuration)}）`
    if (existing) {
      existing.textContent = label
      existing.setAttribute('data-ttc-deleted', reason)
      return
    }
    const tag = element('span', {
      class: 'ttc-deleted-tag',
      'data-ttc-deleted': reason,
    }, [label])
    record.view.appendChild(tag)
  }

  const applyNativeDeletedMark = (line, info) => {
    if (!line?.classList || !info) return false
    const reason = ['deleted', 'timeout', 'ban'].includes(info.reason) ? info.reason : 'deleted'
    line.classList.add('ttc-deleted-line')
    const { authorContainer } = getLineAuthorParts(line)
    const body = getLineMessageBody(line, authorContainer)
    const parent = body?.parentElement || line
    const label = `（${formatDeletedLabel(reason, info.duration)}）`
    const existing = $('.ttc-deleted-tag', line)
    if (existing) {
      existing.textContent = label
      existing.setAttribute('data-ttc-deleted', reason)
      return true
    }
    const tag = element('span', {
      class: 'ttc-deleted-tag',
      'data-ttc-deleted': reason,
    }, [label])
    if (body && body.parentElement === parent) parent.insertBefore(tag, nextSiblingElement(body))
    else parent.appendChild(tag)
    return true
  }

  const clearNativeDeletedMarks = root => {
    if (!root) return
    root.classList?.remove('ttc-deleted-line')
    for (const line of $$('.ttc-deleted-line', root)) line.classList?.remove('ttc-deleted-line')
    for (const tag of $$('.ttc-deleted-tag', root)) tag.remove()
  }

  const markRecordDeleted = (record, reason = 'deleted', duration = null, history = null) => {
    if (!record || !record.retained) return false
    const nextReason = ['deleted', 'timeout', 'ban'].includes(reason) ? reason : 'deleted'
    const nextDuration = nextReason === 'timeout' && Number.isFinite(duration) && duration > 0 ? Math.floor(duration) : null
    if (record.deletedReason === nextReason && (record.deletedDuration || null) === nextDuration) return false
    record.deletedReason = nextReason
    record.deletedDuration = nextDuration
    record._searchText = ''
    if (record._hasView !== false) syncDeletedView(record)
    if (history) {
      history.dirty?.add(record)
      saveRecord(history, record)
    }
    return true
  }

  const DELETED_PLACEHOLDER_TEXT_RE = /^(?:<)?(?:message deleted|訊息已刪除|消息已删除|メッセージが削除されました|메시지가 삭제되었습니다)(?:>)?$/i

  const isDeletedPlaceholder = (line, body) => {
    if (!line || !body) return false
    if (line.matches?.('.chat-line__message--deleted')) return true
    if ($('[data-a-target="chat-deleted-message-placeholder"], .chat-line__message--deleted', line)) return true
    if ($('img', body)) return false
    const text = String(body.textContent || '').trim()
    return Boolean(text && DELETED_PLACEHOLDER_TEXT_RE.test(text))
  }

  const matchesTarget = (target, settings) =>
    Boolean(target?.user) &&
    !getLoginSet(settings.excludedUsers).has(target.user) && Boolean(
      (settings.moderators && target.moderator) ||
      (settings.broadcaster && target.broadcaster) ||
      (settings.vip && target.vip) ||
      (settings.verified && target.verified) ||
      getLoginSet(settings.users).has(target.user)
    )

  const isReplyToActiveTarget = (reply, settings) =>
    Boolean(reply?.parentUser) && matchesTarget({
      user: reply.parentUser,
      moderator: Boolean(reply.parentModerator),
      broadcaster: Boolean(reply.parentBroadcaster),
      vip: Boolean(reply.parentVip),
      verified: Boolean(reply.parentVerified),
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
      for (const attr of [...(copy.attributes || [])]) {
        if (attr.name === 'tabindex' || attr.name === 'title' ||
          attr.name.startsWith('on') || attr.name.startsWith('data-')) {
          copy.removeAttribute(attr.name)
        }
      }
      const safeSrc = safeArchiveUrl(copy.getAttribute?.('src') || '')
      if (safeSrc) copy.setAttribute('src', safeSrc)
      else copy.removeAttribute?.('src')
      const safeSet = safeSrcset(copy.getAttribute?.('srcset') || '')
      if (safeSet) copy.setAttribute('srcset', safeSet)
      else copy.removeAttribute?.('srcset')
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
      const safeHref = safeArchiveUrl(link.getAttribute?.('href') || '')
      if (safeHref) {
        link.setAttribute('href', safeHref)
        link.target = '_blank'
        link.rel = 'noopener noreferrer'
      } else {
        link.removeAttribute?.('href')
      }
    }
    for (const img of $$('img', body)) {
      const safeSrc = safeArchiveUrl(img.getAttribute?.('src') || '')
      if (safeSrc) img.setAttribute('src', safeSrc)
      else img.removeAttribute?.('src')
      const safeSet = safeSrcset(img.getAttribute?.('srcset') || '')
      if (safeSet) img.setAttribute('srcset', safeSet)
      else img.removeAttribute?.('srcset')
    }
    row.appendChild(body)
    return row
  }

  let noteWatchChatSpeech = () => {}

  const noteWatchSpeechOnce = (line, message, history, isLiveMutation, deletedInfo = null) => {
    if (!line || !message?.user) return false
    const prevNote = watchSpeechNotedLines.get(line)
    const sameLineMessage = Boolean(
      prevNote &&
      prevNote.user === message.user &&
      (!prevNote.id || !message.id || prevNote.id === message.id)
    )
    const alreadyNoted =
      sameLineMessage ||
      Boolean(message.id && watchSpeechNotedIds.has(message.id))
    watchSpeechNotedLines.set(line, {
      user: message.user,
      id: message.id || prevNote?.id || '',
    })
    if (message.id) {
      watchSpeechNotedIds.delete(message.id)
      if (watchSpeechNotedIds.size >= MAX_DELETED_CACHE) {
        watchSpeechNotedIds.delete(watchSpeechNotedIds.values().next().value)
      }
      watchSpeechNotedIds.add(message.id)
    }
    if (!isLiveMutation || alreadyNoted || deletedInfo || isDeletedPlaceholder(line, message.body)) {
      return false
    }
    noteWatchChatSpeech(message, history)
    return true
  }

  const captureLine = (line, history, deferResync = false, isLiveMutation = false) => {
    const isVod = history.channel.startsWith('vod:')
    const owner = isVod ? getVodOwner() : history.channel
    const message = readMessage(line, owner, history, isVod)
    if (!message) return false
    const learned = rememberUser(history, message.user, message.author.textContent, {
      moderator: message.moderator,
      broadcaster: message.broadcaster,
      vip: message.vip,
      verified: message.verified,
      color: message.author.style?.color || '',
    }, history.settings)
    applyVodMentionHighlight(line, message, owner, history, true)
    if (learned) {
      if (deferResync) history.mentionResyncNeeded = true
      else syncVodMentionHighlights(mounted?.history === history ? mounted.scroller : null, history)
    }
    const deletedInfo = message.id ? deletedMessages.get(message.id) : null
    if (!isVod) noteWatchSpeechOnce(line, message, history, isLiveMutation, deletedInfo)
    if (deletedInfo) applyNativeDeletedMark(line, deletedInfo)
    let previous = message.id ? history.ids.get(message.id) : null
    if (!previous && !isVod && message.nonce) {
      const byNonce = history.nonces?.get(message.nonce)
      if (byNonce?.retained && byNonce.user === message.user &&
        (!byNonce.id || isProvisionalMessageId(byNonce.id) || isProvisionalMessageId(message.id) || byNonce.id === message.id)) {
        previous = byNonce
      }
    }
    if (!previous) {
      const byNode = history.nodes.get(line)
      if (byNode?.retained && byNode.user === message.user &&
        (!message.id || !byNode.id || byNode.id === message.id || (!isVod && isProvisionalMessageId(byNode.id)))) {
        previous = byNode
      }
    }
    // Only retain messages matching the active filter so unchecked roles and
    // excluded accounts do not bloat retained history.
    if (!(previous?.retained && previous.user === message.user) && !matchesFilter(message, history.settings)) return false
    if (previous && previous.user === message.user && previous.retained && isDeletedPlaceholder(line, message.body)) {
      history.nodes.set(line, previous)
      applyNativeDeletedMark(line, { reason: 'deleted', duration: null })
      return markRecordDeleted(previous, 'deleted', null, history)
    }
    const replyKey = message.reply
      ? `${message.reply.parentId}\n${message.reply.parentUser}\n${message.reply.parentDisplayName}\n${message.reply.parentText}\n${message.reply.parentDeleted}\n${message.reply.parentModerator}\n${message.reply.parentBroadcaster}\n${message.reply.parentVip}\n${message.reply.parentVerified}`
      : ''
    const rawFingerprint = `${message.user}\n${message.moderator}\n${message.broadcaster}\n${message.vip}\n${message.verified}\n${replyKey}\n${message.author.textContent}\n${message.body.innerHTML}`
    const fingerprint = hashFingerprint(rawFingerprint)
    if (!previous && !isVod && message.id && !isProvisionalMessageId(message.id)) {
      previous = findRecentProvisionalRecord(history, message.user, fingerprint, rawFingerprint, Date.now())
    }
    if (!isVod && previous && previous.retained && previous.user === message.user &&
      message.id && !isProvisionalMessageId(message.id) &&
      (!previous.id || isProvisionalMessageId(previous.id))) {
      promoteProvisionalRecord(history, previous, message.id)
    }
    if (previous && (previous.fingerprint === fingerprint || previous.fingerprint === rawFingerprint)) {
      history.nodes.set(line, previous)
      if (!isVod && message.nonce) {
        previous.nonce = message.nonce
        rememberNonce(history, message.nonce, previous)
      }
      if (deletedInfo) markRecordDeleted(previous, deletedInfo.reason, deletedInfo.duration, history)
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
      const nextDeletedReason = deletedInfo?.reason || previous.deletedReason || ''
      const nextDeletedDuration = nextDeletedReason === 'timeout'
        ? (deletedInfo?.duration ?? previous.deletedDuration ?? null)
        : null
      record = Object.assign(previous, { moderator: message.moderator,
        broadcaster: message.broadcaster, vip: message.vip, verified: message.verified, reply: message.reply, vodOffset, broadcastAt,
        nonce: !isVod ? (message.nonce || previous.nonce || '') : '',
        deletedReason: nextDeletedReason, deletedDuration: nextDeletedDuration,
        _searchText: '', view, fingerprint })
      if (nextDeletedReason) syncDeletedView(record)
    } else {
      const nextDeletedReason = deletedInfo?.reason || ''
      const nextDeletedDuration = nextDeletedReason === 'timeout' ? (deletedInfo?.duration ?? null) : null
      record = Object.assign(Object.create(ChatRecordProto), {
        id: message.id, user: message.user, moderator: message.moderator,
        broadcaster: message.broadcaster, vip: message.vip, verified: message.verified, reply: message.reply, vodOffset, broadcastAt,
        nonce: !isVod ? (message.nonce || '') : '',
        deletedReason: nextDeletedReason, deletedDuration: nextDeletedDuration,
        _searchText: '', _savedTree: null, _hydratedView: view, _hasView: true, _history: history,
        fingerprint, retained: true,
        storageId: message.id || `${pageKey}-${++anonymousMessage}`,
        createdAt, order: ++messageOrder,
      })
      if (nextDeletedReason) syncDeletedView(record)
      const tail = history.messages.at(-1)
      history.messages.push(record)
      if (hasVodOffset(record) && tail && compareRecords(record, tail) < 0) history.messages.sort(compareRecords)
      if (mounted?.history === history && history.messages.length > RENDER_BATCH_SIZE) {
        const old = history.messages[history.messages.length - RENDER_BATCH_SIZE - 1]
        if (old && !old.renderedView) dehydrateRecord(old, history)
      }
    }
    history.nodes.set(line, record)
    if (record.id) history.ids.set(record.id, record)
    if (!isVod && record.nonce) rememberNonce(history, record.nonce, record)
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
    if (record.nonce && history.nonces?.get(record.nonce) === record) history.nonces.delete(record.nonce)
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
    if (node.nodeType !== 1 || node.closest?.('.ttc-panel, .ttc-watch-banner, .ttc-deleted-tag')) return
    const line = rootMessageLine(node, stopAt)
    if (line) lines.add(line)
    else for (const child of $$(MESSAGE_SELECTOR, node)) {
      const root = rootMessageLine(child, stopAt)
      if (root) lines.add(root)
    }
  }

  const isOwnDeletedTagMutation = mutation => {
    const changed = [...(mutation.addedNodes || []), ...(mutation.removedNodes || [])]
    if (!changed.length) return false
    return changed.every(node =>
      node.nodeType === 1 && (node.matches?.('.ttc-deleted-tag') || Boolean(node.closest?.('.ttc-deleted-tag')))
    )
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
      if (isOwnDeletedTagMutation(mutation)) continue
      for (const node of mutation.addedNodes || []) collectMessageLines(node, lines, stopAt)
      const target = mutation.target.nodeType === 1 ? mutation.target : mutation.target.parentElement
      if (target?.closest?.('.ttc-panel, .ttc-watch-banner, .ttc-deleted-tag')) continue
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
    const viewHistory = getViewHistory(state)
    if (mounted !== state || !state.history.enabled || !viewHistory?.follow || document.hidden || state.followFrame || state.renderFrame) return
    state.followFrame = requestAnimationFrame(() => {
      state.followFrame = 0
      if (mounted !== state || !state.history.enabled || !getViewHistory(state)?.follow || document.hidden) return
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
    if (hasClassInTree(node, 'mention-fragment') || attrInTree(node, 'data-a-target') === 'chat-message-mention' ||
      hasClassInTree(node, 'ttc-deleted-tag')) return ''
    return (Array.isArray(node.children) ? node.children : [])
      .map(child => extractSavedTreeSearchText(child, depth + 1))
      .filter(Boolean)
      .join(' ')
  }
  const extractSearchBodyText = node => {
    if (!node) return ''
    if (node.nodeType === 3 || node.tagName === '#text') return stripSearchMentions(node.textContent)
    if (node.nodeType !== 1) return ''
    if (node.matches?.('.mention-fragment, [data-a-target="chat-message-mention"], .ttc-deleted-tag')) return ''
    if ((node.localName || node.tagName || '').toLowerCase() === 'img') return ''
    return [...(node.childNodes || [])].map(extractSearchBodyText).filter(Boolean).join(' ')
  }
  const messageSearchText = record => {
    if (record._searchText) return record._searchText
    const parts = [record.user]
    if (record._hasView === false && record._savedTree) {
      const savedTree = unpackSavedTree(record._savedTree)
      for (const child of Array.isArray(savedTree?.children) ? savedTree.children : []) {
        if (hasClassInTree(child, 'ttc-time') || hasClassInTree(child, 'ttc-reply') || hasClassInTree(child, 'ttc-deleted-tag')) continue
        if (String(child.tag || '').toLowerCase() === 'strong') {
          parts.push(formatAuthorLabel(treeText(child), record.user))
        } else {
          parts.push(extractSavedTreeSearchText(child))
        }
      }
    } else {
      for (const node of [...(record.view?.childNodes || [])]) {
        if (node.matches?.('.ttc-time, .ttc-reply, .ttc-deleted-tag')) continue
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
  const renderMessageSearch = (state, query, preservedAnchor = null, preserveWindow = false) => {
    const { list, empty, latest } = state
    const history = getViewHistory(state)
    const resetLimit = !preserveWindow && state.searchQuery !== query
    state.searchQuery = query
    if (resetLimit || !Number.isFinite(state.searchRenderLimit)) state.searchRenderLimit = RENDER_BATCH_SIZE
    const limit = Math.max(RENDER_BATCH_SIZE, state.searchRenderLimit)
    const anchor = preservedAnchor || (state.inSearchMode && !history.follow ? captureViewportAnchor(state) : null)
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
    let start = Math.max(0, hits.length - limit)
    if (preserveWindow && preservedAnchor?.key?.startsWith('msg:')) {
      const anchorId = preservedAnchor.key.slice(4)
      const anchorIdx = hits.findIndex(r => r.storageId === anchorId)
      if (anchorIdx !== -1 && anchorIdx < start) {
        start = anchorIdx
        state.searchRenderLimit = hits.length - start
      }
    }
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
      const viewHistory = getViewHistory(state)
      const parentDateKey = getRecordDateKey(parentRecord, viewHistory)
      if (parentDateKey) viewDates.set(wrapper, parentDateKey)
      else viewDates.delete(wrapper)
      syncDateMarker(wrapper, adjacentDatedRow(wrapper, -1))
    } else {
      orphanRow = makeOrphanParentView(sampleReply, getViewHistory(state))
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
        const viewHistory = getViewHistory(state)
        const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40
        if (next && !nearBottom) {
          cancelListFollow(state)
          viewHistory.follow = false
          state.latest.hidden = false
        } else if (!next && nearBottom && viewHistory.follow) {
          state.followScrollTop = list.scrollTop
        }
      }
    })
    panel.addEventListener('beforematch', () => {
      state.openReplyThreads.add(key)
      setDrawerOpen(drawer, true)
      if (mounted === state) {
        cancelListFollow(state)
        getViewHistory(state).follow = false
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
        const parentDateKey = getRecordDateKey(drawer.parentRecord, state.renderedHistory || getViewHistory(state))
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
      const record = getViewHistory(state)?.byStorageId?.get(key.slice(4))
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
      if (Number.isFinite(anchor.top) && Math.abs(list.scrollTop - anchor.top) > 0.5) {
        list.scrollTop = Math.max(0, anchor.top)
      }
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

  const renderMessages = (state, rebuild = false, preservedAnchor = null, preserveWindow = false) => {
    cancelMessageRender(state)
    cancelListFollow(state)
    const { list, empty, latest } = state
    const history = getViewHistory(state)
    const query = normalizeSearch(history.search)
    if (query) { renderMessageSearch(state, query, preservedAnchor, preserveWindow); return }
    if (state.inSearchMode) releaseMessageViews(state)
    const viewingLiveFromVod = state.history.channel.startsWith('vod:') && state.vodSource === 'live'
    empty.textContent = viewingLiveFromVod
      ? `此瀏覽器尚未保存 ${history.channel} 頻道 7 天內的直播篩選紀錄。`
      : '尚無符合條件的發言。新增目標帳號後開始收集。'
    state.replyDrawers ||= new Map()
    state.openReplyThreads ||= new Set()
    state.targetReplyRefs ||= new Map()
    const filterKey = JSON.stringify({ ...history.settings, watchUsers: undefined, watchSound: undefined })
    const contextChanged = state.renderedHistory !== history || state.filterKey !== filterKey
    if (contextChanged && !preserveWindow) state.renderLimit = RENDER_BATCH_SIZE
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
      let start = Math.max(0, matching.length - state.renderLimit)
      if (preserveWindow && preservedAnchor?.key?.startsWith('msg:')) {
        const anchorId = preservedAnchor.key.slice(4)
        const anchorIdx = matching.findIndex(r => r.storageId === anchorId)
        if (anchorIdx !== -1 && anchorIdx < start) {
          start = anchorIdx
          state.renderLimit = matching.length - start
        }
      }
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
    const viewHistory = getViewHistory(state)
    if (!state?.hasOlderMessages || !state.history?.enabled || !viewHistory || state.panel?.hidden || state.loadingOlder) return false
    state.loadingOlder = true
    try {
      const anchor = captureViewportAnchor(state)
      viewHistory.follow = false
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
    const activeHistory = state.renderedHistory || getViewHistory(state) || state.history
    for (const record of new Set([...(activeHistory?.messages || []), ...(activeHistory?.removed || []), ...(state.searchShown || [])])) {
      record.renderedView?.remove()
      record.renderedView = null
      record.visible = false
      record.replyThreadKey = ''
      record.orphanParentKey = ''
      record.targetReplyRefId = ''
      if (record._hasView !== false) record.view?.classList?.remove('ttc-has-replies')
      if (!state.history.enabled) dehydrateRecord(record, record._history || activeHistory)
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
    activeHistory?.removed?.clear()
  }

  const handleMessageVisibility = () => {
    if (!mounted) return
    if (document.hidden) { cancelMessageRender(mounted); cancelListFollow(mounted) }
    else {
      const viewHistory = getViewHistory(mounted)
      if (viewHistory?.dirty.size || viewHistory?.removed.size || viewHistory?.search) scheduleMessageRender(mounted)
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
  let watchAudioResumePending = null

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
        if (!force && watchAudioResumePending?.ctx === ctx && triggeredAt - watchAudioResumePending.at < 1500) {
          return true
        }
        const pending = { ctx, at: triggeredAt }
        watchAudioResumePending = pending
        Promise.resolve(ctx.resume()).then(() => {
          if (watchAudioResumePending !== pending) return
          watchAudioResumePending = null
          if (ctx.state === 'running' && Date.now() - triggeredAt < 1500) scheduleWatchChime(ctx)
        }).catch(() => {
          if (watchAudioResumePending === pending) watchAudioResumePending = null
        })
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
        ircOnline: new Map(),
        chatSeen: new Map(),
        partedAt: new Map(),
        online: [],
        notifiedOnline: new Set(),
        offlineSince: new Map(),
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
    const channelOwner = watchState.channel || ''
    const now = Date.now()
    for (const [login, entry] of [...watchState.chatSeen.entries()]) {
      if (!watchSet.has(login) || login === channelOwner || !entry || now - entry.seenAt > COMMUNITY_CHAT_SEEN_TTL_MS) {
        watchState.chatSeen.delete(login)
      }
    }
    for (const [login, joinedAt] of [...watchState.ircOnline.entries()]) {
      if (!watchSet.has(login) || login === channelOwner || !Number.isFinite(joinedAt) || now - joinedAt > COMMUNITY_CHAT_SEEN_TTL_MS) {
        watchState.ircOnline.delete(login)
      }
    }
    for (const [login, partedAt] of [...watchState.partedAt.entries()]) {
      if (!watchSet.has(login) || login === channelOwner || !Number.isFinite(partedAt) || now - partedAt > COMMUNITY_PART_GRACE_MS) {
        watchState.partedAt.delete(login)
      }
    }
    if (!watchSet.size) {
      watchState.online = []
      watchState.notifiedOnline.clear()
      watchState.offlineSince.clear()
      watchState.partedAt.clear()
      return watchState.online
    }
    const matches = []
    for (const login of watchSet) {
      if (login === channelOwner) continue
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
    const onlineLogins = new Set(matches.map(item => item.login))
    for (const login of [...watchState.notifiedOnline]) {
      if (!watchSet.has(login) || login === channelOwner) {
        watchState.notifiedOnline.delete(login)
        watchState.offlineSince.delete(login)
        continue
      }
      const since = watchState.offlineSince.get(login)
      if (Number.isFinite(since) && now - since >= COMMUNITY_RENOTIFY_COOLDOWN_MS) {
        watchState.notifiedOnline.delete(login)
        watchState.offlineSince.delete(login)
        continue
      }
      if (onlineLogins.has(login)) {
        watchState.offlineSince.delete(login)
      } else if (!Number.isFinite(since)) {
        watchState.offlineSince.set(login, now)
      }
    }
    for (const login of [...watchState.offlineSince.keys()]) {
      if (!watchState.notifiedOnline.has(login)) watchState.offlineSince.delete(login)
    }
    watchState.online = matches
    return matches
  }

  const notifyNewOnlineUsers = (watchState, state = mounted) => {
    if (!watchState?.online?.length) return false
    const newlyOnline = watchState.online.filter(item => !watchState.notifiedOnline.has(item.login))
    if (!newlyOnline.length) return false
    for (const item of newlyOnline) {
      watchState.notifiedOnline.add(item.login)
      watchState.offlineSince.delete(item.login)
    }
    const activeState = state?.history?.channel === watchState.channel ? state : null
    const activeSettings = activeState?.history?.settings || globalSettings
    if (activeSettings?.watchSound !== false) playCommunityWatchSound()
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
        if (errors.length > 0) {
          watchState.lastError = 'error'
          return null
        }
        const chatters = payload?.data?.channel?.chatters
        if (!chatters || typeof chatters !== 'object' ||
          !Array.isArray(chatters.moderators) || !Array.isArray(chatters.vips)) {
          watchState.lastError = 'error'
          return null
        }
        const prevChatters = new Set([...watchState.moderators, ...watchState.vips])
        const now = Date.now()
        const rawMods = new Set()
        for (const entry of Array.isArray(chatters.moderators) ? chatters.moderators : []) {
          const login = normalizeLogin(entry?.login)
          if (login) rawMods.add(login)
        }
        const rawVips = new Set()
        for (const entry of Array.isArray(chatters.vips) ? chatters.vips : []) {
          const login = normalizeLogin(entry?.login)
          if (login) rawVips.add(login)
        }
        for (const [login, partedAt] of [...watchState.partedAt.entries()]) {
          if (now - partedAt > COMMUNITY_PART_GRACE_MS || (!rawMods.has(login) && !rawVips.has(login))) {
            watchState.partedAt.delete(login)
          }
        }
        const nextMods = new Set([...rawMods].filter(login => !watchState.partedAt.has(login)))
        const nextVips = new Set([...rawVips].filter(login => !watchState.partedAt.has(login)))
        watchState.moderators = nextMods
        watchState.vips = nextVips
        for (const login of prevChatters) {
          if (!nextMods.has(login) && !nextVips.has(login)) {
            watchState.ircOnline.delete(login)
            watchState.chatSeen.delete(login)
          }
        }
        watchState.lastCheckedAt = now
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

  const getToggleTooltipText = () => TOOLTIP_TEXT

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
  let watchBaseTitle = ''
  let watchLastAppliedTitle = ''

  const syncWatchDocumentTitle = state => {
    const online = state ? getWatchOnlineList(state) : []
    ext?.updateWatchStatus?.(state?.history?.channel || '', online.length)
    if (typeof document === 'undefined' || typeof document.title !== 'string') return
    const currentTitle = document.title
    if (!watchBaseTitle || currentTitle !== watchLastAppliedTitle) {
      watchBaseTitle = currentTitle.replace(WATCH_TITLE_PREFIX_RE, '')
    }
    const baseTitle = watchBaseTitle
    if (!state || !online.length) {
      watchTitleObserver?.disconnect()
      watchTitleObserver = null
      watchBaseTitle = ''
      watchLastAppliedTitle = ''
      if (currentTitle !== baseTitle) document.title = baseTitle
      return
    }
    const nextTitle = `🟢 ${baseTitle}`
    watchLastAppliedTitle = nextTitle
    if (currentTitle !== nextTitle) document.title = nextTitle
    const titleEl = $('title', document.head || document)
    if (titleEl && !watchTitleObserver && typeof MutationObserver === 'function') {
      watchTitleObserver = new MutationObserver(() => {
        if (mounted) syncWatchDocumentTitle(mounted)
      })
      watchTitleObserver.observe(titleEl, { childList: true, characterData: true, subtree: true })
    }
  }

  const ensureWatchBanner = state => {
    if (!state?.header && !state?.host) return null
    if (state.watchBanner) return state.watchBanner
    const banner = element('div', {
      class: 'ttc-watch-banner',
      role: 'region',
      'aria-label': '社群監控在線狀態',
      hidden: '',
    }, [
      element('div', { class: 'ttc-watch-banner-list' }),
    ])
    const list = $('.ttc-watch-banner-list', banner)
    list?.addEventListener('wheel', event => {
      if (list.scrollWidth > list.clientWidth && event.deltaY) {
        list.scrollLeft += event.deltaY
        event.preventDefault()
      }
    }, { passive: false })
    state.watchBanner = banner
    state.watchBannerList = list
    const headerParent = state.header?.parentElement
    if (headerParent) {
      let nextSibling = state.header.nextElementSibling || state.header.nextSibling || null
      if (!nextSibling && Array.isArray(headerParent.children)) {
        const index = headerParent.children.indexOf(state.header)
        if (index !== -1) nextSibling = headerParent.children[index + 1] || null
      }
      headerParent.insertBefore(banner, nextSibling)
    } else {
      state.host.appendChild(banner)
    }
    return banner
  }

  const renderWatchBanner = state => {
    if (!state?.history) return
    const online = getWatchOnlineList(state)
    const show = Boolean(
      !state.history.channel.startsWith('vod:') &&
      online.length > 0 &&
      !state.history.enabled
    )
    if (!show) {
      state.header?.classList?.remove('ttc-header-merged')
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
      const roleKey = item.role.toLowerCase()
      const roleLabel = formatWatchRoleLabel(item.role)
      const chip = element('span', {
        class: 'ttc-watch-banner-item',
        'data-role': roleKey,
        'aria-label': `${roleLabel} ${item.login}`,
      }, [
        element('span', { class: 'ttc-watch-role-dot', 'data-role': roleKey, 'aria-hidden': 'true' }),
        element('span', { class: 'ttc-watch-name' }, [item.login]),
      ])
      state.watchBannerList.appendChild(chip)
    }
    state.header?.classList?.add('ttc-header-merged')
    banner.hidden = false
  }

  const syncMessageSearchClear = state => {
    if (state?.messageSearchClear) state.messageSearchClear.hidden = !(state.messageSearch?.value)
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
      } else {
        state.button.removeAttribute('data-watch-online')
        state.button.removeAttribute('data-watch-count')
        state.button.setAttribute('aria-label', '切換指定用戶聊天室')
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
          syncMessageSearchClear(state)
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
    if (!message?.user || !channel || channel.startsWith('vod:') || message.user === channel) return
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
    watchState.partedAt.delete(message.user)
    watchState.chatSeen.set(message.user, { role: resolvedRole, seenAt: now })
    recomputeWatchMatches(watchState, history.settings)
    if (mounted?.history === history) {
      notifyNewOnlineUsers(watchState)
      renderCommunityWatchBadge(mounted)
      if (mounted.targetMode === 'watch') renderTargets(mounted)
    }
  }

  onIrcMembershipEvent = (channel, login, verb) => {
    if (!channel || channel.startsWith('vod:') || !login || login === channel) return
    const activeSettings = mounted?.history?.channel === channel ? mounted.history.settings : globalSettings
    const watchSet = getLoginSet(activeSettings?.watchUsers)
    const watchState = getCommunityWatchState(channel)
    if (!watchState) return
    if (verb === 'JOIN') {
      if (!watchSet.has(login)) return
      watchState.partedAt.delete(login)
      watchState.ircOnline.set(login, Date.now())
    } else if (verb === 'PART') {
      const removedIrc = watchState.ircOnline.delete(login)
      const removedChat = watchState.chatSeen.delete(login)
      const removedMod = watchState.moderators.delete(login)
      const removedVip = watchState.vips.delete(login)
      if (!removedIrc && !removedChat && !removedMod && !removedVip) return
      watchState.partedAt.set(login, Date.now())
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

  let pendingDeletedFrame = 0
  const pendingDeletedMarks = new Map()
  const MAX_PENDING_DELETED_MARKS = 100

  const syncDeletedLinesInScroller = (scroller, matchFn, info, matchedIds = null) => {
    if (!scroller) return false
    const lines = new Set()
    collectMessageLines(scroller, lines, scroller.parentElement || null)
    let matched = false
    for (const line of lines) {
      if (!matchFn(line)) continue
      applyNativeDeletedMark(line, info)
      const id = getLineMessageId(line)
      if (id) {
        if (matchedIds) matchedIds.add(id)
        if (!deletedMessages.has(id)) recordDeletedMessage(id, info)
      }
      matched = true
    }
    return matched
  }

  const flushPendingDeletedMarks = () => {
    pendingDeletedFrame = 0
    if (!pendingDeletedMarks.size) return
    const queued = [...pendingDeletedMarks.values()]
    pendingDeletedMarks.clear()
    const scroller = mounted?.scroller
    const activeChannel = mounted?.history?.channel
    if (!scroller || !activeChannel) return
    const queuedById = new Map()
    for (const entry of queued) {
      if (entry.channel === activeChannel && entry.msgId) {
        queuedById.set(entry.msgId, entry.info)
      }
    }
    if (!queuedById.size) return
    const lines = new Set()
    collectMessageLines(scroller, lines, scroller.parentElement || null)
    for (const line of lines) {
      const id = getLineMessageId(line)
      if (!id) continue
      const info = queuedById.get(id)
      if (!info) continue
      applyNativeDeletedMark(line, info)
      if (!deletedMessages.has(id)) recordDeletedMessage(id, info)
    }
  }

  const queuePendingDeletedMark = (channel, msgId, info) => {
    if (!channel || !msgId || !info || typeof requestAnimationFrame !== 'function') return
    const key = `${channel}\0${msgId}`
    pendingDeletedMarks.delete(key)
    if (pendingDeletedMarks.size >= MAX_PENDING_DELETED_MARKS) {
      pendingDeletedMarks.delete(pendingDeletedMarks.keys().next().value)
    }
    pendingDeletedMarks.set(key, { channel, msgId, info })
    if (!pendingDeletedFrame) {
      pendingDeletedFrame = requestAnimationFrame(flushPendingDeletedMarks)
    }
  }

  onIrcMessageDelete = ({ type, channel, msgId = '', login = '', reason = 'deleted', duration = null } = {}) => {
    if (!channel || channel.startsWith('vod:')) return
    const info = {
      reason: ['deleted', 'timeout', 'ban'].includes(reason) ? reason : 'deleted',
      duration: reason === 'timeout' && Number.isFinite(duration) && duration > 0 ? Math.floor(duration) : null,
      at: Date.now(),
    }
    if (type === 'clearmsg' && msgId) recordDeletedMessage(msgId, info)
    const activeState = mounted?.history?.channel === channel ? mounted : null
    const matchedClearchatIds = type === 'clearchat' ? new Set() : null
    if (activeState?.scroller) {
      if (type === 'clearmsg' && msgId) {
        const hit = syncDeletedLinesInScroller(activeState.scroller, line => getLineMessageId(line) === msgId, info)
        if (!hit) queuePendingDeletedMark(channel, msgId, info)
      } else if (type === 'clearchat' && login) {
        syncDeletedLinesInScroller(activeState.scroller, line => getLineAuthorParts(line).user === login, info, matchedClearchatIds)
      }
    }
    const history = histories.get(channel)
    if (!history) return
    let updated = false
    if (type === 'clearmsg' && msgId) {
      const record = history.ids?.get(msgId)
      if (record) updated = markRecordDeleted(record, info.reason, info.duration, history) || updated
    } else if (type === 'clearchat' && login) {
      const recentCutoff = info.at - CLEARCHAT_HISTORY_WINDOW_MS
      for (const record of history.messages) {
        if (record.user !== login || !record.retained || record.deletedReason) continue
        const inLiveScroller = Boolean(record.id && matchedClearchatIds?.has(record.id))
        const isRecent = Number.isFinite(record.createdAt) && record.createdAt >= recentCutoff
        if (!inLiveScroller && !isRecent) continue
        updated = markRecordDeleted(record, info.reason, info.duration, history) || updated
      }
    }
    if (updated && activeState) scheduleMessageRender(activeState)
  }

  let favoriteEmotesCache = null
  let favoriteEmotesRevision = 0
  let favoritePickerSyncFrame = 0
  let favoriteStatusTimer = 0
  let lastFavoriteStatus = null
  const boundPickerInputs = new WeakSet()

  const sanitizeFavoriteEmote = raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const code = typeof raw.code === 'string' ? raw.code.trim() : ''
    if (!code || code.length > 100 || /[\r\n]/.test(code)) return null
    const src = safeArchiveUrl(raw.src)
    if (!src) return null
    const id = typeof raw.id === 'string' ? raw.id.trim().slice(0, 120) : ''
    const srcset = safeSrcset(raw.srcset || '')
    return { code, id, src, srcset }
  }

  const loadFavoriteEmotes = () => {
    if (favoriteEmotesCache) return favoriteEmotesCache.map(item => ({ ...item }))
    const syncedData = ext?.getSyncedData?.()
    let parsed = syncedData?.hydrated && Array.isArray(syncedData.favoriteEmotes)
      ? syncedData.favoriteEmotes
      : null
    if (!Array.isArray(parsed)) {
      try {
        const raw = localStorage.getItem(FAVORITE_EMOTES_KEY)
        if (raw) parsed = JSON.parse(raw)
      } catch (_) {}
    }
    if (!Array.isArray(parsed) && Array.isArray(syncedData?.favoriteEmotes)) {
      parsed = syncedData.favoriteEmotes
    }
    if (!Array.isArray(parsed)) {
      return []
    }
    const seen = new Set()
    const clean = []
    for (const item of parsed) {
      const sanitized = sanitizeFavoriteEmote(item)
      if (!sanitized || seen.has(sanitized.code)) continue
      seen.add(sanitized.code)
      clean.push(sanitized)
      if (clean.length >= MAX_FAVORITE_EMOTES) break
    }
    favoriteEmotesCache = clean
    return clean.map(item => ({ ...item }))
  }

  const saveFavoriteEmotes = list => {
    const seen = new Set()
    const next = []
    for (const item of Array.isArray(list) ? list : []) {
      const sanitized = sanitizeFavoriteEmote(item)
      if (!sanitized || seen.has(sanitized.code)) continue
      seen.add(sanitized.code)
      next.push(sanitized)
      if (next.length >= MAX_FAVORITE_EMOTES) break
    }
    favoriteEmotesCache = next
    favoriteEmotesRevision++
    try {
      localStorage.setItem(FAVORITE_EMOTES_KEY, JSON.stringify(next))
      ext?.saveFavoriteEmotes?.(next)
      return true
    } catch (_) {
      if (typeof ext?.saveFavoriteEmotes === 'function') {
        ext.saveFavoriteEmotes(next)
        return true
      }
      return false
    }
  }

  const toggleFavoriteEmote = emote => {
    const current = loadFavoriteEmotes()
    const code = typeof emote === 'string' ? emote.trim() : String(emote?.code || '').trim()
    if (!code) return { added: false, list: current }
    const existingIndex = current.findIndex(item => item.code === code)
    if (existingIndex !== -1) {
      const next = current.filter((_, index) => index !== existingIndex)
      saveFavoriteEmotes(next)
      return { added: false, list: next }
    }
    const sanitized = sanitizeFavoriteEmote(emote)
    if (!sanitized) return { added: false, list: current }
    const next = [...current.slice(-(MAX_FAVORITE_EMOTES - 1)), sanitized]
    saveFavoriteEmotes(next)
    return { added: true, list: next }
  }

  let draggedFavEmoteCode = ''

  const reorderFavoriteEmote = (fromCode, toCode) => {
    const current = loadFavoriteEmotes()
    const from = String(fromCode || '').trim()
    const to = String(toCode || '').trim()
    if (!from || !to || from === to) return { moved: false, list: current }
    const fromIndex = current.findIndex(item => item.code === from)
    const toIndex = current.findIndex(item => item.code === to)
    if (fromIndex === -1 || toIndex === -1 || fromIndex === toIndex) return { moved: false, list: current }
    const next = [...current]
    const [item] = next.splice(fromIndex, 1)
    next.splice(toIndex, 0, item)
    saveFavoriteEmotes(next)
    return { moved: true, list: next }
  }

  const showFavoriteStatus = text => {
    clearTimeout(favoriteStatusTimer)
    favoriteStatusTimer = 0
    if (!text) {
      lastFavoriteStatus = null
      return
    }
    lastFavoriteStatus = { text, expiresAt: Date.now() + 2000 }
    favoriteStatusTimer = setTimeout(() => {
      favoriteStatusTimer = 0
      lastFavoriteStatus = null
      syncEmotePickers(true)
    }, 2000)
  }

  const extractEmoteMetaFromButton = btn => {
    if (!btn || btn.nodeType !== 1) return null
    if (btn.closest?.('.ttc-fav-emotes, [role="tablist"], .emote-picker__tabs, .emote-picker__header')) return null
    const img = btn.tagName?.toLowerCase() === 'img' ? btn : $('img', btn)
    if (!img) return null
    const src = String(img.getAttribute?.('src') || '').trim()
    const isKnownEmote = Boolean(
      btn.matches?.('[data-a-target="emote-picker-emote"], .emote-button, .emote-picker__emote-link') ||
      img.matches?.('.emote-picker__emote-image, .chat-image') ||
      btn.getAttribute?.('data-a-emote-id') ||
      btn.getAttribute?.('data-a-emote-name') ||
      btn.getAttribute?.('data-emote-name') ||
      /(?:static-cdn\.jtvnw\.net\/emoticons\/|cdn\.7tv\.app\/emote\/|cdn\.betterttv\.net\/emote\/|cdn\.frankerfacez\.com\/emote\/)/i.test(src)
    )
    if (!isKnownEmote) return null
    const code = String(
      img.getAttribute?.('alt') ||
      btn.getAttribute?.('data-a-emote-name') ||
      btn.getAttribute?.('data-emote-name') ||
      btn.getAttribute?.('aria-label') ||
      ''
    ).trim()
    if (!code || code.length > 100 || /[\r\n]/.test(code)) return null
    return { btn, img, src, code }
  }

  const extractEmoteCodeFast = btn => extractEmoteMetaFromButton(btn)?.code || ''

  const extractEmoteFromElement = node => {
    if (!node || node.nodeType !== 1) return null
    const btn = node.closest?.('button, [role="button"], .emote-picker__emote-link, [data-a-target="emote-picker-emote"]')
    const meta = extractEmoteMetaFromButton(btn)
    if (!meta) return null
    const { img, src, code } = meta
    const srcIdMatch = src.match(/\/emoticons\/v2\/([^/?#]+)\//i)
    const id = String(
      btn.getAttribute?.('data-a-emote-id') ||
      img.getAttribute?.('data-a-emote-id') ||
      srcIdMatch?.[1] ||
      ''
    ).trim()
    return sanitizeFavoriteEmote({
      code,
      id,
      src,
      srcset: img.getAttribute?.('srcset') || '',
    })
  }

  const findEmoteListHost = picker => {
    if (!picker) return null
    const sections = $$('.emote-grid-section, [data-a-target="emote-picker-emote-grid"], [data-test-selector="emote-picker-section"]', picker)
    const firstSection = sections.find(section => !section.closest?.('.ttc-fav-emotes'))
    if (firstSection?.parentElement) {
      return { container: firstSection.parentElement, before: firstSection }
    }
    const scrollArea = $('.emote-picker__tab-content, .emote-picker__scrollable-area, [data-a-target="emote-picker-scrollable-area"]', picker)
    if (scrollArea) {
      const inner = $('.simplebar-content', scrollArea) || scrollArea
      return { container: inner, before: inner.firstChild || null }
    }
    const buttons = $$('button, [role="button"], .emote-picker__emote-link, [data-a-target="emote-picker-emote"]', picker)
    const firstBtn = buttons.find(btn => !btn.closest?.('.ttc-fav-emotes') && extractEmoteFromElement(btn))
    if (firstBtn) {
      let host = firstBtn.parentElement
      let before = firstBtn
      for (let depth = 0; depth < 2 && host?.parentElement && host.parentElement !== picker; depth++) {
        before = host
        host = host.parentElement
      }
      if (host) return { container: host, before }
    }
    return null
  }

  const getPickerSearchQuery = picker => {
    if (!picker) return ''
    const input = $('input', picker)
    return normalizeSearch(input?.value || '')
  }

  const findChatInputHost = picker => {
    const room = picker?.closest?.('.stream-chat, .chat-room, .chat-input') || document
    const chatInput = $('.chat-input', room) || room
    const wysiwyg = $('[data-a-target="chat-wysiwyg-input"]', chatInput)
    const editable = (wysiwyg && ($('[contenteditable="true"]', wysiwyg) || (wysiwyg.getAttribute?.('contenteditable') === 'true' ? wysiwyg : null))) ||
      $('[data-slate-editor="true"]', chatInput) ||
      $('[contenteditable="true"]', chatInput)
    if (editable && !editable.closest?.('.ttc-panel')) return { type: 'editable', node: editable }
    const textarea = $('.chat-input__textarea', chatInput)
    const field = (textarea && ($('textarea', textarea) || $('input', textarea))) ||
      $('[data-a-target="chat-input"]', chatInput) ||
      $('textarea', chatInput) ||
      $('input', chatInput)
    if (field && !field.closest?.('.ttc-panel')) return { type: 'field', node: field }
    return null
  }

  const findSlateEditorInstance = node => {
    let current = getReactFiber(node)
    for (let step = 0; step < 25 && current; step++, current = current.return) {
      for (const cand of [current.memoizedProps?.editor, current.memoizedState, current.stateNode]) {
        if (cand && typeof cand.insertText === 'function' && Array.isArray(cand.children)) return cand
      }
    }
    return null
  }

  const computeEmoteInsertionText = (beforeText, code) => {
    const prefix = beforeText && !/\s$/.test(beforeText) ? ' ' : ''
    return `${prefix}${code} `
  }

  const readEditableText = editor => {
    if (!editor) return ''
    const visit = node => {
      if (!node) return ''
      if (node.nodeType === 3 || node.tagName === '#text') return String(node.textContent || '')
      if (node.nodeType === 1 && node.getAttribute?.('data-slate-placeholder') === 'true') return ''
      const children = node.childNodes
      if (children && children.length) return [...children].map(visit).join('')
      return String(node.textContent || '')
    }
    const raw = editor.childNodes?.length ? visit(editor) : String(editor.textContent || '')
    return raw.replace(/[\u200B\uFEFF]/g, '')
  }

  const readSlateText = slateEditor => {
    const children = slateEditor?.children
    if (!Array.isArray(children)) return null
    let hasTextLeaf = false
    const parts = []
    const walk = nodes => {
      for (const node of nodes) {
        if (!node || typeof node !== 'object') continue
        if (typeof node.text === 'string') {
          hasTextLeaf = true
          parts.push(node.text)
        }
        if (Array.isArray(node.children)) walk(node.children)
      }
    }
    walk(children)
    return hasTextLeaf ? parts.join('') : null
  }

  const insertEmoteIntoChatInput = (code, picker = null, clickEvent = null) => {
    const cleanCode = String(code || '').trim()
    if (!cleanCode) return false
    if (picker) {
      for (const candidate of $$('button, [role="button"], .emote-picker__emote-link, [data-a-target="emote-picker-emote"]', picker)) {
        if (candidate.closest?.('.ttc-fav-emotes')) continue
        const extracted = extractEmoteFromElement(candidate)
        if (extracted && extracted.code === cleanCode) {
          if (typeof MouseEvent === 'function' && typeof candidate.dispatchEvent === 'function') {
            candidate.dispatchEvent(new MouseEvent('click', {
              bubbles: true,
              cancelable: true,
              shiftKey: Boolean(clickEvent?.shiftKey),
            }))
            return true
          }
          if (typeof candidate.click === 'function') {
            candidate.click()
            return true
          }
          const clickListener = candidate.listeners?.get?.('click')
          if (typeof clickListener === 'function') {
            clickListener({ shiftKey: Boolean(clickEvent?.shiftKey) })
            return true
          }
        }
      }
    }
    const target = findChatInputHost(picker)
    if (!target) return false
    if (target.type === 'editable') {
      const editor = target.node
      editor.focus?.()
      const currentText = readEditableText(editor)
      const text = computeEmoteInsertionText(currentText, cleanCode)
      const slateEditor = findSlateEditorInstance(editor)
      if (slateEditor) {
        const hasNullSelection = 'selection' in slateEditor && slateEditor.selection === null
        if (!hasNullSelection) {
          try {
            const beforeSlate = readSlateText(slateEditor)
            slateEditor.insertText(text)
            const afterSlate = readSlateText(slateEditor)
            if (beforeSlate === null || afterSlate !== beforeSlate || readEditableText(editor) !== currentText) {
              return true
            }
          } catch (_) {}
        }
      }
      if (typeof InputEvent === 'function' && typeof editor.dispatchEvent === 'function') {
        try {
          editor.dispatchEvent(new InputEvent('beforeinput', {
            bubbles: true,
            cancelable: true,
            inputType: 'insertText',
            data: text,
          }))
          if (readEditableText(editor) !== currentText) return true
        } catch (_) {}
      }
      if (typeof document.execCommand === 'function') {
        try {
          if (document.execCommand('insertText', false, text) || readEditableText(editor) !== currentText) {
            return true
          }
        } catch (_) {}
      }
      if (typeof ClipboardEvent === 'function' && typeof DataTransfer === 'function' && typeof editor.dispatchEvent === 'function') {
        try {
          const dt = new DataTransfer()
          dt.setData('text/plain', text)
          editor.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
          return true
        } catch (_) {}
      }
      return false
    }
    const field = target.node
    field.focus?.()
    const value = String(field.value || '')
    const start = Number.isInteger(field.selectionStart) ? field.selectionStart : value.length
    const end = Number.isInteger(field.selectionEnd) ? field.selectionEnd : start
    const insertion = computeEmoteInsertionText(value.slice(0, start), cleanCode)
    const nextValue = `${value.slice(0, start)}${insertion}${value.slice(end)}`
    const proto = typeof HTMLTextAreaElement === 'function' && field instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : (typeof HTMLInputElement === 'function' ? HTMLInputElement.prototype : null)
    const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null
    if (setter) setter.call(field, nextValue)
    else field.value = nextValue
    if (typeof field.setSelectionRange === 'function') {
      const caret = start + insertion.length
      try { field.setSelectionRange(caret, caret) } catch (_) {}
    }
    if (typeof Event === 'function' && typeof field.dispatchEvent === 'function') {
      field.dispatchEvent(new Event('input', { bubbles: true }))
    }
    return true
  }

  const syncNativePickerFavoriteMarks = (picker, favCodes) => {
    if (!favCodes.size) {
      for (const marked of $$('[data-ttc-fav="true"]', picker)) {
        marked.removeAttribute('data-ttc-fav')
      }
      return
    }
    for (const candidate of $$('button, [role="button"], .emote-picker__emote-link, [data-a-target="emote-picker-emote"]', picker)) {
      const code = extractEmoteCodeFast(candidate)
      if (!code) continue
      if (favCodes.has(code)) {
        if (candidate.getAttribute?.('data-ttc-fav') !== 'true') candidate.setAttribute('data-ttc-fav', 'true')
      } else if (candidate.hasAttribute?.('data-ttc-fav') || candidate.getAttribute?.('data-ttc-fav') !== null) {
        candidate.removeAttribute('data-ttc-fav')
      }
    }
  }

  const renderFavoritesSection = (picker, force = false) => {
    if (!picker || !isChatEnabled()) return false
    const searchInput = $('input', picker)
    if (searchInput && !boundPickerInputs.has(searchInput)) {
      boundPickerInputs.add(searchInput)
      searchInput.addEventListener('input', () => renderFavoritesSection(picker, true))
    }
    const host = findEmoteListHost(picker)
    if (!host?.container) return false
    const favorites = loadFavoriteEmotes()
    const favCodes = new Set(favorites.map(item => item.code))
    const query = getPickerSearchQuery(picker)
    const filtered = query
      ? favorites.filter(item => normalizeSearch(item.code).includes(query))
      : favorites
    const statusText = lastFavoriteStatus && Date.now() < lastFavoriteStatus.expiresAt ? lastFavoriteStatus.text : ''
    let section = $('.ttc-fav-emotes', picker)
    const stateKey = `${favoriteEmotesRevision}|${query}|${statusText}`
    if (!section) {
      section = element('div', { class: 'ttc-fav-emotes', role: 'region', 'aria-label': '我的最愛貼圖' }, [
        element('div', { class: 'ttc-fav-header' }, [
          element('span', { class: 'ttc-fav-title' }, ['★ 我的最愛']),
          element('span', { class: 'ttc-fav-status', 'aria-live': 'polite' }),
        ]),
        element('p', { class: 'ttc-fav-empty' }, ['按住 Alt + 左鍵點選下方貼圖可加入最愛，已加入可拖曳排序']),
        element('div', { class: 'ttc-fav-grid' }),
      ])
    }
    const { container, before } = host
    const targetBefore = before && before !== section && before.parentElement === container
      ? before
      : (container.firstChild && container.firstChild !== section ? container.firstChild : null)
    if (section.parentElement !== container) {
      container.insertBefore(section, targetBefore)
    } else if (before && before.parentElement === container && nextSiblingElement(section) !== before && before !== section) {
      container.insertBefore(section, before)
    }
    syncNativePickerFavoriteMarks(picker, favCodes)
    if (!force && section._ttcFavStateKey === stateKey) return true
    section._ttcFavStateKey = stateKey
    const title = $('.ttc-fav-title', section)
    if (title) title.textContent = favorites.length > 0 ? `★ 我的最愛（${favorites.length}）` : '★ 我的最愛'
    const status = $('.ttc-fav-status', section)
    if (status) status.textContent = statusText
    const empty = $('.ttc-fav-empty', section)
    const grid = $('.ttc-fav-grid', section)
    if (empty) {
      if (favorites.length === 0) {
        empty.textContent = '按住 Alt + 左鍵點選下方貼圖可加入最愛，已加入可拖曳排序'
        empty.hidden = false
        empty.removeAttribute('hidden')
      } else if (filtered.length === 0) {
        empty.textContent = '沒有符合搜尋的最愛貼圖'
        empty.hidden = false
        empty.removeAttribute('hidden')
      } else {
        empty.hidden = true
        empty.setAttribute('hidden', '')
      }
    }
    if (grid) {
      grid.replaceChildren()
      grid.hidden = filtered.length === 0
      if (filtered.length === 0) grid.setAttribute('hidden', '')
      else grid.removeAttribute('hidden')
      for (let idx = 0; idx < filtered.length; idx++) {
        const emote = filtered[idx]
        const imgAttrs = {
          class: 'ttc-fav-emote-img',
          src: emote.src,
          alt: '',
          loading: 'lazy',
        }
        if (emote.srcset) imgAttrs.srcset = emote.srcset
        const btn = element('button', {
          type: 'button',
          class: 'ttc-fav-emote-btn',
          draggable: 'true',
          'data-emote-code': emote.code,
          'aria-label': `${emote.code}（Alt+左鍵移除最愛，可拖曳或 Alt+方向鍵排序）`,
          title: `${emote.code}（左鍵插入／Alt+左鍵移除／拖曳排序）`,
        }, [
          element('img', imgAttrs),
        ])
        btn.addEventListener('click', event => {
          if (event?.altKey) return
          insertEmoteIntoChatInput(emote.code, picker, event)
        })
        btn.addEventListener('dragstart', event => {
          draggedFavEmoteCode = emote.code
          btn.setAttribute('data-dragging', 'true')
          if (event?.dataTransfer) {
            try { event.dataTransfer.effectAllowed = 'move' } catch (_) {}
            try { event.dataTransfer.setData?.('text/plain', emote.code) } catch (_) {}
          }
        })
        btn.addEventListener('dragover', event => {
          const fromCode = draggedFavEmoteCode
          if (!fromCode || fromCode === emote.code) return
          event.preventDefault?.()
          if (event?.dataTransfer) {
            try { event.dataTransfer.dropEffect = 'move' } catch (_) {}
          }
          btn.setAttribute('data-drag-over', 'true')
        })
        btn.addEventListener('dragleave', () => btn.removeAttribute('data-drag-over'))
        btn.addEventListener('drop', event => {
          event.preventDefault?.()
          btn.removeAttribute('data-drag-over')
          let fromCode = draggedFavEmoteCode
          if (!fromCode && event?.dataTransfer?.getData) {
            try { fromCode = String(event.dataTransfer.getData('text/plain') || '').trim() } catch (_) {}
          }
          draggedFavEmoteCode = ''
          if (!fromCode || fromCode === emote.code) return
          if (reorderFavoriteEmote(fromCode, emote.code).moved) {
            showFavoriteStatus(`已調整 ${fromCode} 順序`)
            renderFavoritesSection(picker, true)
          }
        })
        btn.addEventListener('dragend', () => {
          draggedFavEmoteCode = ''
          btn.removeAttribute('data-dragging')
          for (const item of $$('.ttc-fav-emote-btn', picker)) item.removeAttribute('data-drag-over')
        })
        btn.addEventListener('keydown', event => {
          if (!event?.altKey || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return
          const targetEmote = filtered[idx + (event.key === 'ArrowLeft' ? -1 : 1)]
          if (!targetEmote) return
          event.preventDefault?.()
          if (reorderFavoriteEmote(emote.code, targetEmote.code).moved) {
            showFavoriteStatus(`已調整 ${emote.code} 順序`)
            renderFavoritesSection(picker, true)
            const nextBtn = [...(grid.children || [])].find(el => el.getAttribute?.('data-emote-code') === emote.code)
            nextBtn?.focus?.()
          }
        })
        grid.appendChild(btn)
      }
    }
    return true
  }

  const syncEmotePickers = (force = false) => {
    if (!isChatEnabled()) return
    for (const picker of $$(EMOTE_PICKER_SELECTOR)) {
      renderFavoritesSection(picker, force)
    }
  }

  const scheduleEmotePickerSync = () => {
    if (favoritePickerSyncFrame) return
    if (typeof requestAnimationFrame !== 'function') {
      syncEmotePickers(false)
      return
    }
    favoritePickerSyncFrame = requestAnimationFrame(() => {
      favoritePickerSyncFrame = 0
      syncEmotePickers(false)
    })
  }

  const handleEmoteFavoriteClick = event => {
    if (!isChatEnabled()) return
    if (!event?.altKey) return
    if (typeof event.button === 'number' && event.button !== 0) return
    const rawTarget = event.target
    const target = rawTarget?.nodeType === 1 ? rawTarget : rawTarget?.parentElement
    if (!target || target.nodeType !== 1) return
    const favBtn = target.closest?.('.ttc-fav-emote-btn')
    if (favBtn) {
      const code = String(favBtn.getAttribute?.('data-emote-code') || '').trim()
      if (!code) return
      event.preventDefault?.()
      event.stopPropagation?.()
      event.stopImmediatePropagation?.()
      const picker = favBtn.closest?.(EMOTE_PICKER_SELECTOR)
      toggleFavoriteEmote(code)
      showFavoriteStatus(`已移除 ${code}`)
      if (picker) renderFavoritesSection(picker, true)
      else syncEmotePickers(true)
      return
    }
    const picker = target.closest?.(EMOTE_PICKER_SELECTOR)
    if (!picker) return
    const emote = extractEmoteFromElement(target)
    if (!emote) return
    event.preventDefault?.()
    event.stopPropagation?.()
    event.stopImmediatePropagation?.()
    const result = toggleFavoriteEmote(emote)
    showFavoriteStatus(result.added ? `已加入 ${emote.code}` : `已移除 ${emote.code}`)
    renderFavoritesSection(picker, true)
  }

  let pinnedStreamersCache = null
  let pinnedStreamersRevision = 0
  let pinnedSidebarSyncFrame = 0
  let hookedPersonalSection = null
  let personalSectionSortNudgePending = false
  let personalSectionSortNudgeTimer = 0
  let personalSectionSortRestoreValue = null

  const loadPinnedStreamers = () => {
    if (pinnedStreamersCache) return [...pinnedStreamersCache]
    const syncedData = ext?.getSyncedData?.()
    let parsed = syncedData?.hydrated && Array.isArray(syncedData.pinnedStreamers)
      ? syncedData.pinnedStreamers
      : null
    if (!Array.isArray(parsed)) {
      try {
        const raw = localStorage.getItem(PINNED_STREAMERS_KEY)
        if (raw) parsed = JSON.parse(raw)
      } catch (_) {}
    }
    if (!Array.isArray(parsed) && Array.isArray(syncedData?.pinnedStreamers)) {
      parsed = syncedData.pinnedStreamers
    }
    if (!Array.isArray(parsed)) {
      return []
    }
    const clean = normalizeUsers(parsed.join(' ')).slice(0, MAX_PINNED_STREAMERS)
    pinnedStreamersCache = clean
    return [...clean]
  }

  const savePinnedStreamers = list => {
    const clean = normalizeUsers((Array.isArray(list) ? list : []).join(' ')).slice(0, MAX_PINNED_STREAMERS)
    pinnedStreamersCache = clean
    pinnedStreamersRevision++
    try {
      localStorage.setItem(PINNED_STREAMERS_KEY, JSON.stringify(clean))
      ext?.savePinnedStreamers?.(clean)
      return true
    } catch (_) {
      if (typeof ext?.savePinnedStreamers === 'function') {
        ext.savePinnedStreamers(clean)
        return true
      }
      return false
    }
  }

  const togglePinnedStreamer = login => {
    const clean = normalizeLogin(login)
    const current = loadPinnedStreamers()
    if (!clean) return { pinned: false, list: current }
    const exists = current.includes(clean)
    const next = exists
      ? current.filter(item => item !== clean)
      : [...current.slice(-(MAX_PINNED_STREAMERS - 1)), clean]
    savePinnedStreamers(next)
    return { pinned: !exists, list: next }
  }

  const findFollowedChannelSections = () => {
    const sideNavs = $$('.side-nav, [data-a-target="side-nav-bar"]')
    const navs = sideNavs.length ? sideNavs : $$('nav')
    const roots = navs.length ? navs : [document]
    const candidates = []
    for (const root of roots) {
      for (const sec of $$('[data-test-selector="followed-section"], [data-a-target="side-nav-followed-channels"], .side-nav-section, [role="group"]', root)) {
        if (sec.matches?.('[data-test-selector="followed-section"], [data-a-target="side-nav-followed-channels"]')) {
          candidates.push(sec)
          continue
        }
        if ($('[data-test-selector="followed-channel"]', sec)) {
          candidates.push(sec)
          continue
        }
        const label = String(sec.getAttribute?.('aria-label') || $('h2, h3, h4, p', sec)?.textContent || '').trim()
        if (/followed|追隨|关注|フォロー|팔로우/i.test(label) && !/recommended|推薦|おすすめ|추천/i.test(label)) {
          candidates.push(sec)
        }
      }
    }
    const unique = [...new Set(candidates)]
    return unique.filter(sec => !unique.some(other => other !== sec && sec.contains?.(other)))
  }

  const isSideNavCardLive = card => {
    if (!card) return false
    if ($('.side-nav-card__avatar--offline', card)) return false
    const statusEl = $('[data-a-target="side-nav-live-status"], .side-nav-card__live-status', card)
    if (statusEl) {
      const txt = String(statusEl.textContent || '').trim()
      if (/^(?:offline|離線|离线|オフライン|오프라인)$/i.test(txt)) return false
      if (txt) return true
    }
    if ($('.tw-channel-status-indicator', card)) return true
    return false
  }

  const findCardsCommonParent = (cards, boundary) => {
    if (!cards.length) return null
    if (cards.length === 1) {
      let parent = cards[0].parentElement || boundary
      while (
        parent &&
        parent !== boundary &&
        parent.parentElement &&
        parent.parentElement !== boundary &&
        (parent.children?.length || 0) <= 1
      ) {
        parent = parent.parentElement
      }
      return parent || boundary
    }
    const ancestorsOfFirst = []
    let cur = cards[0].parentElement
    while (cur) {
      ancestorsOfFirst.push(cur)
      if (cur === boundary) break
      cur = cur.parentElement
    }
    for (const anc of ancestorsOfFirst) {
      if (cards.every(card => anc.contains?.(card))) return anc
    }
    return boundary
  }

  const findReactPersonalSection = (sectionEl, fallbackCardEl) => {
    for (const startEl of [sectionEl, fallbackCardEl]) {
      let cur = getReactFiber(startEl)
      for (let i = 0; cur && i < 45; i++, cur = cur.return) {
        const sn = cur.stateNode
        if (sn && typeof sn.render === 'function' && typeof sn.forceUpdate === 'function' &&
          Array.isArray(sn.props?.section?.streams) && Array.isArray(sn.props?.section?.offlineChannels)) {
          return sn
        }
      }
    }
    return null
  }

  const clearPersonalSectionSortNudge = ({ restore = false, inst = hookedPersonalSection } = {}) => {
    if (personalSectionSortNudgeTimer) {
      clearTimeout(personalSectionSortNudgeTimer)
      personalSectionSortNudgeTimer = 0
    }
    const restoreValue = personalSectionSortRestoreValue
    const shouldRestore = restore && personalSectionSortNudgePending && restoreValue
    personalSectionSortNudgePending = false
    personalSectionSortRestoreValue = null
    if (shouldRestore) {
      try { inst?.props?.sort?.setSortType?.(restoreValue) } catch (_) {}
    }
  }

  const nudgePersonalSectionSort = inst => {
    const sort = inst?.props?.sort
    if (!sort || typeof sort.setSortType !== 'function') return
    const prevType = personalSectionSortNudgePending ? personalSectionSortRestoreValue : sort.type
    if (!prevType) return
    const nextSort = prevType === 'recommended' ? 'viewers_desc' : 'recommended'
    clearPersonalSectionSortNudge()
    personalSectionSortNudgePending = true
    personalSectionSortRestoreValue = prevType
    try { sort.setSortType(nextSort) } catch (_) {}
    personalSectionSortNudgeTimer = setTimeout(() => {
      const restore = personalSectionSortRestoreValue
      personalSectionSortNudgeTimer = 0
      personalSectionSortNudgePending = false
      personalSectionSortRestoreValue = null
      if (restore) {
        try { sort.setSortType(restore) } catch (_) {}
      }
    }, 10)
  }

  const readPersonalSectionDisplayAmount = inst => {
    let cur = inst?._reactInternals?.child || inst?._reactInternalFiber?.child
    for (let i = 0; cur && i < 12; i++, cur = cur.child) {
      if (cur.memoizedProps && 'initialDisplayAmount' in cur.memoizedProps && cur.memoizedProps.section) {
        const val = cur.memoizedState?.memoizedState
        return typeof val === 'number' && val > 0 ? val : 0
      }
    }
    return 0
  }

  const applyPinnedOrderToPersonalSection = inst => {
    const props = inst?.props
    const section = props?.section
    if (!props || !section || !Array.isArray(section.streams) || !Array.isArray(section.offlineChannels)) return
    if (props !== inst._ttcLastPropsObj) {
      const base = Number(props.initialDisplayAmount)
      inst._ttcBaseInitialDisplay = base > 0 ? base : 5
      inst._ttcLastPropsObj = props
    }
    const baseInitial = inst._ttcBaseInitialDisplay || 5
    const enabled = isChatEnabled()
    if (
      section.streams === inst._ttcLastStreamsRef &&
      section.offlineChannels === inst._ttcLastOfflineRef &&
      pinnedStreamersRevision === inst._ttcLastPinRev &&
      enabled === inst._ttcLastEnabled &&
      props === inst._ttcLastAppliedPropsObj
    ) {
      return
    }
    const pinned = enabled ? loadPinnedStreamers() : []
    if (!pinned.length) {
      inst._ttcAppliedInitialDisplay = 0
      if (props.initialDisplayAmount !== baseInitial) {
        try { props.initialDisplayAmount = baseInitial } catch (_) {}
      }
      inst._ttcLastStreamsRef = section.streams
      inst._ttcLastOfflineRef = section.offlineChannels
      inst._ttcLastPinRev = pinnedStreamersRevision
      inst._ttcLastEnabled = enabled
      inst._ttcLastAppliedPropsObj = props
      return
    }
    const pinIndex = new Map(pinned.map((login, index) => [login, index]))
    const getItemLogin = item => normalizeLogin(item?.user?.login || '')
    const partitionByPinned = items => {
      const pinnedItems = []
      const otherItems = []
      for (const item of items) {
        const login = getItemLogin(item)
        if (login && pinIndex.has(login)) pinnedItems.push(item)
        else otherItems.push(item)
      }
      if (pinnedItems.length > 1) {
        pinnedItems.sort((a, b) => (pinIndex.get(getItemLogin(a)) ?? 0) - (pinIndex.get(getItemLogin(b)) ?? 0))
      }
      const next = [...pinnedItems, ...otherItems]
      let changed = next.length !== items.length
      if (!changed) {
        for (let i = 0; i < items.length; i++) {
          if (next[i] !== items[i]) {
            changed = true
            break
          }
        }
      }
      return { items: changed ? next : items, pinnedCount: pinnedItems.length }
    }
    const { items: nextStreams, pinnedCount: pinnedStreamsCount } = partitionByPinned(section.streams)
    if (nextStreams !== section.streams) section.streams = nextStreams
    const { items: nextOffline, pinnedCount: pinnedOfflineCount } = partitionByPinned(section.offlineChannels)
    if (nextOffline !== section.offlineChannels) section.offlineChannels = nextOffline

    const needed = pinnedOfflineCount > 0
      ? section.streams.length + pinnedOfflineCount
      : pinnedStreamsCount
    const maxCap = Number(props.maxDisplayCount) > 0 ? Number(props.maxDisplayCount) : Infinity
    const desiredInitial = Math.min(maxCap, Math.max(baseInitial, needed))
    const currentDisplay = readPersonalSectionDisplayAmount(inst)
    const nextInitial = (currentDisplay > baseInitial && currentDisplay >= desiredInitial && inst._ttcAppliedInitialDisplay > 0)
      ? inst._ttcAppliedInitialDisplay
      : desiredInitial
    inst._ttcAppliedInitialDisplay = nextInitial
    if (props.initialDisplayAmount !== nextInitial) {
      try { props.initialDisplayAmount = nextInitial } catch (_) {}
    }
    inst._ttcLastStreamsRef = section.streams
    inst._ttcLastOfflineRef = section.offlineChannels
    inst._ttcLastPinRev = pinnedStreamersRevision
    inst._ttcLastEnabled = enabled
    inst._ttcLastAppliedPropsObj = props
  }

  const hookPersonalSectionRender = inst => {
    if (!inst || typeof inst.render !== 'function') return false
    hookedPersonalSection = inst
    if (inst._ttcRenderHooked) return false
    const origRender = inst.render
    const wrapped = function (...args) {
      applyPinnedOrderToPersonalSection(inst)
      return origRender.apply(this, args)
    }
    inst._ttcRenderHooked = true
    inst._ttcOrigRender = origRender
    inst._ttcWrappedRender = wrapped
    inst.render = wrapped
    return true
  }

  const refreshPersonalSection = (inst, { nudgeSort = false } = {}) => {
    if (!inst || typeof inst.forceUpdate !== 'function') return
    try { inst.forceUpdate() } catch (_) {}
    if (nudgeSort) nudgePersonalSectionSort(inst)
  }

  const syncPinnedStreamers = ({ forceReactRefresh = false } = {}) => {
    if (!isChatEnabled()) return false
    const sections = findFollowedChannelSections()
    if (!sections.length) return false
    const pinned = loadPinnedStreamers()
    const pinIndex = new Map(pinned.map((login, index) => [login, index]))

    for (let sectionIndex = 0; sectionIndex < sections.length; sectionIndex++) {
      const section = sections[sectionIndex]
      const entries = []
      const seenCards = new Set()
      for (const link of $$('a', section)) {
        if (link.closest?.('.ttc-pin-streamer-btn')) continue
        const href = link.getAttribute?.('href') || ''
        const login = loginFromHref(href)
        if (!login) continue
        const card = link.closest?.('.side-nav-card') || link.parentElement
        if (!card || seenCards.has(card)) continue
        seenCards.add(card)
        entries.push({ card, link, login })
      }
      if (!entries.length) continue
      const listContainer = findCardsCommonParent(entries.map(e => e.card), section)
      if (!listContainer) continue
      const reactInst = sectionIndex === 0 ? findReactPersonalSection(section, entries[0]?.card) : null
      if (reactInst) {
        const newlyHooked = hookPersonalSectionRender(reactInst)
        if ((newlyHooked && pinned.length > 0) || forceReactRefresh) {
          refreshPersonalSection(reactInst, { nudgeSort: true })
        }
        listContainer.classList?.remove('ttc-followed-list')
      } else {
        listContainer.classList?.add('ttc-followed-list')
      }

      const rows = entries.map(entry => {
        let item = entry.card
        while (item && item.parentElement !== listContainer) item = item.parentElement
        const pinPos = pinIndex.has(entry.login) ? pinIndex.get(entry.login) : -1
        return {
          ...entry,
          item: item || entry.card,
          live: isSideNavCardLive(entry.card),
          pinPos,
        }
      })

      const hasPinned = rows.some(row => row.pinPos !== -1)
      for (const row of rows) {
        const isPinned = row.pinPos !== -1
        const nextOrder = reactInst || !hasPinned
          ? ''
          : (isPinned && row.live
            ? String(-4000 + row.pinPos)
            : (!isPinned && row.live
              ? '-3000'
              : (isPinned && !row.live ? String(-2000 + row.pinPos) : '-1000')))
        if (row.item.style.order !== nextOrder) row.item.style.order = nextOrder
        row.item.classList?.toggle('ttc-pinned-item', isPinned)
        row.card.classList?.add('ttc-side-nav-card')
        const avatar = $('.side-nav-card__avatar, .tw-avatar, img', row.card)
        avatar?.classList?.add('ttc-side-nav-avatar')
        let btn = $('.ttc-pin-streamer-btn', row.card)
        if (!btn) {
          btn = element('button', {
            type: 'button',
            class: 'ttc-pin-streamer-btn',
          })
          btn.addEventListener('click', event => {
            event.preventDefault?.()
            event.stopPropagation?.()
            const targetLogin = btn.getAttribute?.('data-pin-login') || row.login
            togglePinnedStreamer(targetLogin)
            syncPinnedStreamers({ forceReactRefresh: true })
          })
          row.card.appendChild(btn)
        }
        const nextPressed = String(isPinned)
        const nextLabel = isPinned ? `已釘選 ${row.login}（點擊取消釘選）` : `釘選 ${row.login} 到追蹤清單頂部`
        const nextTitle = isPinned ? `取消釘選 ${row.login}` : `釘選 ${row.login}`
        const nextGlyph = isPinned ? '★' : '☆'
        if (btn.getAttribute('data-pin-login') !== row.login) btn.setAttribute('data-pin-login', row.login)
        if (btn.getAttribute('aria-pressed') !== nextPressed) btn.setAttribute('aria-pressed', nextPressed)
        if (btn.getAttribute('aria-label') !== nextLabel) btn.setAttribute('aria-label', nextLabel)
        if (btn.getAttribute('title') !== nextTitle) btn.setAttribute('title', nextTitle)
        if (btn.textContent !== nextGlyph) btn.textContent = nextGlyph
      }
    }
    return sections.length > 0
  }

  const schedulePinnedStreamersSync = () => {
    if (pinnedSidebarSyncFrame) return
    if (typeof requestAnimationFrame !== 'function') {
      syncPinnedStreamers()
      return
    }
    pinnedSidebarSyncFrame = requestAnimationFrame(() => {
      pinnedSidebarSyncFrame = 0
      syncPinnedStreamers()
    })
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
    if ((!mounted?.inTopLayer && !mounted?.tooltipOpen) || panelFramePending) return
    panelFramePending = true
    requestAnimationFrame(() => {
      panelFramePending = false
      if (!mounted) return
      if (mounted.inTopLayer) positionFilterPanel(mounted)
      if (mounted.tooltipOpen) positionTooltip(mounted)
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
      const prevViewHistory = getViewHistory(state)
      state.savedReaderAnchor = !prevViewHistory?.follow ? captureViewportAnchor(state) : null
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
      for (const entry of state.savedSourceViews?.values() || []) entry.openReplyThreads?.clear()
    }
    if (enabled) {
      const viewHistory = getViewHistory(state)
      if (state.messageSearch) state.messageSearch.value = viewHistory.search || ''
      syncMessageSearchClear(state)
      const savedAnchor = !viewHistory.follow ? state.savedReaderAnchor : null
      state.savedReaderAnchor = null
      if (viewHistory.follow) {
        state.renderLimit = RENDER_BATCH_SIZE
        state.searchRenderLimit = RENDER_BATCH_SIZE
      }
      renderVodHistoryControls(state)
      updateArchiveStatus(viewHistory)
      renderMessages(state, true, savedAnchor)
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
    const watchMetaRow = $('.ttc-watch-meta-row', panel)
    includeButton.textContent = `包含 ${settings.users.length}`
    excludeButton.textContent = `排除 ${(settings.excludedUsers || []).length}`
    if (watchButton) watchButton.textContent = `監控 ${(settings.watchUsers || []).length}`
    includeButton.setAttribute('aria-pressed', String(mode === 'include'))
    excludeButton.setAttribute('aria-pressed', String(exclude))
    watchButton?.setAttribute('aria-pressed', String(watch))
    if (watchMetaRow) {
      watchMetaRow.hidden = !(watch && !history.channel.startsWith('vod:'))
      renderWatchMeta(state)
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
      name.className = 'ttc-target-name'
      name.textContent = user
      name.setAttribute('title', user)
      row.appendChild(name)
      const role = onlineRoles?.get(user)
      if (role) {
        row.appendChild(element('span', { class: 'ttc-watch-role', 'data-role': role.toLowerCase() }, [formatWatchRoleLabel(role)]))
      }
      const remove = document.createElement('button')
      remove.type = 'button'
      remove.className = 'ttc-target-remove'
      remove.textContent = '×'
      remove.setAttribute('aria-label', `移除 ${user}`)
      remove.setAttribute('title', `移除 ${user}`)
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

  const renderVodHistoryControls = (state) => {
    const { panel, history } = state
    if (!panel || !history) return
    const isVod = history.channel.startsWith('vod:')
    const vodBar = $('.ttc-vod-bar', panel)
    if (vodBar) vodBar.hidden = !isVod
    const sourceGroup = $('.ttc-vod-source-modes', panel)
    if (sourceGroup) sourceGroup.hidden = !isVod
    const owner = isVod ? getVodOwner(history) : ''
    const viewingLive = isVod && state.vodSource === 'live' && Boolean(owner)
    if (isVod && state.vodSource === 'live' && !owner) state.vodSource = 'vod'
    $('.ttc-vod-source-vod', panel)?.setAttribute('aria-pressed', String(!viewingLive))
    const liveBtn = $('.ttc-vod-source-live', panel)
    if (liveBtn) {
      liveBtn.setAttribute('aria-pressed', String(viewingLive))
      liveBtn.setAttribute('aria-disabled', String(!owner))
      liveBtn.setAttribute('title', owner
        ? `查看 ${owner} 頻道的 7 天直播篩選紀錄`
        : '無法辨識此 VOD 所屬頻道')
    }
    const group = $('.ttc-vod-time-modes', panel)
    if (group) group.hidden = !isVod || viewingLive
    const broadcast = normalizeVodTimeMode(history.settings?.vodTimeMode) === 'broadcast'
    $('.ttc-vod-time-offset', panel)?.setAttribute('aria-pressed', String(!broadcast))
    $('.ttc-vod-time-broadcast', panel)?.setAttribute('aria-pressed', String(broadcast))
  }
  const renderVodTimeMode = renderVodHistoryControls

  const saveSourceViewState = (state, history = getViewHistory(state)) => {
    if (!state || !history) return
    state.savedSourceViews ||= new Map()
    const canCapture = Boolean(state.history?.enabled && !state.panel?.hidden && !state.panel?.classList?.contains?.('ttc-managing'))
    const prev = state.savedSourceViews.get(history.channel)
    state.savedSourceViews.set(history.channel, {
      anchor: history.follow ? null : (canCapture ? captureViewportAnchor(state) : (prev?.anchor || null)),
      renderLimit: history.follow ? RENDER_BATCH_SIZE : Math.max(RENDER_BATCH_SIZE, state.renderLimit || RENDER_BATCH_SIZE),
      searchRenderLimit: history.follow ? RENDER_BATCH_SIZE : Math.max(RENDER_BATCH_SIZE, state.searchRenderLimit || RENDER_BATCH_SIZE),
      openReplyThreads: new Set(state.openReplyThreads || []),
    })
  }

  const setVodSource = (state, mode) => {
    if (!state?.history?.channel?.startsWith('vod:')) return
    const nextMode = mode === 'live' ? 'live' : 'vod'
    if (nextMode === 'live') {
      const owner = getVodOwner(state.history)
      if (!owner) {
        renderVodHistoryControls(state)
        return
      }
      if (state.liveHistory?.channel !== owner) state.liveHistory = getHistory(owner)
      state.liveHistory.settings = cloneSettings(state.history.settings)
    }
    if ((state.vodSource === 'live' ? 'live' : 'vod') === nextMode) return
    saveSourceViewState(state, getViewHistory(state))
    clearTimeout(state.searchTimer)
    state.searchTimer = 0
    releaseMessageViews(state)
    state.savedReaderAnchor = null
    state.readerScrollIntent = false
    state.locationPinned = false
    state.vodSource = nextMode
    const viewHistory = getViewHistory(state)
    const saved = state.savedSourceViews?.get(viewHistory.channel) || null
    state.openReplyThreads = new Set(saved?.openReplyThreads || [])
    if (state.messageSearch) state.messageSearch.value = viewHistory.search || ''
    syncMessageSearchClear(state)
    renderVodHistoryControls(state)
    updateArchiveStatus(viewHistory)
    if (!viewHistory.follow && saved) {
      state.renderLimit = Math.max(RENDER_BATCH_SIZE, saved.renderLimit || RENDER_BATCH_SIZE)
      state.searchRenderLimit = Math.max(RENDER_BATCH_SIZE, saved.searchRenderLimit || RENDER_BATCH_SIZE)
      if (state.history.enabled) renderMessages(state, true, saved.anchor || null, true)
    } else {
      state.renderLimit = RENDER_BATCH_SIZE
      state.searchRenderLimit = RENDER_BATCH_SIZE
      if (state.history.enabled) renderMessages(state, true, null, false)
    }
  }

  const createPanel = (state) => {
    const panel = element('section', { class: 'ttc-panel', 'aria-label': '指定用戶聊天室' }, [
      element('div', { class: 'ttc-toolbar' }, [
        element('div', { class: 'ttc-options' }, [
          element('div', { class: 'ttc-view-switch', role: 'group', 'aria-label': '面板檢視切換' }, [
            element('button', { type: 'button', class: 'ttc-view-messages', 'aria-pressed': 'true' }, ['篩選訊息']),
            element('button', {
              type: 'button',
              class: 'ttc-target-summary',
              'aria-controls': 'ttc-target-settings',
              'aria-expanded': 'false',
              'aria-pressed': 'false',
            }, ['目標設定']),
          ]),
          element('span', { class: 'ttc-count' }),
        ]),
        element('div', { class: 'ttc-vod-bar', hidden: !state.history.channel.startsWith('vod:') }, [
          element('div', {
            class: 'ttc-vod-source-modes',
            role: 'group',
            'aria-label': '聊天紀錄來源',
            hidden: !state.history.channel.startsWith('vod:'),
          }, [
            element('button', { type: 'button', class: 'ttc-vod-source-vod', 'aria-pressed': 'true' }, ['VOD 重播']),
            element('button', { type: 'button', class: 'ttc-vod-source-live', 'aria-pressed': 'false', 'aria-disabled': 'true' }, ['直播紀錄']),
          ]),
          element('div', {
            class: 'ttc-vod-time-modes',
            role: 'group',
            'aria-label': 'VOD 時間顯示方式',
            hidden: !state.history.channel.startsWith('vod:'),
          }, [
            element('button', { type: 'button', class: 'ttc-vod-time-offset' }, ['影片時間']),
            element('button', { type: 'button', class: 'ttc-vod-time-broadcast' }, ['直播時刻']),
          ]),
        ]),
        element('div', { class: 'ttc-watch-bar', 'aria-label': '社群監控在線名單', hidden: '' }),
        element('search', { class: 'ttc-message-search' }, [
          element('label', { class: 'ttc-visually-hidden', for: 'ttc-input-search-messages' }, ['搜尋聊天紀錄']),
          svgElement('svg', { class: 'ttc-search-icon', width: '14', height: '14', viewBox: '0 0 20 20', 'aria-hidden': 'true' }, [
            svgElement('path', { fill: 'currentColor', 'fill-rule': 'evenodd', 'clip-rule': 'evenodd', d: 'M8.5 3a5.5 5.5 0 1 0 3.473 9.765l3.631 3.631a.75.75 0 1 0 1.06-1.06l-3.63-3.632A5.5 5.5 0 0 0 8.5 3ZM4.5 8.5a4 4 0 1 1 8 0 4 4 0 0 1-8 0Z' }),
          ]),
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
          element('button', {
            type: 'button',
            class: 'ttc-search-clear',
            'aria-label': '清除搜尋',
            title: '清除搜尋',
            hidden: '',
          }, ['×']),
        ]),
        element('div', { class: 'ttc-targets', id: 'ttc-target-settings', hidden: '' }, [
          element('div', { class: 'ttc-roles' }, [
            element('span', { class: 'ttc-role', 'data-role': 'broadcaster' }, [
              element('input', { type: 'checkbox', class: 'ttc-role-input', id: 'ttc-role-broadcaster', name: 'broadcaster' }),
              element('label', { for: 'ttc-role-broadcaster' }, [
                element('span', { class: 'ttc-role-dot', 'aria-hidden': 'true' }),
                element('span', {}, ['Broadcaster']),
              ]),
            ]),
            element('span', { class: 'ttc-role', 'data-role': 'moderators' }, [
              element('input', { type: 'checkbox', class: 'ttc-role-input', id: 'ttc-role-moderators', name: 'moderators' }),
              element('label', { for: 'ttc-role-moderators' }, [
                element('span', { class: 'ttc-role-dot', 'aria-hidden': 'true' }),
                element('span', {}, ['Moderator']),
              ]),
            ]),
            element('span', { class: 'ttc-role', 'data-role': 'vip' }, [
              element('input', { type: 'checkbox', class: 'ttc-role-input', id: 'ttc-role-vip', name: 'vip' }),
              element('label', { for: 'ttc-role-vip' }, [
                element('span', { class: 'ttc-role-dot', 'aria-hidden': 'true' }),
                element('span', {}, ['VIP']),
              ]),
            ]),
            element('span', { class: 'ttc-role', 'data-role': 'verified' }, [
              element('input', { type: 'checkbox', class: 'ttc-role-input', id: 'ttc-role-verified', name: 'verified' }),
              element('label', { for: 'ttc-role-verified', title: '通過 Twitch 驗證的使用者（紫勾勾）' }, [
                element('span', { class: 'ttc-role-dot', 'aria-hidden': 'true' }),
                element('span', {}, ['Verified']),
              ]),
            ]),
          ]),
          element('div', { class: 'ttc-target-modes', role: 'group', 'aria-label': '帳號篩選方式' }, [
            element('button', { type: 'button', class: 'ttc-mode-include' }, ['包含']),
            element('button', { type: 'button', class: 'ttc-mode-exclude' }, ['排除']),
            element('button', { type: 'button', class: 'ttc-mode-watch' }, ['監控']),
          ]),
          element('div', { class: 'ttc-watch-meta-row', hidden: '' }, [
            element('span', { class: 'ttc-watch-meta' }, ['尚未完成檢查']),
            element('button', { type: 'button', class: 'ttc-watch-refresh', 'aria-disabled': 'false' }, ['立即檢查']),
          ]),
          element('form', { class: 'ttc-users' }, [
            element('label', { class: 'ttc-visually-hidden', for: 'ttc-input-users' }, ['新增帳號']),
            element('input', {
              id: 'ttc-input-users',
              type: 'text',
              name: 'users',
              placeholder: '＋ 新增 Twitch 帳號',
              autocomplete: 'off',
              autocorrect: 'off',
              autocapitalize: 'none',
              spellcheck: 'false',
            }),
            element('button', { type: 'submit' }, ['加入']),
          ]),
          element('search', { class: 'ttc-target-search' }, [
            element('label', { class: 'ttc-visually-hidden', for: 'ttc-input-search-users' }, ['搜尋帳號']),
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
    state.messageSearchClear = $('.ttc-search-clear', panel)
    state.messageSearch.value = getViewHistory(state).search || ''
    syncMessageSearchClear(state)
    state.messageSearch.addEventListener('input', () => {
      const viewHistory = getViewHistory(state)
      viewHistory.search = state.messageSearch.value
      state.readerScrollIntent = false
      viewHistory.follow = true
      syncWatchBarActive(state)
      syncMessageSearchClear(state)
      clearTimeout(state.searchTimer)
      state.searchTimer = 0
      if (!state.history.enabled) return
      const run = () => renderMessages(state, true)
      if (!viewHistory.search.trim() || viewHistory.messages.length <= 1000) run()
      else state.searchTimer = setTimeout(() => { state.searchTimer = 0; if (mounted === state && state.history.enabled) run() }, 120)
    })
    state.messageSearchClear?.addEventListener('click', () => {
      const viewHistory = getViewHistory(state)
      state.messageSearch.value = ''
      viewHistory.search = ''
      state.readerScrollIntent = false
      viewHistory.follow = true
      clearTimeout(state.searchTimer)
      state.searchTimer = 0
      syncWatchBarActive(state)
      syncMessageSearchClear(state)
      if (state.history.enabled) renderMessages(state, true)
      state.messageSearch.focus?.()
    })
    const moderators = $('[name="moderators"]', panel)
    const broadcaster = $('[name="broadcaster"]', panel)
    const vip = $('[name="vip"]', panel)
    const verified = $('[name="verified"]', panel)
    const users = $('[name="users"]', panel)
    moderators.checked = state.history.settings.moderators
    broadcaster.checked = state.history.settings.broadcaster
    vip.checked = state.history.settings.vip
    verified.checked = state.history.settings.verified
    state.status = $('.ttc-target-status', panel)
    state.targetMode = 'include'
    const listEqual = (a, b) => a === b || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]))
    state.updateSettings = (settings, message = '') => {
      const prev = state.history.settings || {}
      const vodModeChanged = normalizeVodTimeMode(prev.vodTimeMode) !== normalizeVodTimeMode(settings.vodTimeMode)
      const filterChanged = Boolean(prev.moderators) !== Boolean(settings.moderators) ||
        Boolean(prev.broadcaster) !== Boolean(settings.broadcaster) ||
        Boolean(prev.vip) !== Boolean(settings.vip) ||
        Boolean(prev.verified) !== Boolean(settings.verified) ||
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
    $('.ttc-vod-source-vod', panel)?.addEventListener('click', () => setVodSource(state, 'vod'))
    $('.ttc-vod-source-live', panel)?.addEventListener('click', event => {
      const btn = event?.currentTarget || $('.ttc-vod-source-live', panel)
      if (btn?.getAttribute?.('aria-disabled') === 'true') return
      setVodSource(state, 'live')
    })
    $('.ttc-vod-time-offset', panel).addEventListener('click', () => setVodTimeMode('offset'))
    $('.ttc-vod-time-broadcast', panel).addEventListener('click', () => setVodTimeMode('broadcast'))
    const applyRoles = () => state.updateSettings({ ...state.history.settings,
      moderators: moderators.checked, broadcaster: broadcaster.checked, vip: vip.checked, verified: verified.checked, replies: true })
    for (const input of [moderators, broadcaster, vip, verified]) input.addEventListener('change', applyRoles)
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
    $('[name="search-users"]', panel).addEventListener('input', () => renderTargets(state))
    const targetSettings = $('.ttc-targets', panel)
    const targetButton = $('.ttc-target-summary', panel)
    const messagesButton = $('.ttc-view-messages', panel)
    const setTargetsOpen = open => {
      const wasManaging = panel.classList.contains('ttc-managing')
      const viewHistory = getViewHistory(state)
      if (open && !wasManaging && state.history.enabled && !state.panel.hidden) {
        state.targetsReturnAnchor = !viewHistory?.follow ? captureViewportAnchor(state) : null
      }
      targetSettings.hidden = !open
      targetButton.setAttribute('aria-expanded', String(open))
      targetButton.setAttribute('aria-pressed', String(open))
      messagesButton?.setAttribute('aria-pressed', String(!open))
      panel.classList.toggle('ttc-managing', open)
      $('.ttc-message-search', panel).hidden = open
      if (!open && wasManaging && state.history.enabled && !state.panel.hidden) {
        if (viewHistory?.follow) {
          state.list.scrollTop = state.list.scrollHeight
          state.followScrollTop = state.list.scrollTop
        } else if (state.targetsReturnAnchor) {
          const anchor = state.targetsReturnAnchor
          state.targetsReturnAnchor = null
          state.restoringScroll = true
          restoreViewportAnchor(state, anchor)
          state.restoringScroll = false
          state.locationPinned = true
        }
      }
    }
    state.setTargetsOpen = setTargetsOpen
    messagesButton?.addEventListener('click', () => setTargetsOpen(false))
    targetButton.addEventListener('click', () => setTargetsOpen(true))
    setTargetsOpen(false)
    renderTargets(state)
    renderVodTimeMode(state)
    state.list.addEventListener('scroll', () => {
      if (!state.history.enabled || state.panel.hidden || state.restoringScroll) return
      const viewHistory = getViewHistory(state)
      if (!viewHistory.follow && state.locationPinned && !state.readerScrollIntent) return
      const nearBottom = state.list.scrollHeight - state.list.scrollTop - state.list.clientHeight < 40
      const movedUp = Number.isFinite(state.followScrollTop) && state.list.scrollTop < state.followScrollTop - 1
      // A delayed image can invalidate a pending programmatic scroll event.
      // Preserve following unless the reader actually moves up or scrolls.
      if (viewHistory.follow && !state.readerScrollIntent && !movedUp && !nearBottom) {
        scheduleListFollow(state)
        return
      }
      viewHistory.follow = nearBottom
      if (nearBottom) {
        state.readerScrollIntent = false
        state.followScrollTop = state.list.scrollTop
      }
      state.latest.hidden = viewHistory.follow
      if (!viewHistory.follow && state.hasOlderMessages && state.list.scrollTop <= LOAD_MORE_THRESHOLD) {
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
      getViewHistory(state).follow = true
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
    if (pendingDeletedFrame) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(pendingDeletedFrame)
      pendingDeletedFrame = 0
    }
    pendingDeletedMarks.clear()
    stopCommunityWatchTimer(mounted)
    clearWatchAudioSuspendTimer()
    watchAudioResumePending = null
    if (watchAudioContext?.state === 'running' && typeof watchAudioContext.suspend === 'function') {
      Promise.resolve(watchAudioContext.suspend()).catch(() => {})
    }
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
    mounted.header.classList.remove('ttc-vod-header', 'ttc-header-merged')
    mounted.host.classList.remove('ttc-host', 'ttc-active')
    mounted.scroller.classList.remove('ttc-source')
    clearVodMentionHighlights(mounted.scroller)
    clearNativeDeletedMarks(mounted.scroller)
    mounted = null
    syncWatchDocumentTitle(null)
  }

  const refresh = () => {
    if (!isChatEnabled()) {
      unmount()
      return
    }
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
    const state = { history: getHistory(channel), stream, header, scroller, host, vodSource: 'vod', liveHistory: null, savedSourceViews: new Map() }
    state.host.classList.add('ttc-host')
    scroller.classList.add('ttc-source')
    const button = element('button', {
      type: 'button',
      class: 'ttc-toggle',
      'aria-label': '切換指定用戶聊天室',
    }, [
      svgElement('svg', { width: '20', height: '20', viewBox: '0 0 24 24', 'aria-hidden': 'true' }, [
        svgElement('path', { fill: 'currentColor', d: 'M3 3h18v2l-7 8v6l-4 2v-8L3 5V3zm3 2 6 7 6-7H6z' }),
      ]),
    ])
    button.type = 'button'
    state.button = button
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
      if (captureMutations(mutations, state.history) && getViewHistory(state) === state.history) scheduleMessageRender(state)
    })
    state.observer.observe(scroller, { childList: true, subtree: true, characterData: true,
      attributes: true, attributeFilter: ['data-a-user', 'alt', 'src', 'srcset'] })
    mounted = state
    setEnabled(state, state.history.enabled)
    updateArchiveStatus(getViewHistory(state))
    syncCommunityWatch(state, { immediate: true })
  }

  const scheduleRefresh = () => {
    if (!isChatEnabled() || refreshTimer) return
    refreshTimer = setTimeout(() => { refreshTimer = 0; refresh() }, 250)
  }

  const syncSettings = () => {
    cachedSelfCookieAt = 0
    globalSettings = defaultSettings()
    if (!histories.size) {
      globalSettings = loadSettings()
    } else {
      for (const history of histories.values()) {
        history.settings = loadSettings(history.channel)
        syncHistoryTimes(history)
      }
    }
    if (!mounted) return
    if (mounted.liveHistory) {
      mounted.liveHistory.settings = loadSettings(mounted.liveHistory.channel)
      syncHistoryTimes(mounted.liveHistory)
    }
    const { panel, history } = mounted
    $('[name="moderators"]', panel).checked = history.settings.moderators
    $('[name="broadcaster"]', panel).checked = history.settings.broadcaster
    $('[name="vip"]', panel).checked = history.settings.vip
    $('[name="verified"]', panel).checked = history.settings.verified
    renderTargets(mounted)
    renderVodHistoryControls(mounted)
    syncCommunityWatch(mounted)
    if (normalizeVodTimeMode(history.settings.vodTimeMode) === 'broadcast' &&
      history.channel.startsWith('vod:') && !Number.isFinite(history.vodStartTime)) {
      ensureVodStartTime(history)
    }
    captureTree(mounted.scroller, history)
    if (history.enabled) renderMessages(mounted, true)
  }

  let chatStyleEl = null
  const cleanupExtraDomForDisable = () => {
    clearTimeout(refreshTimer)
    refreshTimer = 0
    if (favoritePickerSyncFrame) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(favoritePickerSyncFrame)
      favoritePickerSyncFrame = 0
    }
    if (pinnedSidebarSyncFrame) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(pinnedSidebarSyncFrame)
      pinnedSidebarSyncFrame = 0
    }
    unmount()
    if (hookedPersonalSection) {
      const inst = hookedPersonalSection
      hookedPersonalSection = null
      applyPinnedOrderToPersonalSection(inst)
      if (inst.render === inst._ttcWrappedRender && inst._ttcOrigRender) {
        inst.render = inst._ttcOrigRender
        delete inst._ttcRenderHooked
        delete inst._ttcOrigRender
        delete inst._ttcWrappedRender
      }
      if (inst.props?.sort?.setSortType) {
        refreshPersonalSection(inst, { nudgeSort: true })
      } else {
        clearPersonalSectionSortNudge({ restore: true, inst })
        refreshPersonalSection(inst, { nudgeSort: false })
      }
    } else {
      clearPersonalSectionSortNudge({ restore: true })
    }
    for (const el of $$('.ttc-fav-emotes')) el.remove()
    for (const el of $$('[data-ttc-fav]')) el.removeAttribute?.('data-ttc-fav')
    for (const el of $$('.ttc-pin-streamer-btn')) el.remove()
    for (const list of $$('.ttc-followed-list')) {
      list.classList?.remove('ttc-followed-list')
      for (const child of [...(list.children || [])]) {
        if (child?.style) child.style.order = ''
        child?.classList?.remove('ttc-pinned-item')
      }
    }
    for (const el of $$('.ttc-pinned-item')) el.classList?.remove('ttc-pinned-item')
    for (const card of $$('.ttc-side-nav-card')) card.classList?.remove('ttc-side-nav-card')
    for (const avatar of $$('.ttc-side-nav-avatar')) avatar.classList?.remove('ttc-side-nav-avatar')
    ext?.updateWatchStatus?.('', 0)
  }

  let domInitialized = false
  const initDom = () => {
    if (domInitialized || !document.body) return
    domInitialized = true
    const style = document.createElement('style')
    style.id = 'twt-chat-tweaks-style'
    chatStyleEl = style
    style.textContent = `
      .ttc-toggle { position: relative; display: inline-flex; align-items: center; justify-content: center; flex: 0 0 32px; width: 32px; height: 32px; padding: 0; border: 0; border-radius: 50%; color: inherit; background: transparent; cursor: pointer; }
      .ttc-vod-header { position: relative; box-sizing: border-box; padding-inline: 48px; }
      .ttc-vod-header > .ttc-toggle { position: absolute; inset-inline-end: 8px; inset-block-start: 50%; transform: translateY(-50%); }
      .ttc-toggle:not(:last-child) { margin-right: 8px; }
      .ttc-toggle:hover { background: var(--color-background-button-text-hover, #ffffff22); }
      .ttc-toggle:active { background: var(--color-background-button-text-active, #ffffff33); }
      .ttc-toggle[aria-pressed="true"] { color: var(--color-text-link, #bf94ff); background: var(--color-background-button-text-hover, #ffffff22); }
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
      .ttc-toolbar { flex: 0 0 auto; padding: 10px 10px 8px; border-bottom: 1px solid var(--color-border-base, rgba(255, 255, 255, 0.12)); }
      .ttc-options { display: flex; align-items: center; gap: 6px; flex-wrap: nowrap; font-size: 12px; }
      .ttc-view-switch { display: inline-flex; align-items: center; gap: 2px; flex-shrink: 0; padding: 2px; border: 1px solid var(--color-border-base, rgba(255, 255, 255, 0.12)); border-radius: 6px; background: var(--color-background-button-text-hover, rgba(255, 255, 255, 0.06)); }
      .ttc-panel .ttc-view-switch button { display: inline-flex; align-items: center; justify-content: center; padding: 3px 8px; border: 0; border-radius: 4px; color: var(--color-text-alt-2, #adadb8); background: transparent; font: inherit; font-size: 11px; font-weight: 600; line-height: 1.3; white-space: nowrap; cursor: pointer; }
      .ttc-panel .ttc-view-switch button:hover { color: var(--color-text-base, #efeff1); background: var(--color-background-button-text-hover, rgba(255, 255, 255, 0.08)); }
      .ttc-panel .ttc-view-switch button[aria-pressed="true"] { color: #fff; background: #9147ff; }
      .ttc-managing .ttc-vod-bar, .ttc-managing .ttc-vod-time-modes { display: none !important; }
      .ttc-vod-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: nowrap; box-sizing: border-box; block-size: 34px; margin-top: 8px; padding-bottom: 0; border-bottom: 1px solid var(--color-border-base, rgba(255, 255, 255, 0.12)); }
      .ttc-vod-source-modes { display: inline-flex; align-items: stretch; gap: 12px; flex-shrink: 0; align-self: stretch; }
      .ttc-panel .ttc-vod-source-modes button { display: inline-flex; align-items: center; justify-content: center; min-inline-size: 0; min-block-size: 28px; padding: 3px 2px 6px; margin-bottom: -1px; border: 0; border-bottom: 2px solid transparent; border-radius: 0; color: var(--color-text-alt-2, #adadb8); background: transparent; font: inherit; font-size: 11.5px; font-weight: 600; line-height: 1.3; white-space: nowrap; cursor: pointer; }
      .ttc-panel .ttc-vod-source-modes button:focus-visible { outline-offset: 1px; border-radius: 3px; }
      .ttc-panel .ttc-vod-source-modes button[aria-pressed="true"] { color: var(--color-text-base, #efeff1); border-bottom-color: #9147ff; }
      .ttc-panel .ttc-vod-source-modes button[aria-disabled="true"] { opacity: 0.42; cursor: not-allowed; }
      .ttc-vod-time-modes { display: inline-flex; align-items: center; gap: 2px; flex-shrink: 0; margin-left: auto; margin-bottom: 2px; padding: 2px; border: 1px solid var(--color-border-base, rgba(255, 255, 255, 0.12)); border-radius: 5px; background: var(--color-background-button-text-hover, rgba(255, 255, 255, 0.05)); }
      .ttc-panel .ttc-vod-time-modes button { display: inline-flex; align-items: center; justify-content: center; min-inline-size: 0; min-block-size: 24px; padding: 0 7px; border: 0; border-radius: 3px; color: var(--color-text-alt-2, #adadb8); background: transparent; font: inherit; font-size: 10.5px; font-weight: 500; line-height: 1.3; white-space: nowrap; cursor: pointer; }
      .ttc-panel .ttc-vod-time-modes button[aria-pressed="true"] { color: var(--color-text-base, #efeff1); background: var(--color-background-button-text-active, rgba(255, 255, 255, 0.16)); box-shadow: inset 0 0 0 1px var(--color-border-base, rgba(255, 255, 255, 0.14)); font-weight: 600; }
      @media (hover: hover) {
        .ttc-panel .ttc-vod-source-modes button:not([aria-pressed="true"]):not([aria-disabled="true"]):hover { color: var(--color-text-base, #efeff1); }
        .ttc-panel .ttc-vod-time-modes button:not([aria-pressed="true"]):hover { color: var(--color-text-base, #efeff1); background: var(--color-background-button-text-hover, rgba(255, 255, 255, 0.08)); }
      }
      @media (prefers-reduced-motion: no-preference) {
        .ttc-panel .ttc-vod-source-modes button, .ttc-panel .ttc-vod-time-modes button { transition: color 0.14s ease, background-color 0.14s ease, border-color 0.14s ease; }
      }
      @media (prefers-contrast: more) {
        .ttc-vod-bar { border-bottom-color: currentColor; }
        .ttc-vod-time-modes { border-color: currentColor; }
        .ttc-panel .ttc-vod-source-modes button[aria-pressed="true"] { border-bottom-color: currentColor; }
        .ttc-panel .ttc-vod-time-modes button[aria-pressed="true"] { outline: 2px solid currentColor; outline-offset: -2px; }
      }
      @media (forced-colors: active) {
        .ttc-vod-bar { border-bottom-color: ButtonText; }
        .ttc-vod-time-modes { border-color: ButtonText; }
        .ttc-panel .ttc-vod-source-modes button[aria-pressed="true"] { color: Highlight; border-bottom-color: Highlight; forced-color-adjust: none; }
        .ttc-panel .ttc-vod-time-modes button[aria-pressed="true"] { color: HighlightText; background: Highlight; forced-color-adjust: none; }
      }
      .ttc-message-search { position: relative; display: flex; align-items: center; margin-top: 8px; }
      .ttc-search-icon { position: absolute; inset-inline-start: 8px; width: 14px; height: 14px; color: var(--color-text-alt-2, #adadb8); pointer-events: none; }
      .ttc-message-search input[type="search"] { box-sizing: border-box; width: 100%; min-width: 0; height: 28px; padding: 4px 26px 4px 28px; border: 1px solid var(--color-border-base, rgba(255, 255, 255, 0.16)); border-radius: 6px; color: inherit; background: transparent; font: inherit; font-size: 12px; }
      .ttc-message-search input[type="search"]::-webkit-search-cancel-button { display: none; }
      .ttc-message-search input[type="search"]:focus { border-color: #9147ff; }
      .ttc-panel .ttc-search-clear { position: absolute; inset-inline-end: 4px; display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; padding: 0; border: 0; border-radius: 4px; color: var(--color-text-alt-2, #adadb8); background: transparent; font-size: 14px; line-height: 1; cursor: pointer; }
      .ttc-panel .ttc-search-clear:hover { color: var(--color-text-base, #efeff1); background: var(--color-background-button-text-hover, rgba(255, 255, 255, 0.12)); }
      .ttc-managing .ttc-message-search { display: none; }
      .ttc-roles { display: flex; align-items: center; justify-content: space-between; gap: 2px; flex-wrap: nowrap; overflow-x: auto; scrollbar-width: none; flex-shrink: 0; padding: 6px 0; margin-bottom: 0; border-bottom: 1px solid var(--color-border-base, rgba(255, 255, 255, 0.14)); }
      .ttc-roles::-webkit-scrollbar { display: none; }
      .ttc-role { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; }
      .ttc-roles .ttc-role { position: relative; gap: 0; flex-shrink: 0; }
      .ttc-roles .ttc-role-input { position: absolute; clip-path: inset(50%); overflow: hidden; width: 1px; height: 1px; margin: -1px; padding: 0; border: 0; white-space: nowrap; }
      .ttc-roles label { display: inline-flex; align-items: center; gap: 4px; padding: 4px 5px; border-radius: 4px; color: var(--color-text-alt-2, #adadb8); background: transparent; font-size: 11px; font-weight: 500; line-height: 1.2; white-space: nowrap; cursor: pointer; user-select: none; }
      .ttc-roles label:hover { background: var(--color-background-button-text-hover, rgba(255, 255, 255, 0.08)); color: var(--color-text-base, #efeff1); }
      .ttc-roles .ttc-role-input:checked + label { color: var(--color-text-base, #efeff1); background: var(--color-background-button-text-hover, rgba(255, 255, 255, 0.12)); }
      .ttc-roles .ttc-role-input:focus-visible + label { outline: 2px solid #9147ff; outline-offset: 1px; }
      .ttc-role-dot { display: inline-flex; align-items: center; justify-content: center; width: 7px; height: 7px; flex-shrink: 0; border-radius: 999px; background: var(--color-border-base, rgba(255, 255, 255, 0.28)); }
      .ttc-role[data-role="broadcaster"] .ttc-role-input:checked + label .ttc-role-dot { background: #f59e0b; }
      .ttc-role[data-role="moderators"] .ttc-role-input:checked + label .ttc-role-dot { background: #22c55e; }
      .ttc-role[data-role="vip"] .ttc-role-input:checked + label .ttc-role-dot { background: #e879f9; }
      .ttc-role[data-role="verified"] .ttc-role-dot { width: 11px; height: 11px; }
      .ttc-role[data-role="verified"] .ttc-role-dot::after { content: '✓'; content: '✓' / ''; font-size: 7.5px; font-weight: 700; line-height: 1; color: var(--color-background-base, #18181b); opacity: 0.7; }
      .ttc-role[data-role="verified"] .ttc-role-input:checked + label .ttc-role-dot { background: #9147ff; }
      .ttc-role[data-role="verified"] .ttc-role-input:checked + label .ttc-role-dot::after { color: #ffffff; opacity: 1; }
      .ttc-count { margin-left: auto; flex-shrink: 0; padding: 2px 7px; border-radius: 4px; background: var(--color-background-button-text-hover, rgba(255, 255, 255, 0.08)); font-size: 11px; font-weight: 500; white-space: nowrap; font-variant-numeric: tabular-nums; color: var(--color-text-alt-2, #adadb8); }
      .ttc-users { display: flex; align-items: center; gap: 6px; }
      .ttc-users label { white-space: nowrap; }
      .ttc-users input { display: block; box-sizing: border-box; flex: 1; min-width: 0; width: 100%; padding: 5px 8px; border: 1px solid var(--color-border-base, #ffffff44); border-radius: 4px; color: inherit; background: var(--color-background-input, #ffffff11); font-size: 12px; }
      .ttc-users input, .ttc-users button[type="submit"] { box-sizing: border-box; height: 30px; font: inherit; }
      .ttc-users button[type="submit"] { display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; padding: 0 12px; border: 1px solid transparent; border-radius: 4px; color: #fff; background: #9147ff; font-weight: 600; line-height: 1; cursor: pointer; }
      .ttc-users button[type="submit"]:hover { background: #772ce8; }
      .ttc-empty { padding: 24px 16px; text-align: center; font-size: 12px; line-height: 1.5; color: var(--color-text-alt-2, #adadb8); }
      .ttc-history-status { margin: 0; padding: 8px 12px; color: var(--color-text-alt-2, #adadb8); font-size: 12px; }
      .ttc-list, .ttc-target-list, .ttc-managing > .ttc-toolbar { --ttc-scrollbar-thumb: rgba(255, 255, 255, 0.28); --ttc-scrollbar-track: transparent; scrollbar-color: var(--ttc-scrollbar-thumb) var(--ttc-scrollbar-track); scrollbar-width: thin; overscroll-behavior: contain; }
      :is(.video-chat, .stream-chat) :is(.vod-message, .chat-line__message, [data-a-target="chat-line-message"], [data-test-selector="message-layout"]).ttc-vod-target-line { background: rgba(245, 158, 11, 0.16); background: color-mix(in srgb, #f59e0b 16%, transparent); box-shadow: inset 3px 0 0 #f59e0b; border-radius: 4px; }
      :is(.video-chat, .stream-chat) :is(.vod-message, .chat-line__message, [data-a-target="chat-line-message"], [data-test-selector="message-layout"]).ttc-vod-target-line:hover { background: rgba(245, 158, 11, 0.24); background: color-mix(in srgb, #f59e0b 24%, transparent); }
      :is(.video-chat, .stream-chat) :is(.vod-message, .chat-line__message, [data-a-target="chat-line-message"], [data-test-selector="message-layout"]).ttc-vod-mention-line { background: var(--color-background-button-text-hover, rgba(145, 71, 255, 0.14)); background: color-mix(in srgb, var(--color-text-link, #9147ff) 14%, transparent); box-shadow: inset 3px 0 0 var(--color-text-link, #9147ff); border-radius: 4px; }
      :is(.video-chat, .stream-chat) :is(.vod-message, .chat-line__message, [data-a-target="chat-line-message"], [data-test-selector="message-layout"]).ttc-vod-mention-line:hover { background: var(--color-background-button-text-active, rgba(145, 71, 255, 0.22)); background: color-mix(in srgb, var(--color-text-link, #9147ff) 22%, transparent); }
      :is(.video-chat, .stream-chat) :is(.vod-message, .chat-line__message, [data-a-target="chat-line-message"], [data-test-selector="message-layout"]).ttc-vod-mention-line .mention-fragment:not(.mention-fragment--recipient):not(.mention-fragment--sender) { color: var(--color-text-link, #bf94ff); font-weight: 600; }
      :is(.video-chat, .stream-chat) :is(.vod-message, .chat-line__message, [data-a-target="chat-line-message"], [data-test-selector="message-layout"]).ttc-self-mention-line { background: rgba(244, 63, 94, 0.18); background: color-mix(in srgb, #f43f5e 18%, transparent); box-shadow: inset 3px 0 0 #f43f5e; border-radius: 4px; }
      :is(.video-chat, .stream-chat) :is(.vod-message, .chat-line__message, [data-a-target="chat-line-message"], [data-test-selector="message-layout"]).ttc-self-mention-line:hover { background: rgba(244, 63, 94, 0.26); background: color-mix(in srgb, #f43f5e 26%, transparent); }
      :is(.video-chat, .stream-chat) :is(.vod-message, .chat-line__message, [data-a-target="chat-line-message"], [data-test-selector="message-layout"]).ttc-self-mention-line .mention-fragment:not(.mention-fragment--recipient):not(.mention-fragment--sender) { color: #fda4af; font-weight: 700; }
      .tw-root--theme-light :is(.video-chat, .stream-chat) :is(.vod-message, .chat-line__message, [data-a-target="chat-line-message"], [data-test-selector="message-layout"]).ttc-self-mention-line .mention-fragment:not(.mention-fragment--recipient):not(.mention-fragment--sender) { color: #be123c; }
      @media (prefers-contrast: more) {
        .ttc-list, .ttc-target-list, .ttc-managing > .ttc-toolbar { --ttc-scrollbar-thumb: #ffffff; --ttc-scrollbar-track: #000000; }
        .ttc-toggle:focus-visible, .ttc-panel button:focus-visible, .ttc-panel input:focus-visible, .ttc-replies-toggle:focus-visible { outline: 2px solid currentColor; }
        :is(.video-chat, .stream-chat) :is(.vod-message, .chat-line__message, [data-a-target="chat-line-message"], [data-test-selector="message-layout"]).ttc-vod-target-line { outline: 2px solid currentColor; outline-offset: -2px; box-shadow: inset 4px 0 0 #f59e0b; }
        :is(.video-chat, .stream-chat) :is(.vod-message, .chat-line__message, [data-a-target="chat-line-message"], [data-test-selector="message-layout"]).ttc-vod-mention-line { outline: 1px solid currentColor; outline-offset: -1px; box-shadow: inset 4px 0 0 currentColor; }
        :is(.video-chat, .stream-chat) :is(.vod-message, .chat-line__message, [data-a-target="chat-line-message"], [data-test-selector="message-layout"]).ttc-self-mention-line { outline: 2px solid currentColor; outline-offset: -2px; box-shadow: inset 4px 0 0 #f43f5e; }
      }
      .ttc-list { flex: 1; min-height: 0; overflow: auto; padding: 2px 0; }
      .ttc-message { padding: 6px 10px; border-bottom: 1px solid var(--color-border-base, rgba(255, 255, 255, 0.07)); overflow-wrap: anywhere; line-height: 1.55; content-visibility: auto; contain-intrinsic-size: auto none auto 32px; }
      .ttc-message.ttc-has-reply { contain-intrinsic-size: auto none auto 52px; }
      .ttc-thread, .ttc-reply-group { padding: 6px 10px; border-bottom: 1px solid var(--color-border-base, rgba(255, 255, 255, 0.07)); content-visibility: auto; contain-intrinsic-size: auto none auto 32px; }
      .ttc-thread:hover, .ttc-reply-group:hover { background: var(--color-background-button-text-hover, rgba(255, 255, 255, 0.06)); }
      .ttc-thread-head { overflow-wrap: anywhere; line-height: 1.55; }
      .ttc-thread-head > .ttc-message { display: inline; padding: 0; border-bottom: 0; content-visibility: visible; contain-intrinsic-size: auto; }
      .ttc-thread-head > .ttc-message:hover { background: transparent; }
      .ttc-thread-head > .ttc-message > :last-child:not(.ttc-reply) { display: inline; }
      .ttc-reply { display: flex; align-items: baseline; gap: 4px; margin-bottom: 3px; padding-left: 6px; border-left: 2px solid var(--color-border-base, rgba(255, 255, 255, 0.24)); color: var(--color-text-alt-2, #adadb8); font-size: 11.5px; line-height: 1.4; overflow-wrap: anywhere; }
      .ttc-reply::before { content: '↩'; content: '↩' / ''; flex: 0 0 auto; opacity: 0.85; }
      .ttc-reply-text { flex: 1; min-inline-size: 0; }
      .ttc-reply-author { font-weight: 600; }
      .ttc-reply-deleted { font-style: italic; }
      .ttc-orphan-tag { display: inline-block; margin-right: 6px; padding: 0 4px; border-radius: 3px; color: var(--color-text-alt-2, #adadb8); background: var(--color-background-button-text-hover, #ffffff18); font-size: 10px; line-height: 1.4; vertical-align: baseline; }
      .ttc-replies-toggle { display: inline-flex; align-items: center; gap: 3px; margin-left: 6px; padding: 1px 7px; border: 0; border-radius: 999px; color: var(--color-text-link, #bf94ff); background: rgba(145, 71, 255, 0.16); font: inherit; font-size: 11px; font-weight: 600; line-height: 1.4; white-space: nowrap; vertical-align: baseline; cursor: pointer; user-select: none; }
      .ttc-replies-toggle:hover { background: rgba(145, 71, 255, 0.28); }
      .ttc-replies-toggle:focus-visible { outline: 2px solid #9147ff; outline-offset: 1px; }
      .ttc-replies-toggle::before { content: '▸'; content: '▸' / ''; display: inline-block; flex-shrink: 0; font-size: 10px; line-height: 1; }
      .ttc-replies-toggle[aria-expanded="true"]::before { transform: rotate(90deg); }
      @media (prefers-reduced-motion: no-preference) {
        .ttc-replies-toggle::before { transition: transform 0.15s ease; }
      }
      .ttc-replies-list { margin: 5px 0 2px 8px; padding-left: 10px; border-left: 2px solid var(--color-border-base, rgba(255, 255, 255, 0.22)); }
      .ttc-replies-list > .ttc-message { padding: 3px 6px; border-bottom: 0; }
      .ttc-replies-list > .ttc-message.ttc-has-reply { contain-intrinsic-size: auto none auto 30px; }
      .ttc-replies-list > .ttc-message > .ttc-reply { display: none; }
      .ttc-message[data-date]::before, .ttc-thread[data-date]::before, .ttc-reply-group[data-date]::before { content: attr(data-date); display: block; margin: 0 0 6px; padding: 2px 0 5px; border-bottom: 1px solid var(--color-border-base, rgba(255, 255, 255, 0.12)); color: var(--color-text-alt-2, #adadb8); font-size: 10.5px; font-weight: 600; text-align: center; letter-spacing: 0.06em; }
      .ttc-message:hover { background: var(--color-background-button-text-hover, rgba(255, 255, 255, 0.06)); }
      .ttc-time { margin-right: 6px; color: var(--color-text-alt-2, #adadb8); font-size: 10.5px; font-variant-numeric: tabular-nums; }
      .ttc-message > img { width: 16px; height: 16px; margin-right: 3px; border-radius: 2px; vertical-align: text-bottom; }
      .ttc-message .chat-image { max-height: 24px; vertical-align: middle; }
      .ttc-message a { color: var(--color-text-link, #bf94ff); text-decoration: none; overflow-wrap: anywhere; }
      .ttc-message a:hover { text-decoration: underline; }
      .ttc-panel .ttc-latest { position: absolute; bottom: 10px; align-self: center; padding: 5px 12px; border: 1px solid var(--color-border-base, rgba(255, 255, 255, 0.22)); border-radius: 999px; color: var(--color-text-base, #efeff1); background: var(--color-background-base, rgba(24, 24, 27, 0.92)); backdrop-filter: blur(8px); box-shadow: 0 4px 14px rgba(0, 0, 0, 0.32); font-size: 12px; font-weight: 600; cursor: pointer; }
      .ttc-panel .ttc-latest::before { content: '↓ '; content: '↓ ' / ''; }
      .ttc-panel .ttc-latest:hover { border-color: #9147ff; color: var(--color-text-link, #bf94ff); }
      .ttc-managing > .ttc-toolbar { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow-y: auto; border-bottom: 0; }
      .ttc-managing > .ttc-empty, .ttc-managing > .ttc-list, .ttc-managing > .ttc-latest { display: none !important; }
      .ttc-options { flex-shrink: 0; }
      .ttc-managing .ttc-options { padding-bottom: 8px; border-bottom: 1px solid var(--color-border-base, rgba(255, 255, 255, 0.14)); }
      .ttc-targets { margin-top: 0; flex: 1; min-height: 0; display: flex; flex-direction: column; }
      .ttc-targets > :not(.ttc-target-list) { flex-shrink: 0; }
      .ttc-target-modes { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 0; margin: 0 0 10px; border-bottom: 1px solid var(--color-border-base, rgba(255, 255, 255, 0.14)); }
      .ttc-panel .ttc-target-modes button { min-inline-size: 0; padding: 8px 4px; margin-bottom: -1px; border: 0; border-bottom: 2px solid transparent; border-radius: 0; color: var(--color-text-alt-2, #adadb8); background: transparent; font-size: 12px; font-weight: 600; white-space: nowrap; text-align: center; cursor: pointer; }
      .ttc-panel .ttc-target-modes button:hover { color: var(--color-text-base, #efeff1); background: var(--color-background-button-text-hover, rgba(255, 255, 255, 0.08)); }
      .ttc-panel .ttc-target-modes button[aria-pressed="true"] { color: var(--color-text-base, #efeff1); background: transparent; }
      .ttc-panel .ttc-target-modes .ttc-mode-include[aria-pressed="true"] { border-bottom-color: #9147ff; }
      .ttc-panel .ttc-target-modes .ttc-mode-exclude[aria-pressed="true"] { border-bottom-color: #ef4444; }
      .ttc-panel .ttc-target-modes .ttc-mode-watch[aria-pressed="true"] { border-bottom-color: #22c55e; }
      .ttc-watch-meta-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding-bottom: 8px; margin-bottom: 8px; border-bottom: 1px solid var(--color-border-base, rgba(255, 255, 255, 0.12)); font-size: 11px; color: var(--color-text-alt-2, #adadb8); }
      .ttc-watch-meta { min-inline-size: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .ttc-panel .ttc-watch-refresh { flex-shrink: 0; min-block-size: 22px; padding: 2px 8px; border: 1px solid var(--color-border-base, rgba(255, 255, 255, 0.18)); border-radius: 4px; color: var(--color-text-base, #efeff1); background: var(--color-background-button-text-hover, rgba(255, 255, 255, 0.08)); font: inherit; font-size: 11px; font-weight: 600; line-height: 1.3; cursor: pointer; }
      .ttc-panel .ttc-watch-refresh[aria-disabled="true"] { opacity: 0.55; cursor: default; }
      .ttc-watch-chip:focus-visible, .ttc-panel .ttc-watch-refresh:focus-visible { outline: 2px solid #9147ff; outline-offset: 1px; }
      .ttc-watch-dot { width: 7px; height: 7px; flex-shrink: 0; border-radius: 50%; border: 1px solid transparent; background: #22c55e; }
      .ttc-watch-bar { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
      .ttc-managing .ttc-watch-bar, .ttc-watch-bar[hidden], .ttc-watch-banner[hidden] { display: none !important; }
      .ttc-header-merged { border-bottom-color: transparent !important; box-shadow: none !important; }
      .ttc-watch-banner { display: flex; align-items: center; justify-content: center; flex-shrink: 0; box-sizing: border-box; width: 100%; min-inline-size: 0; padding: 4px 10px; border-bottom: 1px solid var(--color-border-base, rgba(255, 255, 255, 0.1)); color: var(--color-text-base, #efeff1); background: var(--color-background-base, #18181b); font-size: 11px; line-height: 1.3; }
      .ttc-watch-banner-list { display: flex; align-items: center; gap: 6px; flex: 0 1 auto; max-width: 100%; min-inline-size: 0; flex-wrap: nowrap; overflow-x: auto; scrollbar-width: none; overscroll-behavior-x: contain; }
      .ttc-watch-banner-list::-webkit-scrollbar { display: none; }
      .ttc-watch-banner-item { display: inline-flex; align-items: center; gap: 5px; flex-shrink: 0; padding: 2px 7px; border: 1px solid transparent; border-radius: 999px; color: var(--color-text-base, #efeff1); background: var(--color-background-button-text-hover, rgba(255, 255, 255, 0.06)); font-size: 11px; line-height: 1.3; white-space: nowrap; cursor: default; }
      .ttc-watch-role-dot { width: 7px; height: 7px; flex-shrink: 0; border-radius: 50%; border: 1px solid transparent; background: #38bdf8; }
      .ttc-watch-role-dot[data-role="mod"] { background: #22c55e; }
      .ttc-watch-role-dot[data-role="vip"] { background: #e879f9; }
      .ttc-watch-role-dot[data-role="live"] { background: #38bdf8; }
      .ttc-panel .ttc-watch-chip { display: inline-flex; align-items: center; gap: 4px; min-inline-size: 0; max-inline-size: 100%; min-block-size: 24px; padding: 2px 8px; border: 1px solid rgba(34, 197, 94, 0.4); border-radius: 999px; color: var(--color-text-base, #efeff1); background: rgba(34, 197, 94, 0.14); font: inherit; font-size: 11px; line-height: 1.3; cursor: pointer; }
      .ttc-panel .ttc-watch-chip[aria-pressed="true"] { border-color: #9147ff; background: rgba(145, 71, 255, 0.24); }
      .ttc-watch-role { flex-shrink: 0; padding: 0 4px; border: 1px solid transparent; border-radius: 3px; font-size: 10px; font-weight: 700; line-height: 1.4; letter-spacing: 0.02em; }
      .ttc-watch-role[data-role="mod"] { color: #22c55e; background: rgba(34, 197, 94, 0.18); }
      .ttc-watch-role[data-role="vip"] { color: #e879f9; background: rgba(224, 5, 185, 0.18); }
      .ttc-watch-role[data-role="live"] { color: #38bdf8; background: rgba(56, 189, 248, 0.18); }
      .ttc-watch-name { min-inline-size: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      @media (hover: hover) {
        .ttc-panel button.ttc-watch-chip:hover { background: rgba(34, 197, 94, 0.25); }
        .ttc-panel button.ttc-watch-chip[aria-pressed="true"]:hover { background: rgba(145, 71, 255, 0.34); }
        .ttc-panel .ttc-watch-refresh:not([aria-disabled="true"]):hover { background: var(--color-background-button-text-active, rgba(255, 255, 255, 0.16)); color: var(--color-text-base, #efeff1); }
      }
      @media (prefers-reduced-motion: no-preference) {
        .ttc-watch-chip { transition: background-color 0.15s ease, border-color 0.15s ease; }
      }
      @media (prefers-contrast: more) {
        .ttc-watch-banner { border-bottom-color: currentColor; }
        .ttc-panel .ttc-watch-chip, .ttc-panel .ttc-watch-refresh, .ttc-watch-banner-item { border-color: currentColor; }
        .ttc-watch-chip:focus-visible, .ttc-panel .ttc-watch-refresh:focus-visible { outline: 2px solid currentColor; }
      }
      @media (forced-colors: active) {
        .ttc-watch-banner { border-bottom-color: ButtonText; color: ButtonText; background: ButtonFace; }
        .ttc-panel .ttc-watch-chip, .ttc-panel .ttc-watch-refresh, .ttc-watch-banner-item { border: 1px solid ButtonText; color: ButtonText; background: ButtonFace; }
        .ttc-panel .ttc-watch-chip[aria-pressed="true"] { outline: 2px solid Highlight; }
        .ttc-watch-dot, .ttc-watch-role-dot { border-color: ButtonText; background: Highlight; forced-color-adjust: none; }
      }
      .ttc-target-search { display: flex; align-items: center; gap: 6px; margin-top: 6px; white-space: nowrap; }
      .ttc-target-search input { display: block; box-sizing: border-box; flex: 1; min-width: 0; width: 100%; height: 28px; padding: 4px 8px; border: 1px solid var(--color-border-base, rgba(255, 255, 255, 0.16)); border-radius: 4px; color: inherit; background: transparent; font-size: 12px; }
      .ttc-target-list { list-style: none; padding: 0; margin: 8px 0 0; flex: 1; min-height: 40px; overflow-y: auto; scrollbar-width: thin; }
      .ttc-target-list li { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 4px 6px; border-bottom: 1px solid var(--color-border-base, rgba(255, 255, 255, 0.08)); border-radius: 4px; font-size: 12px; }
      .ttc-target-list li:hover { background: var(--color-background-button-text-hover, rgba(255, 255, 255, 0.08)); }
      .ttc-target-list .ttc-target-name { flex: 1; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
      .ttc-panel .ttc-target-list .ttc-target-remove { display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; width: 24px; height: 24px; padding: 0; border: 0; border-radius: 4px; background: transparent; color: var(--color-text-alt-2, #adadb8); font-size: 15px; line-height: 1; opacity: 0.65; cursor: pointer; }
      .ttc-panel .ttc-target-list li:hover .ttc-target-remove, .ttc-panel .ttc-target-list .ttc-target-remove:hover, .ttc-panel .ttc-target-list .ttc-target-remove:focus-visible { opacity: 1; color: var(--color-text-base, #efeff1); background: var(--color-background-button-text-hover, rgba(255, 255, 255, 0.14)); }
      .ttc-target-empty, .ttc-target-status { margin: 6px 0 0; font-size: 11px; color: var(--color-text-alt-2, #adadb8); }
      .ttc-target-status:empty { display: none; }
      .ttc-deleted-line > *, .ttc-deleted-message { opacity: 0.68; }
      .ttc-deleted-line [data-a-target="chat-line-message-body"],
      .ttc-deleted-line [data-test-selector="message-text"],
      .ttc-deleted-message > :not(.ttc-time):not(.ttc-reply):not(.ttc-deleted-tag):not(strong):not(img) { text-decoration: line-through; }
      .ttc-deleted-tag { display: inline-block; margin-left: 6px; padding: 0 5px; border: 1px solid var(--color-border-base, rgba(255, 255, 255, 0.22)); border-radius: 3px; color: var(--color-text-alt-2, #adadb8); background: var(--color-background-button-text-hover, rgba(255, 255, 255, 0.08)); font-size: 10px; line-height: 1.4; text-decoration: none !important; vertical-align: baseline; }
      .ttc-fav-emotes { padding: 8px 10px; margin-bottom: 6px; border-bottom: 1px solid var(--color-border-base, rgba(255, 255, 255, 0.14)); }
      .ttc-fav-header { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 12px; font-weight: 600; color: var(--color-text-alt-2, #adadb8); }
      .ttc-fav-status { font-size: 11px; font-weight: 400; color: var(--color-text-link, #bf94ff); }
      .ttc-fav-empty { margin: 4px 0 0; font-size: 11px; color: var(--color-text-alt-2, #adadb8); }
      .ttc-fav-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(34px, 1fr)); gap: 4px; margin-top: 6px; }
      .ttc-fav-emote-btn { display: inline-flex; align-items: center; justify-content: center; min-inline-size: 32px; min-block-size: 32px; padding: 3px; border: 0; border-radius: 4px; background: transparent; cursor: pointer; }
      .ttc-fav-emote-btn:hover { background: var(--color-background-button-text-hover, rgba(255, 255, 255, 0.14)); }
      .ttc-fav-emote-btn:focus-visible { outline: 2px solid #9147ff; outline-offset: 1px; }
      .ttc-fav-emote-btn[data-dragging="true"] { opacity: 0.45; }
      .ttc-fav-emote-btn[data-drag-over="true"] { box-shadow: inset 2px 0 0 #9147ff; background: var(--color-background-button-text-hover, rgba(145, 71, 255, 0.2)); }
      .ttc-fav-emote-img { max-width: 28px; max-height: 28px; object-fit: contain; pointer-events: none; }
      [data-ttc-fav="true"] { position: relative; }
      [data-ttc-fav="true"]::after { content: '★'; content: '★' / ''; position: absolute; top: 1px; right: 2px; font-size: 9px; line-height: 1; color: #f59e0b; pointer-events: none; }
      .ttc-followed-list { display: flex !important; flex-direction: column !important; }
      .ttc-side-nav-card { position: relative; }
      .ttc-pin-streamer-btn { position: absolute; inset-inline-start: 4px; inset-block-start: calc(50% + 1px); z-index: 2; display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; padding: 0; border: 1px solid var(--color-border-base, rgba(255, 255, 255, 0.18)); border-radius: 50%; background: var(--color-background-base, rgba(24, 24, 27, 0.92)); color: var(--color-text-alt-2, #adadb8); font-size: 11px; line-height: 1; cursor: pointer; opacity: 0; }
      @supports (anchor-scope: --ttc-avatar) and (anchor-name: --ttc-avatar) {
        .ttc-side-nav-card { anchor-scope: --ttc-avatar; }
        .ttc-side-nav-avatar { anchor-name: --ttc-avatar; }
        .ttc-pin-streamer-btn { position-anchor: --ttc-avatar; inset-inline-start: calc(anchor(start, 10px) - 6px); inset-block-start: calc(anchor(end, calc(50% + 15px)) - 14px); }
      }
      .ttc-side-nav-card:hover .ttc-pin-streamer-btn, .ttc-side-nav-card:focus-within .ttc-pin-streamer-btn, .ttc-pin-streamer-btn:focus-visible, .ttc-pin-streamer-btn[aria-pressed="true"] { opacity: 1; }
      .ttc-pin-streamer-btn:hover { color: #f59e0b; border-color: rgba(245, 158, 11, 0.6); }
      .ttc-pin-streamer-btn[aria-pressed="true"] { color: #f59e0b; border-color: rgba(245, 158, 11, 0.55); }
      .ttc-pin-streamer-btn:focus-visible { outline: 2px solid #9147ff; outline-offset: 1px; }
      @media (prefers-contrast: more) {
        .ttc-deleted-tag, .ttc-fav-emotes, .ttc-pin-streamer-btn, .ttc-view-switch, .ttc-panel .ttc-latest, .ttc-replies-toggle { border: 1px solid currentColor; }
        .ttc-fav-emote-btn:focus-visible, .ttc-fav-emote-btn[data-drag-over="true"], .ttc-pin-streamer-btn:focus-visible { outline: 2px solid currentColor; }
        .ttc-panel .ttc-view-switch button[aria-pressed="true"] { outline: 1px solid currentColor; }
        .ttc-roles .ttc-role-input:checked + label { outline: 1px solid currentColor; }
        .ttc-roles .ttc-role-input:focus-visible + label { outline: 2px solid currentColor; }
        .ttc-panel .ttc-target-modes button[aria-pressed="true"] { border-bottom-width: 3px; }
        .ttc-panel .ttc-target-list .ttc-target-remove { opacity: 1; }
      }
      @media (forced-colors: active) {
        .ttc-deleted-tag, .ttc-pin-streamer-btn, .ttc-panel .ttc-latest, .ttc-replies-toggle { border: 1px solid ButtonText; color: ButtonText; background: ButtonFace; }
        .ttc-view-switch { border-color: ButtonText; }
        .ttc-panel .ttc-view-switch button[aria-pressed="true"] { background: Highlight; color: HighlightText; forced-color-adjust: none; }
        .ttc-pin-streamer-btn[aria-pressed="true"] { color: Highlight; border-color: Highlight; }
        .ttc-fav-emotes { border-bottom-color: ButtonText; }
        .ttc-fav-emote-btn:focus-visible, .ttc-fav-emote-btn[data-drag-over="true"], .ttc-pin-streamer-btn:focus-visible { outline: 2px solid Highlight; }
        .ttc-role-dot { border: 1px solid ButtonText; forced-color-adjust: none; }
        .ttc-roles .ttc-role-input:checked + label { outline: 1px solid Highlight; }
        .ttc-panel .ttc-target-modes button[aria-pressed="true"] { border-bottom-color: Highlight; color: Highlight; }
        .ttc-panel .ttc-target-list .ttc-target-remove { opacity: 1; color: ButtonText; }
      }
      .right-column--below .chat-room__content > :has(~ [class*="chat-list--"]),
      .right-column--below .chat-room__notifications,
      .right-column--below .chat-room__overlay,
      .right-column--below :is(.chat-input__buttons-container, [data-test-selector="chat-input-buttons-container"]) { display: none !important; }
      .right-column--below .chat-scrollable-area__message-container { padding-top: 0 !important; }
    `
    ;(document.head || document.documentElement).appendChild(style)
    style.disabled = !isChatEnabled()
    window.addEventListener('storage', event => {
      if (event.key === STORAGE_KEY || event.key === null) syncSettings()
      if (event.key === FAVORITE_EMOTES_KEY || event.key === null) {
        favoriteEmotesCache = null
        favoriteEmotesRevision++
        syncEmotePickers(true)
      }
      if (event.key === PINNED_STREAMERS_KEY || event.key === null) {
        pinnedStreamersCache = null
        pinnedStreamersRevision++
        syncPinnedStreamers({ forceReactRefresh: true })
      }
    })
    document.addEventListener('click', handleEmoteFavoriteClick, true)
    const handleViewportScroll = event => {
      if (!mounted || (!mounted.inTopLayer && !mounted.tooltipOpen)) return
      const target = event?.target
      if (target && target.nodeType === 1 && (
        mounted.panel?.contains?.(target) ||
        mounted.scroller?.contains?.(target) ||
        mounted.stream?.contains?.(target)
      )) return
      schedulePanelPosition()
    }
    const handleViewportResize = () => {
      schedulePanelPosition()
    }
    window.addEventListener('resize', handleViewportResize)
    window.addEventListener('scroll', handleViewportScroll, { capture: true, passive: true })
    document.addEventListener('fullscreenchange', handleViewportResize)
    const isTtcSidebarMutationNode = node => node?.nodeType === 1 &&
      Boolean(node.matches?.('.ttc-pin-streamer-btn') || node.closest?.('.ttc-pin-streamer-btn'))
    const BODY_OBSERVER_IGNORED_SELECTOR = '[data-a-target="chat-scroller"], .video-chat__message-list-wrapper, .ttc-panel, .ttc-toggle, .ttc-tooltip, .ttc-watch-banner, .ttc-fav-emotes, .ttc-pin-streamer-btn'
    const observer = new MutationObserver(mutations => {
      if (!isChatEnabled()) return
      let needEmote = false
      let needPin = false
      let needRefresh = false
      const refreshNeededByState = !(mounted?.button.isConnected && mounted.panel.isConnected &&
        mounted.scroller.isConnected && getChannel() === mounted.history.channel)
      for (const mutation of mutations) {
        const el = mutation.target.nodeType === 1 ? mutation.target : mutation.target.parentElement
        if (el?.closest?.(BODY_OBSERVER_IGNORED_SELECTOR)) continue
        const touchedNodes = [...(mutation.addedNodes || []), ...(mutation.removedNodes || [])]
        if (touchedNodes.length && touchedNodes.every(isTtcSidebarMutationNode)) continue
        if (refreshNeededByState && !needRefresh) needRefresh = true
        if (!needEmote && (el?.closest?.(EMOTE_PICKER_SELECTOR) ||
          [...(mutation.addedNodes || [])].some(node => node.nodeType === 1 &&
            (node.matches?.(EMOTE_PICKER_SELECTOR) ||
              node.matches?.('.emote-grid-section, [data-a-target="emote-picker-emote-grid"], [data-test-selector="emote-picker-section"], [data-a-target="emote-picker-emote"]') ||
              (node.children?.length > 0 && ($(EMOTE_PICKER_SELECTOR, node) || $('[data-a-target="emote-picker-emote"]', node))))))) {
          needEmote = true
        }
        if (!needPin && !el?.closest?.('.video-player, .channel-root__info, .stream-chat, .video-chat')) {
          const addedPinTarget = [...(mutation.addedNodes || [])].some(node => node.nodeType === 1 && !isTtcSidebarMutationNode(node) &&
            (node.matches?.('.side-nav, [data-a-target="side-nav-bar"], .side-nav-card, [data-test-selector="followed-section"], [data-test-selector="followed-channel"]') ||
              (node.children?.length > 0 && $('.side-nav-card, [data-test-selector="followed-channel"]', node))))
          if (addedPinTarget) {
            needPin = true
          } else if (el?.closest?.('.side-nav, [data-a-target="side-nav-bar"], [data-test-selector="followed-section"], [data-a-target="side-nav-followed-channels"]')) {
            const cardEl = hookedPersonalSection ? el.closest?.('.side-nav-card') : null
            const secEl = hookedPersonalSection ? el.closest?.('.side-nav-section') : null
            const isExistingPinnedCardUpdate = Boolean(cardEl && $('.ttc-pin-streamer-btn', cardEl))
            const isNonFollowedSection = Boolean(
              secEl &&
              !secEl.matches?.('[data-test-selector="followed-section"], [data-a-target="side-nav-followed-channels"]') &&
              !$(('[data-test-selector="followed-channel"]'), secEl) &&
              !/followed|追隨|关注|フォロー|팔로우/i.test(String(secEl.getAttribute?.('aria-label') || $('h2, h3, h4, p', secEl)?.textContent || '').trim())
            )
            if (!isExistingPinnedCardUpdate && !isNonFollowedSection) needPin = true
          }
        }
        if (needEmote && needPin && (!refreshNeededByState || needRefresh)) break
      }
      if (needEmote) scheduleEmotePickerSync()
      if (needPin) schedulePinnedStreamersSync()
      if (needRefresh) scheduleRefresh()
    })
    observer.observe(document.body, { childList: true, subtree: true })
    syncEmotePickers(true)
    syncPinnedStreamers()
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
        if (mounted) {
          stopCommunityWatchTimer(mounted)
        }
        for (const history of histories.values()) {
          if (history.saveQueue?.size || history.deleteQueue?.size) flushHistory(history).catch(() => {})
        }
      } else {
        if (!isChatEnabled()) return
        cachedSelfCookieAt = 0
        pruneHistories()
        if (mounted) {
          syncCommunityWatch(mounted)
        }
      }
    })
    window.addEventListener('pagehide', () => { for (const history of histories.values()) flushHistory(history).catch(() => {}) })
    setInterval(() => {
      if (!isChatEnabled() || document.hidden) return
      pruneHistories()
    }, 60000)
    // Twitch's SPA can reuse the same chat nodes on pushState without adding DOM.
    let lastPath = location.pathname
    setInterval(() => {
      if (!isChatEnabled() || document.hidden || lastPath === location.pathname) return
      lastPath = location.pathname
      scheduleRefresh()
    }, 1000)
    refresh()
  }

  ext?.onConfigChange?.(() => {
    const enabled = isChatEnabled()
    if (chatStyleEl) chatStyleEl.disabled = !enabled
    if (!enabled) {
      cleanupExtraDomForDisable()
      return
    }
    refresh()
    syncEmotePickers(true)
    syncPinnedStreamers({ forceReactRefresh: true })
  })

  ext?.onStorageSync?.(({ changedKeys }) => {
    if (!Array.isArray(changedKeys)) return
    if (changedKeys.includes('chatSettings')) {
      syncSettings()
    }
    if (changedKeys.includes('favoriteEmotes')) {
      favoriteEmotesCache = null
      favoriteEmotesRevision++
      if (isChatEnabled()) syncEmotePickers(true)
    }
    if (changedKeys.includes('pinnedStreamers')) {
      pinnedStreamersCache = null
      pinnedStreamersRevision++
      if (isChatEnabled()) syncPinnedStreamers({ forceReactRefresh: true })
    }
  })

  if (document.readyState === 'loading' || !document.body) {
    document.addEventListener?.('DOMContentLoaded', initDom, { once: true })
    window.addEventListener?.('load', initDom, { once: true })
  } else {
    initDom()
  }
})()
