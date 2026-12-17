const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const path = require('node:path')

function boot({ saved, savedProfiles, storage: customStorage, blocked = false, trustedTypes = false,
  parentWindow, fetchProfile, nativeMenu, database, now, withResizeObserver = false, scheduler, performance } = {}) {
  const profileCalls = []
  const menuCalls = []
  class Element {
    constructor(tag = 'div') {
      this.tagName = tag
      this.nodeType = 1
      this.children = []
      this.parentElement = null
      this.attrs = new Map()
      this.dataset = {}
      this.style = {}
      this.textContent = ''
      this._innerHTML = ''
      this.hidden = false
      this.value = ''
    }
    get attributes() {
      const attributes = new Map(this.attrs)
      if (this.className) attributes.set('class', this.className)
      return [...attributes].map(([name, value]) => ({ name, value }))
    }
    get textContent() { return (this._textContent || '') + this.children.map(child => child.textContent).join('') }
    set textContent(value) { this._textContent = String(value); this.replaceChildren() }
    get firstChild() { return this.children[0] }
    get childNodes() { return [...(this._textContent ? [{ nodeType: 3, textContent: this._textContent }] : []), ...this.children] }
    get innerHTML() { return this._innerHTML }
    set innerHTML(value) {
      if (trustedTypes) throw new TypeError('This document requires TrustedHTML assignment')
      this._innerHTML = value
    }
    get isConnected() { return this === document || !!this.parentElement?.isConnected }
    getClientRects() { return this.isConnected && !this.hidden ? [{}] : [] }
    getBoundingClientRect() { return { top: 120, bottom: 144, left: 20, right: 80, width: 60, height: 24 } }
    focus() { document.activeElement = this }
    dispatchEvent(event) {
      event.target ||= this
      if (event.detail?.actionName === 'yt-service-request') {
        menuCalls.push(event.detail.args[1])
        event.detail.returnValue.push({ ajaxPromise: nativeMenu
          ? nativeMenu(event.detail.args[1]) : Promise.resolve({ data: { liveChatItemContextMenuSupportedRenderers: { menuRenderer: {} } } }) })
      }
      return true
    }
    get classList() {
      const apply = (name, enabled) => {
        const classes = new Set((this.className || '').split(' ').filter(Boolean))
        if (enabled) classes.add(name)
        else classes.delete(name)
        this.className = [...classes].join(' ')
      }
      return {
        contains: name => (this.className || '').split(' ').filter(Boolean).includes(name),
        add: (...names) => names.forEach(name => apply(name, true)),
        remove: (...names) => names.forEach(name => apply(name, false)),
        toggle: apply,
      }
    }
    addEventListener(name, handler) {
      this.listeners ||= new Map()
      const previous = this.listeners.get(name)
      this.listeners.set(name, previous ? event => { previous(event); handler(event) } : handler)
    }
    setAttribute(name, value) {
      this.attrs.set(name, value)
      if (name === 'class') this.className = value
    }
    getAttribute(name) { return this.attrs.get(name) || null }
    removeAttribute(name) { this.attrs.delete(name) }
    hasAttribute(name) { return this.attrs.has(name) }
    matches(selector) {
      return selector.split(',').some(part => {
        part = part.trim()
        if (part === '*') return true
        if (part.startsWith('#')) return this.id === part.slice(1) || this.getAttribute('id') === part.slice(1)
        if (part.startsWith('.')) return (this.className || '').split(' ').includes(part.slice(1))
        const attr = part.match(/^\[([^=]+)="([^"]+)"\]$/)
        if (attr) return this.getAttribute(attr[1]) === attr[2]
        if (part === 'img.chat-badge' || part === '[data-a-target="chat-badge"] img') {
          return this.tagName === 'img' && (this.className === 'chat-badge' ||
            this.parentElement?.getAttribute('data-a-target') === 'chat-badge')
        }
        return part === this.tagName
      })
    }
    querySelectorAll(selector) {
      return this.children.flatMap(child => [
        ...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector),
      ])
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null }
    closest(selector) {
      return this.matches(selector) ? this : this.parentElement?.closest(selector) || null
    }
    contains(other) { return other === this || this.children.some(child => child.contains(other)) }
    appendChild(child) {
      child.remove()
      this.children.push(child)
      child.parentElement = this
      return child
    }
    insertAdjacentElement(position, child) {
      assert.ok(['beforebegin', 'afterend'].includes(position))
      child.remove()
      const parent = this.parentElement
      parent.children.splice(parent.children.indexOf(this) + (position === 'afterend' ? 1 : 0), 0, child)
      child.parentElement = parent
    }
    remove() {
      if (this.parentElement) {
        this.parentElement.children = this.parentElement.children.filter(child => child !== this)
        this.parentElement = null
      }
    }
    replaceWith(other) {
      if (!this.parentElement) return
      const parent = this.parentElement
      parent.children[parent.children.indexOf(this)] = other
      other.parentElement = parent
      this.parentElement = null
    }
    replaceChildren() { for (const child of [...this.children]) child.remove() }
    cloneNode(deep) {
      const copy = new Element(this.tagName)
      copy.attrs = new Map(this.attrs)
      copy.className = this.className
      copy.style = { ...this.style }
      copy._innerHTML = this.innerHTML
      copy.textContent = this._textContent || ''
      if (deep) for (const child of this.children) copy.appendChild(child.cloneNode(true))
      return copy
    }
  }
  const document = new Element('document')
  document.head = new Element('head')
  document.body = new Element('body')
  document.appendChild(document.head)
  document.appendChild(document.body)
  document.referrer = ''
  document.createElementNS = (_, tag) => new Element(tag)
  document.createElement = tag => new Element(tag)
  document.createTextNode = text => Object.assign(new Element('#text'), { textContent: text })
  const storage = customStorage || new Map([
    ...(saved ? [['youtube-live-chat-tweaks-settings-v1', saved]] : []),
    ...(savedProfiles ? [['youtube-live-chat-tweaks-target-profiles-v1', savedProfiles]] : []),
  ])
  const listeners = new Map()
  const timers = new Map()
  const frames = new Map()
  let nextTimer = 0
  const context = {
    document, location: { pathname: '/live_chat', href: 'https://www.youtube.com/live_chat?v=sample_video', origin: 'https://www.youtube.com' }, console, URL,
    indexedDB: database,
    ...(scheduler ? { scheduler } : {}),
    ...(performance !== undefined ? { performance } : { performance: { now: () => 0 } }),
    Date: now ? class extends Date { static now() { return now() } } : Date,
    window: { parent: parentWindow, addEventListener(name, fn) {
      const previous = listeners.get(name)
      listeners.set(name, previous ? event => { previous(event); fn(event) } : fn)
    } },
    CustomEvent: class { constructor(type, options) { this.type = type; Object.assign(this, options) } },
    fetch(url, options) {
      profileCalls.push({ url, options })
      return fetchProfile ? fetchProfile(url, options) : Promise.resolve({ ok: false })
    },
    setTimeout(fn, delay) { const id = ++nextTimer; timers.set(id, { fn, delay }); return id },
    clearTimeout(id) { timers.delete(id) }, setInterval() {},
    requestAnimationFrame(fn) { const id = ++nextTimer; frames.set(id, fn); return id },
    cancelAnimationFrame(id) { frames.delete(id) },
    Node: { ELEMENT_NODE: 1 }, HTMLElement: Element, AbortController,
    getComputedStyle: element => ({ color: element.style.color || 'white',
      backgroundColor: element.style.backgroundColor || 'rgba(0, 0, 0, 0)', display: 'block', visibility: 'visible' }),
    MutationObserver: class { constructor(cb) { this.cb = cb } observe() {} disconnect() {} },
    localStorage: {
      getItem(key) { if (blocked) throw Error('Blocked'); return storage.get(key) || null },
      setItem(key, value) { if (blocked) throw Error('Blocked'); storage.set(key, value) },
    },
  }
  const source = fs.readFileSync(path.join(__dirname, '..', 'YouTubeLiveChatTweaks.user.js'), 'utf8')
  if (withResizeObserver) context.ResizeObserver = class {
    constructor(callback) { this.callback = callback; this.targets = new Set() }
    observe(target) { this.targets.add(target) }
    unobserve(target) { this.targets.delete(target) }
    disconnect() { this.targets.clear() }
    notify() { this.callback([...this.targets].map(target => ({ target }))) }
  }
  vm.createContext(context)
  vm.runInContext(source.replace('    // End YouTube chat filtering.', `
    globalThis.api = { TARGET_PROFILES_KEY, normalizeAccount, getChannel, getHistory, loadSettings, saveSettings,
      readMessage, matchesFilter, captureLine, captureTree, captureMutations, renderMessages, changeTargetUsers,
      SC_COLOR_TIERS, SUPPORT_FILTER_KEY, loadSupportFilter, saveSupportFilter,
      classifySupportColors, getRecordColorTier, matchesSupportFilter, updateSupportFilterUI,
      TARGET_HIGHLIGHT_CLASS, TARGET_HOST_CLASS, TARGET_STUCK_CLASS, TARGET_UNSTICKY_CLASS, applyNativeTargetHighlight, syncNativeTargetHighlights, clearNativeTargetHighlights,
      syncNativeStickyTarget, scheduleNativeStickySync,
      scheduleMessageRender, releaseMessageViews, handleMessageVisibility,
      archiveTree, restoreTree, archiveRecord, restoreRecord, restoreHistory, flushHistory, pruneHistories, pruneArchive,
      applySupportAuthor, resolveSupportAuthor, locateSupportRecord,
      resolveHandle, resolveTargetIdentity, resolveMissingTargets, getTargetMetadata, renderTargets, createPanel,
      refresh, unmount, refreshHeader, setEnabled, showTargetStatus, guardMessageMenu, guardMenuDismissal,
      getProfile, showAuthorCard, authorSnapshot, dismissCard, getAuthorCard, setPanelLayer, positionFilterPanel, fitCardText,
      setMounted: state => { mounted = state },
      get mounted() { return mounted } };
    // End YouTube chat filtering.`), context)
  const message = (user, text, role = '', id = '') => {
    const line = new Element('yt-live-chat-text-message-renderer')
    line.id = id
    line.setAttribute('author-type', role)
    const chip = line.appendChild(new Element('yt-live-chat-author-chip'))
    const author = chip.appendChild(new Element('span'))
    author.id = 'author-name'
    author.textContent = user
    const body = line.appendChild(new Element('span'))
    body.id = 'message'
    body._innerHTML = text
    body.textContent = text
    return { line, body, author, chip }
  }
  return { api: context.api, message, Element, storage, timers, frames, listeners, profileCalls, menuCalls,
    flushFrames() { const pending = [...frames.values()]; frames.clear(); for (const fn of pending) fn() },
    location: context.location, document, window: context.window }
}

function superChatMessage(env, user, text, amount, id = 'sc-1') {
  const result = env.message(user, text || '', '', id)
  result.line.tagName = 'yt-live-chat-paid-message-renderer'
  const purchase = result.line.appendChild(new env.Element('span'))
  purchase.id = 'purchase-amount'
  purchase.textContent = amount
  if (text === null) result.body.remove()
  return { ...result, purchase }
}

function membershipMessage(env, { tag = 'yt-live-chat-membership-item-renderer', primary = '',
  subtext = '', text = null, id = 'member-1' } = {}) {
  const result = env.message('@member', text || '', 'member', id)
  result.line.tagName = tag
  const headers = []
  for (const [name, value] of [['header-primary-text', primary], ['header-subtext', subtext]]) {
    if (!value) continue
    const header = result.line.appendChild(new env.Element('span'))
    header.id = name
    header.textContent = header._innerHTML = value
    headers.push(header)
  }
  result.body.remove()
  if (text !== null) result.line.appendChild(result.body)
  return { ...result, headers }
}

function superStickerMessage(env, { id = 'sticker-1', imageInDOM = true } = {}) {
  const result = superChatMessage(env, '@donor', null, '￥1,000', id)
  result.line.tagName = 'yt-live-chat-paid-sticker-renderer'
  result.line.data = { authorName: { simpleText: '@donor' },
    purchaseAmountText: { simpleText: '￥1,000' },
    backgroundColor: 0xff00bfa5, moneyChipBackgroundColor: 0xff00897b,
    moneyChipTextColor: 0xffffffff, authorNameTextColor: 0xffffffff,
    sticker: { thumbnails: [{ url: 'https://example.com/sticker.gif', width: 144, height: 144 }],
      accessibility: { accessibilityData: { label: '拍手加油' } } } }
  let image
  if (imageInDOM) {
    const sticker = result.line.appendChild(new env.Element('yt-img-shadow'))
    sticker.id = 'sticker'
    image = sticker.appendChild(new env.Element('img'))
    image.setAttribute('src', 'https://example.com/sticker.gif')
    image.setAttribute('alt', '拍手加油')
  }
  return { ...result, image }
}

function liveGiftMessage(env, { user = '@매리도 ', text = 'よしよし を送信しました',
  imageUrl = '//www.gstatic.com/youtube/img/pdg/gift/assets/yoshiyoshi.png=w480-h480',
  a11yLabel = '@매리도 さんから よしよし のギフトが送られました',
  avatarUrl = 'https://yt4.ggpht.com/avatar=s64-c-k-c0x00ffffff-no-rj',
  id = 'gift-msg-1', imageInDOM = true, v1 = false } = {}) {
  const line = new env.Element('yt-gift-message-view-model')
  line.data = {
    id,
    authorName: { content: user },
    text: { content: text },
    authorAvatar: avatarUrl ? { avatarViewModel: { image: { sources: [{ url: avatarUrl, width: 64, height: 64 }] } } } : undefined,
    giftImage: imageUrl ? { sources: [{ url: imageUrl, width: 480, height: 480 }] } : undefined,
    giftImageA11yLabel: a11yLabel,
  }
  const container = line.appendChild(new env.Element('div'))
  container.id = v1 ? 'gift-message-content' : 'gift-message-v2'
  const photo = container.appendChild(new env.Element('yt-img-shadow'))
  photo.id = 'author-photo'
  if (avatarUrl) {
    const avatar = photo.appendChild(new env.Element('img'))
    avatar.setAttribute('src', avatarUrl)
  }
  const content = v1 ? container : container.appendChild(new env.Element('div'))
  if (!v1) content.id = 'content'
  const author = content.appendChild(new env.Element(v1 ? 'span' : 'yt-attributed-string'))
  author.id = v1 ? 'author-name' : 'author-name-v2'
  author.textContent = user
  const body = content.appendChild(new env.Element(v1 ? 'span' : 'yt-attributed-string'))
  body.id = v1 ? 'message' : 'message-v2'
  body.textContent = text
  let giftImg = null
  if (imageInDOM && imageUrl) {
    const giftHost = content.appendChild(new env.Element('yt-image'))
    giftHost.id = 'gift-image'
    giftImg = giftHost.appendChild(new env.Element('img'))
    giftImg.setAttribute('src', imageUrl)
    giftImg.setAttribute('alt', '')
  }
  return { line, author, body, giftImg, container }
}

const fakeIndexedDB = require('./helpers/indexeddb.cjs')

test('YouTube SC author names: share channel lookups, keep handles and persist resolved names without changing filters or expiry', async () => {
  const database = fakeIndexedDB()
  const id = 'UCAbCdEfGhIjKlMnOpQrStUv'
  let finishProfile
  const env = boot({ database, fetchProfile: () => new Promise(resolve => { finishProfile = resolve }) })
  const history = env.api.getHistory('channel:@host')
  await history.restorePromise
  const first = superChatMessage(env, '@sender', 'first', 'NT$150', 'author-sc-1')
  first.line.data = { authorExternalChannelId: id, authorName: { simpleText: '@sender' } }
  first.author.textContent = 'third-party display name'
  const second = superChatMessage(env, '@sender', 'second', 'NT$300', 'author-sc-2')
  second.line.data = first.line.data
  env.api.captureLine(first.line, history)
  env.api.captureLine(second.line, history)
  assert.equal(env.profileCalls.length, 0, 'collection itself must not query names')
  const record = history.ids.get('author-sc-1')
  const createdAt = record.createdAt
  const requests = [env.api.resolveSupportAuthor(history, record), env.api.resolveSupportAuthor(history, history.ids.get('author-sc-2'))]
  assert.equal(env.profileCalls.length, 1)
  first.body.textContent = first.body._innerHTML = 'new comment while name is loading'
  env.api.captureLine(first.line, history)
  finishProfile({ ok: true, json: async () => ({ metadata: { channelMetadataRenderer: {
    externalId: id, title: '真正的頻道名稱', vanityChannelUrl: 'https://www.youtube.com/@OriginalHandle',
  } } }) })
  await Promise.all(requests)
  for (const row of history.messages) assert.equal(row.view.querySelector('strong').textContent, '真正的頻道名稱 @OriginalHandle')
  assert.equal(record.view.children.at(-1).textContent, 'new comment while name is loading')
  assert.equal(record.user, '@sender', 'display names must not change account filtering identity')
  assert.equal(record.channelId, id)
  assert.equal(record.createdAt, createdAt)
  await env.api.flushHistory(history)
  const fresh = boot({ database })
  const restored = fresh.api.getHistory('channel:@host')
  // Native messages can arrive before the saved archive finishes loading.
  const live = superChatMessage(fresh, '@sender', 'new comment while name is loading', 'NT$150', 'author-sc-1')
  live.line.data = { authorExternalChannelId: id }
  fresh.api.captureLine(live.line, restored)
  await restored.restorePromise
  assert.equal(restored.messages.length, 2)
  assert.equal(restored.ids.get('author-sc-1').view.querySelector('strong').textContent, '真正的頻道名稱 @OriginalHandle')
  assert.equal(restored.ids.get('author-sc-2').view.querySelector('strong').textContent, '真正的頻道名稱 @OriginalHandle')
  assert.equal(restored.ids.get('author-sc-1').createdAt, createdAt)
})

test('YouTube SC author names: upgrade older archived rows that contain only the native handle', async () => {
  const database = fakeIndexedDB()
  const id = 'UCAbCdEfGhIjKlMnOpQrStUv'
  const old = boot({ database })
  const history = old.api.getHistory('channel:@host')
  await history.restorePromise
  const sc = superChatMessage(old, '@sender', 'older SC', 'NT$150')
  sc.line.data = { authorExternalChannelId: id }
  old.api.captureLine(sc.line, history)
  await old.api.flushHistory(history)
  for (const saved of database.records.values()) {
    for (const field of ['authorName', 'authorHandle', 'profileName', 'profileHandle']) delete saved[field]
  }
  const fresh = boot({ database, fetchProfile: async () => ({ ok: true, json: async () => ({ metadata: {
    channelMetadataRenderer: { externalId: id, title: '真實名稱', vanityChannelUrl: 'https://www.youtube.com/@sender' },
  } }) }) })
  const restored = fresh.api.getHistory('channel:@host')
  await restored.restorePromise
  assert.equal(restored.messages[0].view.querySelector('strong').textContent, '@sender')
  await fresh.api.resolveSupportAuthor(restored, restored.messages[0])
  assert.equal(restored.messages[0].view.querySelector('strong').textContent, '真實名稱 @sender')
})

test('YouTube SC author names: fall back to native handles on failures and never rename ordinary filtered messages', async () => {
  const id = 'UCAbCdEfGhIjKlMnOpQrStUv'
  const failed = boot()
  const history = failed.api.getHistory('channel:@host')
  const sc = superChatMessage(failed, '@Sender', 'hello', 'NT$150')
  sc.line.data = { authorExternalChannelId: id }
  failed.api.captureLine(sc.line, history)
  const record = history.messages[0]
  await failed.api.resolveSupportAuthor(history, record)
  await failed.api.resolveSupportAuthor(history, record)
  assert.equal(failed.profileCalls.length, 1)
  assert.equal(record.view.querySelector('strong').textContent, '@Sender')
  const mod = failed.message('@mod', 'ordinary chat', 'moderator', 'ordinary-name')
  mod.line.data = { authorExternalChannelId: id }
  failed.api.captureLine(mod.line, history)
  await failed.api.resolveSupportAuthor(history, history.ids.get('ordinary-name'))
  assert.equal(failed.profileCalls.length, 1)
  assert.equal(history.ids.get('ordinary-name').view.querySelector('strong').textContent, '@mod')
  const env = boot({ fetchProfile: async () => ({ ok: true, json: async () => ({ metadata: {
    channelMetadataRenderer: { externalId: id, title: '真正的頻道名稱' },
  } }) }) })
  const h = env.api.getHistory('channel:@host')
  const missingHandle = superChatMessage(env, '@Sender', 'hello', 'NT$150')
  missingHandle.line.data = { authorExternalChannelId: id }
  env.api.captureLine(missingHandle.line, h)
  await env.api.resolveSupportAuthor(h, h.messages[0])
  assert.equal(h.messages[0].view.querySelector('strong').textContent, '真正的頻道名稱 @Sender')
})

test('YouTube SC search: match names, Unicode handles, amounts and membership text without including ordinary messages', () => {
  const env = boot({ trustedTypes: true })
  const history = env.api.getHistory('video:search')
  history.supportOnly = true
  const sc = superChatMessage(env, '@FORPAL', '生日快樂 Café', 'NT$150', 'search-sc')
  env.api.captureLine(sc.line, history)
  const record = history.ids.get('search-sc')
  record.profileName = 'フォーパル'
  record.profileHandle = '@ふぉーぱる.forpal'
  env.api.applySupportAuthor(record)
  env.api.captureLine(membershipMessage(env, { primary: 'Member for 12 months', text: '生日快樂', id: 'search-member' }).line, history)
  env.api.captureLine(env.message('@FORPAL', '生日快樂 Café', 'moderator', 'ordinary').line, history)
  const state = { history, list: new env.Element(), empty: {}, count: {}, latest: {}, older: {} }
  const search = query => { history.supportSearch = query; env.api.renderMessages(state) }
  for (const query of ['フォーパル', '@ふぉーぱる', '＠ＦＯＲＰＡＬ cafe\u0301', '生日 150']) {
    search(query)
    assert.equal(state.count.textContent, '1 則符合', query)
    assert.equal(state.list.children[0], record.view)
  }
  search('12 months')
  assert.equal(state.list.children[0], history.ids.get('search-member').view)
  search('<img onerror=alert(1)>')
  assert.equal(state.count.textContent, '0 則符合')
  assert.equal(state.empty.hidden, false)
  search('  ')
  assert.equal(state.count.textContent, '2 則')
  history.supportOnly = false
  search('no match')
  assert.equal(state.count.textContent, '1 則', 'SC search must not filter the ordinary user list')
})

test('YouTube SC search: search all archived rows directly and clear without changing retained history', async () => {
  const database = fakeIndexedDB()
  const first = boot({ database })
  const history = first.api.getHistory('video:sample_video')
  await history.restorePromise
  for (let i = 0; i < 3; i++) first.api.captureLine(superChatMessage(first, '@donor',
    i < 2 ? 'older needle' : 'other comment', 'NT$150', `search-old-${i}`).line, history)
  first.api.captureLine(first.message('@mod', 'needle', 'moderator', 'search-mod').line, history)
  await first.api.flushHistory(history)
  const expiry = [...database.records.values()].map(row => row.expiresAt)
  const fresh = boot({ database, trustedTypes: true })
  const { document, Element, api } = fresh
  const header = document.body.appendChild(new Element('yt-live-chat-header-renderer'))
  header.appendChild(new Element('button')).id = 'live-chat-header-context-menu'
  const scroller = document.body.appendChild(new Element('div')).appendChild(new Element('div'))
  scroller.id = 'item-scroller'
  scroller.appendChild(new Element('div')).id = 'items'
  api.refresh()
  const state = api.mounted
  await state.history.restorePromise
  assert.equal(state.panel.querySelector('.ytcf-older'), null)
  assert.equal(state.panel.querySelector('[name="target-scope"]'), null)
  assert.equal(state.history.messages.length, 4)
  assert.equal(state.history.older, undefined)
  api.setEnabled(state, true, true)
  assert.equal(state.supportSearch.parentElement.hidden, false)
  assert.equal(state.list.children.length, 3)
  assert.equal(state.history.messages[3]._hasView, false, 'non-support messages stay un-hydrated in SC view')
  state.supportSearch.value = 'needle'
  state.supportSearch.listeners.get('input')()
  assert.equal(state.count.textContent, '2 則符合')
  assert.equal(state.list.children.length, 2)
  state.supportSearch.value = ''
  state.supportSearch.listeners.get('input')()
  assert.equal(state.count.textContent, '3 則')
  assert.equal(state.list.children.length, 3)
  api.setEnabled(state, true)
  assert.equal(state.supportSearch.parentElement.hidden, true)
  assert.equal(state.count.textContent, '1 則')
  await api.flushHistory(state.history)
  assert.deepEqual([...database.records.values()].map(row => row.expiresAt), expiry)
})

test('YouTube SC search: incoming messages, edits and expiry update results while paused readers keep their position', () => {
  let now = Date.now()
  const env = boot({ now: () => now })
  const history = env.api.getHistory('video:search-live')
  history.supportOnly = true
  history.supportSearch = 'needle'
  history.follow = false
  const state = { history, list: new env.Element(), empty: {}, count: {}, latest: {} }
  state.list.scrollTop = 23
  env.api.renderMessages(state)
  const sc = superChatMessage(env, '@donor', 'a needle', 'NT$150', 'live-search')
  env.api.captureLine(sc.line, history)
  env.api.renderMessages(state)
  assert.equal(state.count.textContent, '1 則符合')
  assert.equal(state.list.scrollTop, 23)
  sc.body.textContent = sc.body._innerHTML = 'edited away'
  env.api.captureLine(sc.line, history)
  env.api.renderMessages(state)
  assert.equal(state.count.textContent, '0 則符合')
  sc.body.textContent = sc.body._innerHTML = 'needle again'
  env.api.captureLine(sc.line, history)
  env.api.renderMessages(state)
  assert.equal(state.count.textContent, '1 則符合')
  now += 7 * 24 * 60 * 60 * 1000 + 1
  env.api.pruneHistories()
  env.api.renderMessages(state)
  assert.equal(state.count.textContent, '0 則符合')
  assert.equal(state.list.children.length, 0)
})

test('YouTube SC locate: leave search, center the selected row, pause following and keep controls out of saved content', () => {
  const env = boot({ trustedTypes: true })
  const history = env.api.getHistory('video:locate')
  history.enabled = history.supportOnly = true
  history.supportSearch = 'needle'
  env.api.captureLine(superChatMessage(env, '@donor', 'needle', 'NT$150', 'locate-target').line, history)
  env.api.captureLine(superChatMessage(env, '@another', 'surrounding context', 'NT$300', 'locate-next').line, history)
  const target = history.ids.get('locate-target')
  const state = { history, list: new env.Element(), empty: {}, count: {}, latest: {}, supportSearch: { value: 'needle' } }
  state.list.clientHeight = 400
  state.list.getBoundingClientRect = () => ({ top: 100 })
  target.view.getBoundingClientRect = () => ({ top: 700, height: 40 })
  env.api.renderMessages(state)
  const button = target.view.querySelector('.ytcf-locate')
  assert.ok(button)
  const saved = env.api.archiveRecord(history, target)
  assert.equal(JSON.stringify(saved).includes('ytcf-locate'), false)
  history.supportSearch = '定位'
  env.api.renderMessages(state)
  assert.equal(state.count.textContent, '0 則符合', 'the action label must not become searchable message text')
  history.supportSearch = 'needle'
  env.api.renderMessages(state)
  state.list.scrollTop = 100
  target.view.querySelector('.ytcf-locate').listeners.get('click')()
  assert.equal(history.supportSearch, '')
  assert.equal(state.supportSearch.value, '')
  assert.equal(state.count.textContent, '2 則')
  assert.equal(state.list.scrollTop, 520)
  assert.equal(history.follow, false)
  assert.equal(state.locationPinned, true)
  assert.equal(env.document.activeElement, target.view)
  assert.equal(target.view.hasAttribute('data-ytcf-located'), true)
  assert.equal(state.list.querySelector('.ytcf-locate'), null)
  env.timers.get(state.locationTimer).fn()
  assert.equal(target.view.hasAttribute('data-ytcf-located'), false)
  assert.equal(state.locationPinned, true, 'highlight expiry must not resume following')
})

test('YouTube SC locate: locate a restored result and all support events without renewing expiry or losing order', async () => {
  const database = fakeIndexedDB()
  let now = Date.now()
  const first = boot({ database, now: () => now })
  const initial = first.api.getHistory('video:locate-older')
  await initial.restorePromise
  for (let i = 0; i < 5; i++) {
    first.api.captureLine(superChatMessage(first, '@donor', i === 1 ? 'needle' : `context ${i}`, 'NT$150', `locate-old-${i}`).line, initial)
    first.api.captureLine(first.message('@mod', `ordinary ${i}`, 'moderator', `locate-mod-${i}`).line, initial)
  }
  await first.api.flushHistory(initial)
  const expiry = [...database.records.values()].map(row => row.expiresAt)
  const env = boot({ database, now: () => now })
  const history = env.api.getHistory('video:locate-older')
  await history.restorePromise
  assert.equal(history.messages.length, 10)
  assert.equal(history.messages.every(row => !row._hasView), true)
  history.enabled = history.supportOnly = true
  history.supportSearch = 'needle'
  const state = { history, list: new env.Element(), empty: {}, count: {}, latest: {} }
  state.list.clientHeight = 400
  state.list.scrollTop = 0
  env.api.renderMessages(state)
  const searchResult = [...state.searchShown][0]
  assert.ok(searchResult.view.querySelector('.ytcf-locate'))
  assert.equal(history.ids.get('locate-mod-0')._hasView, false, 'non-matching archived rows remain un-hydrated')
  assert.equal(env.api.locateSupportRecord(state, searchResult.storageId), true)
  assert.equal(searchResult.view.querySelector('.ytcf-locate'), null)
  assert.equal(state.count.textContent, '5 則')
  assert.deepEqual(state.list.children.map(node => node),
    Array.from({ length: 5 }, (_, i) => history.ids.get(`locate-old-${i}`).view))
  const target = history.ids.get('locate-old-1')
  assert.equal(target.retained, true)
  assert.equal(target.view.hasAttribute('data-ytcf-located'), true)
  await env.api.flushHistory(history)
  assert.deepEqual([...database.records.values()].map(row => row.expiresAt), expiry)
  now += 7 * 24 * 60 * 60 * 1000 + 1
  assert.equal(env.api.locateSupportRecord(state, target.storageId), false)
  assert.equal(env.api.locateSupportRecord(state, 'missing-id'), false)
})

test('YouTube reading positions: preserve paused SC and filtered viewports independently through native chat and incoming records', () => {
  const env = boot()
  const { document, Element, api } = env
  const header = document.body.appendChild(new Element('yt-live-chat-header-renderer'))
  header.appendChild(new Element('button')).id = 'live-chat-header-context-menu'
  const scroller = document.body.appendChild(new Element('div')).appendChild(new Element('div'))
  scroller.id = 'item-scroller'
  scroller.appendChild(new Element('div')).id = 'items'
  api.refresh()
  const state = api.mounted
  const { history, list } = state
  list.scrollTop = 0
  list.scrollHeight = 2000
  list.clientHeight = 200
  list.getBoundingClientRect = () => ({ top: 100, bottom: 300 })
  const capture = (message) => {
    api.captureLine(message.line, history)
    const record = history.ids.get(message.line.id)
    record.view.getBoundingClientRect = () => {
      const index = list.children.filter(row => !row.hidden).indexOf(record.view)
      const top = 100 + index * 40 - list.scrollTop
      return { top, bottom: top + 40, height: 40 }
    }
  }
  for (let i = 0; i < 20; i++) {
    capture(superChatMessage(env, '@donor', 'SC content', '￥10,000', `position-sc-${i}`))
    capture(env.message('@mod', 'ordinary content', 'moderator', `position-mod-${i}`))
  }
  api.setEnabled(state, true, true)
  list.scrollTop = 340
  list.listeners.get('scroll')()
  assert.equal(history.follow, false)
  const anchor = history.ids.get('position-sc-8')
  const offset = anchor.view.getBoundingClientRect().top - 100
  api.setEnabled(state, false, true)
  list.scrollTop = 0
  list.listeners.get('scroll')()
  capture(superChatMessage(env, '@later', 'new while viewing native chat', '￥100', 'position-new'))
  api.setEnabled(state, true, true)
  assert.equal(list.scrollTop, 340)
  assert.equal(anchor.view.getBoundingClientRect().top - 100, offset)
  assert.equal(history.follow, false)
  assert.equal(state.latest.hidden, false)
  list.listeners.get('scroll')()
  assert.equal(history.follow, false, 'restoration scroll events must not resume following')
  api.setEnabled(state, true)
  assert.equal(history.follow, true, 'the first visit to the filtered view has its own following state')
  list.scrollTop = 80
  list.listeners.get('scroll')()
  api.setEnabled(state, true, true)
  assert.equal(list.scrollTop, 340)
  api.setEnabled(state, true)
  assert.equal(list.scrollTop, 80)
  state.latest.listeners.get('click')()
  api.setEnabled(state, false)
  list.scrollTop = 0
  list.scrollHeight = 2400
  api.setEnabled(state, true)
  assert.equal(history.follow, true)
  assert.equal(list.scrollTop, 2400)
  const savedPositions = JSON.stringify(history.readerPositions)
  state.host.remove()
  list.scrollTop = 0
  api.unmount()
  assert.equal(JSON.stringify(history.readerPositions), savedPositions, 'detached chat elements must not overwrite saved positions with zero')
})

test('YouTube reading positions: preserve search scroll and anchor offsets when earlier content is inserted', () => {
  const env = boot()
  const { document, Element, api } = env
  const header = document.body.appendChild(new Element('yt-live-chat-header-renderer'))
  header.appendChild(new Element('button')).id = 'live-chat-header-context-menu'
  const scroller = document.body.appendChild(new Element('div')).appendChild(new Element('div'))
  scroller.id = 'item-scroller'
  scroller.appendChild(new Element('div')).id = 'items'
  api.refresh()
  const state = api.mounted
  const { history, list } = state
  list.scrollTop = 0
  list.scrollHeight = 1000
  list.clientHeight = 200
  list.getBoundingClientRect = () => ({ top: 100, bottom: 300 })
  for (let i = 0; i < 12; i++) {
    api.captureLine(superChatMessage(env, '@donor', 'needle', '￥100', `search-position-${i}`).line, history)
    const record = history.ids.get(`search-position-${i}`)
    record.view.getBoundingClientRect = () => {
      const top = 100 + (i + (history.shifted ? 1 : 0)) * 40 - list.scrollTop
      return { top, bottom: top + 40, height: 40 }
    }
  }
  history.supportSearch = 'needle'
  api.setEnabled(state, true, true)
  list.scrollTop = 180
  list.listeners.get('scroll')()
  api.setEnabled(state, false, true)
  history.shifted = true
  list.scrollTop = 0
  api.setEnabled(state, true, true)
  assert.equal(state.supportSearch.value, 'needle')
  assert.equal(history.follow, false)
  assert.equal(list.scrollTop, 220)
  // If the anchor no longer exists, retain the saved pixel position.
  api.setEnabled(state, false, true)
  history.readerPositions.support.anchor = 'expired-or-removed'
  list.scrollTop = 0
  api.setEnabled(state, true, true)
  assert.equal(list.scrollTop, 220)
})

test('YouTube saved presentation: upgrade old SC prices and combine membership month and tier on one header row', () => {
  const env = boot({ trustedTypes: true })
  const history = env.api.getHistory('video:old-format')
  env.api.captureLine(superChatMessage(env, '@donor', 'hello', '￥10,000').line, history)
  const sc = history.messages[0]
  assert.equal(sc.view.querySelector('.ytcf-amount').textContent, '￥10,000')
  sc.view.querySelector('.ytcf-amount').textContent = 'SC ￥10,000'
  const restored = env.api.restoreRecord(env.api.archiveRecord(history, sc))
  assert.equal(restored.view.querySelector('.ytcf-amount').textContent, '￥10,000')
  env.api.captureLine(membershipMessage(env, { primary: 'メンバー歴 15 か月', subtext: 'ろありー',
    text: 'ろあちゃん誕生日おめでとう', id: 'member-format' }).line, history)
  const member = history.ids.get('member-format')
  const header = member.view.querySelector('.ytcf-event-header')
  assert.equal(header.textContent, 'メンバー歴 15 か月 ろありー')
  assert.equal(header.querySelectorAll('.ytcf-event-details').length, 2)
  assert.equal(member.view.querySelector('.ytcf-body').parentElement, member.view)
  // Older archives have separate block details directly under the row.
  for (const detail of [...header.querySelectorAll('.ytcf-event-details')]) member.view.appendChild(detail)
  header.remove()
  const upgraded = env.api.restoreRecord(env.api.archiveRecord(history, member))
  assert.equal(upgraded.view.querySelector('.ytcf-event-header').textContent, 'メンバー歴 15 か月 ろありー')
})

test('YouTube archive: persist SC and filtered messages across reloads with colors, emoji, headers and IDs', async () => {
  const database = fakeIndexedDB()
  const env = boot({ database, trustedTypes: true })
  const history = env.api.getHistory('channel:@host')
  await history.restorePromise
  const sc = superChatMessage(env, '@donor', '謝謝直播', 'NT$150', 'sc-persist')
  sc.line.data = { bodyBackgroundColor: 0xff1de9b6, headerBackgroundColor: 0xff00bfa5, bodyTextColor: 0xff000000 }
  const emoji = sc.body.appendChild(new env.Element('img'))
  emoji.setAttribute('src', 'https://example.com/emoji.png')
  emoji.setAttribute('alt', ':smile:')
  env.api.captureLine(sc.line, history)
  env.api.captureLine(env.message('@mod', 'moderator comment', 'moderator', 'mod-persist').line, history)
  env.api.captureLine(membershipMessage(env, { primary: 'Member for 12 months', text: 'milestone comment', id: 'member-persist' }).line, history)
  await env.api.flushHistory(history)
  assert.equal(database.records.size, 3)
  const fresh = boot({ database, trustedTypes: true })
  const restored = fresh.api.getHistory('channel:@host')
  await restored.restorePromise
  assert.equal(restored.messages.length, 3)
  assert.equal(restored.ids.size, 3)
  const scRecord = restored.ids.get('sc-persist')
  assert.equal(scRecord.view.style.backgroundColor, '#1de9b6ff')
  assert.equal(scRecord.view.querySelector('.ytcf-amount').textContent, 'NT$150')
  assert.equal(scRecord.view.querySelector('img').getAttribute('src'), 'https://example.com/emoji.png')
  assert.equal(restored.ids.get('mod-persist').view.children.at(-1).textContent, 'moderator comment')
  assert.equal(restored.ids.get('member-persist').view.querySelector('.ytcf-event-details').textContent, 'Member for 12 months')
  assert.equal(fresh.api.captureLine(fresh.message('@mod', 'moderator comment', 'moderator', 'mod-persist').line, restored), false)
  assert.equal(restored.messages.length, 3)
})

test('YouTube archive: messages received during startup merge with saved history without resetting seven-day expiry', async () => {
  const database = fakeIndexedDB()
  let now = Date.now()
  const firstSeen = now
  const env = boot({ database, now: () => now })
  const history = env.api.getHistory('channel:@host')
  await history.restorePromise
  env.api.captureLine(env.message('@mod', 'earlier message', 'moderator', 'first-id').line, history)
  env.api.captureLine(env.message('@mod', 'first version', 'moderator', 'same-id').line, history)
  await env.api.flushHistory(history)
  now += 6 * 24 * 60 * 60 * 1000
  const fresh = boot({ database, now: () => now })
  const restored = fresh.api.getHistory('channel:@host')
  fresh.api.captureLine(fresh.message('@mod', 'updated version', 'moderator', 'same-id').line, restored)
  fresh.api.captureLine(fresh.message('@mod', 'new message', 'moderator', 'new-id').line, restored)
  await restored.restorePromise
  await fresh.api.flushHistory(restored)
  assert.equal(restored.messages.length, 3)
  assert.equal(restored.messages.map(record => record.id).join(','), 'first-id,same-id,new-id')
  assert.equal(restored.ids.get('same-id').createdAt, firstSeen)
  assert.equal(restored.ids.get('same-id').view.children.at(-1).textContent, 'updated version')
  now = firstSeen + 7 * 24 * 60 * 60 * 1000
  fresh.api.pruneHistories()
  await fresh.api.pruneArchive()
  assert.equal(restored.messages.length, 1)
  assert.equal(restored.ids.has('same-id'), false)
  assert.equal(database.records.size, 1)
  assert.equal([...database.records.values()][0].id, 'new-id')
})

test('YouTube archive: isolate videos, merge concurrent writers and restore full seven-day history directly', async () => {
  const database = fakeIndexedDB()
  const first = boot({ database })
  const second = boot({ database })
  const a = first.api.getHistory('channel:@host')
  const b = second.api.getHistory('channel:@host')
  await Promise.all([a.restorePromise, b.restorePromise])
  for (let index = 0; index < 3; index++) first.api.captureLine(first.message('@mod', `message ${index}`, 'moderator', `id-${index}`).line, a)
  second.api.captureLine(second.message('@mod', 'other tab', 'moderator', 'id-other').line, b)
  first.api.captureLine(first.message('@mod', 'same message', 'moderator', 'shared-id').line, a)
  second.api.captureLine(second.message('@mod', 'same message', 'moderator', 'shared-id').line, b)
  await Promise.all([first.api.flushHistory(a), second.api.flushHistory(b)])
  assert.equal(a.messages.length, 4)
  assert.equal(a.older, undefined)
  assert.equal(database.records.size, 5)
  const fresh = boot({ database })
  const restored = fresh.api.getHistory('channel:@host')
  await restored.restorePromise
  assert.equal(restored.messages.length, 5)
  fresh.location.href = 'https://www.youtube.com/live_chat?v=other_video'
  fresh.api.getChannel()
  const otherVideo = fresh.api.getHistory('channel:@host')
  await otherVideo.restorePromise
  assert.notEqual(otherVideo, restored)
  assert.equal(otherVideo.messages.length, 0)
  assert.equal(database.records.size, 5)
})

test('YouTube archive: write failures keep the page history and unsafe saved markup stays inert', async () => {
  const database = fakeIndexedDB()
  const env = boot({ database, trustedTypes: true })
  const history = env.api.getHistory('channel:@host')
  await history.restorePromise
  database.failWrites = true
  env.api.captureLine(env.message('@mod', 'keep in memory', 'moderator', 'quota').line, history)
  await env.api.flushHistory(history)
  assert.equal(history.archiveError, true)
  assert.equal(history.messages.length, 1)
  const link = env.api.restoreTree({ tag: 'a', attributes: [['href', 'javascript:alert(1)'], ['onclick', 'alert(1)']],
    children: [{ tag: 'script', children: [{ text: 'untrusted text' }] }] })
  assert.equal(link.getAttribute('href'), null)
  assert.equal(link.getAttribute('onclick'), null)
  assert.equal(link.children[0].tagName, 'span')
  assert.equal(link.textContent, 'untrusted text')
})

test('YouTube archive: restore >2000 messages directly, hydrate views lazily, search/locate all SC results and binary-search reader anchor', async () => {
  const database = fakeIndexedDB()
  const first = boot({ database })
  const history = first.api.getHistory('video:sample_video')
  await history.restorePromise
  for (let index = 0; index < 2005; index++) {
    first.api.captureLine(superChatMessage(first, '@donor', index === 12 ? 'early needle' : `sc ${index}`, 'NT$150', `sc-${index}`).line, history)
  }
  for (let index = 0; index < 20; index++) {
    first.api.captureLine(first.message('@mod', `mod ${index}`, 'moderator', `mod-${index}`).line, history)
  }
  await first.api.flushHistory(history)
  const fresh = boot({ database })
  const { document, Element } = fresh
  const header = document.body.appendChild(new Element('yt-live-chat-header-renderer'))
  header.appendChild(new Element('button')).id = 'live-chat-header-context-menu'
  const scroller = document.body.appendChild(new Element('div')).appendChild(new Element('div'))
  scroller.id = 'item-scroller'
  scroller.appendChild(new Element('div')).id = 'items'
  fresh.api.refresh()
  const state = fresh.api.mounted
  await state.history.restorePromise
  assert.equal(state.history.messages.length, 2025)
  assert.equal(state.history.older, undefined)
  assert.equal(state.history.messages.every(row => !row._hasView), true, 'restored views stay lazy until mounted')
  fresh.api.setEnabled(state, true)
  assert.equal(state.count.textContent, '20 則')
  assert.equal(state.list.children.length, 20)
  assert.equal(state.history.messages.slice(0, 2005).every(row => !row._hasView), true, 'unmounted SC rows remain un-hydrated')
  fresh.api.setEnabled(state, true, true)
  assert.equal(state.count.textContent, '2005 則')
  assert.equal(state.list.children.length, 2005)
  assert.equal(state.list.firstChild.children.at(-1).textContent, 'sc 0')
  state.supportSearch.value = 'early needle'
  state.supportSearch.listeners.get('input')()
  assert.equal(state.count.textContent, '1 則符合')
  assert.equal(state.list.children.length, 1)
  assert.equal(fresh.api.locateSupportRecord(state, state.history.ids.get('sc-12').storageId), true)
  assert.equal(state.count.textContent, '2005 則')
  assert.equal(state.list.children.length, 2005)
  assert.equal(state.history.ids.get('sc-12').view.hasAttribute('data-ytcf-located'), true)
  // Verify rememberReaderPosition uses O(log N) binary search over mounted rows.
  let rectReads = 0
  state.list.getBoundingClientRect = () => ({ top: 100, bottom: 500, height: 400 })
  for (const [index, row] of state.list.children.entries()) {
    row.getBoundingClientRect = () => {
      rectReads++
      return { top: index * 30 - 500, bottom: (index + 1) * 30 - 500, height: 30 }
    }
  }
  state.list.scrollHeight = 60150
  state.list.clientHeight = 400
  state.list.scrollTop = 600
  state.list.listeners.get('pointerdown')()
  state.list.listeners.get('scroll')()
  assert.equal(rectReads < 40, true, `expected logarithmic layout reads, got ${rectReads}`)
  assert.equal(state.history.readerPositions.support.anchor, 'sc-20')
})

test('YouTube verified users: recognize native badge types and renderer icons while exclusions still take priority', () => {
  const env = boot()
  const history = env.api.getHistory('channel:@host')
  history.settings.verified = false
  const variants = [
    message => message.line.setAttribute('author-type', 'verified'),
    message => {
      const badge = message.chip.appendChild(new env.Element('yt-live-chat-author-badge-renderer'))
      badge.setAttribute('type', 'verified')
    },
    message => {
      const badge = message.chip.appendChild(new env.Element('yt-live-chat-author-badge-renderer'))
      badge.data = { icon: { iconType: 'VERIFIED' } }
    },
    message => { message.line.data = { authorBadges: [{ liveChatAuthorBadgeRenderer: { icon: { iconType: 'VERIFIED' } } }] } },
  ]
  for (const [index, decorate] of variants.entries()) {
    const message = env.message(`@verified${index}`, 'hello', '', `verified-${index}`)
    decorate(message)
    assert.equal(env.api.captureLine(message.line, history), true, 'verified messages are retained while the option is off')
  }
  const ordinary = env.message('@verified_name', 'VERIFIED', 'member')
  const badge = ordinary.chip.appendChild(new env.Element('yt-live-chat-author-badge-renderer'))
  badge.setAttribute('type', 'member')
  badge.setAttribute('aria-label', 'Verified')
  assert.equal(env.api.captureLine(ordinary.line, history), false)
  const state = { history, list: new env.Element(), empty: {}, count: {}, latest: {} }
  env.api.renderMessages(state)
  assert.equal(state.count.textContent, '0 則')
  history.settings.verified = true
  env.api.renderMessages(state)
  assert.equal(state.count.textContent, '4 則')
  history.settings.excludedUsers = ['@verified0', '@verified1']
  env.api.renderMessages(state)
  assert.equal(state.count.textContent, '2 則')
  history.supportOnly = true
  env.api.renderMessages(state)
  assert.equal(state.count.textContent, '0 則', 'ordinary verified messages do not enter the SC/membership list')
})

test('YouTube verified users: update retained verification status when badges appear or disappear', () => {
  const env = boot()
  const history = env.api.getHistory('channel:@host')
  const message = env.message('@alice', 'hello', '', 'verified-1')
  assert.equal(env.api.captureLine(message.line, history), false)
  const badge = message.chip.appendChild(new env.Element('yt-live-chat-author-badge-renderer'))
  badge.setAttribute('type', 'verified')
  env.api.captureMutations([{ target: message.chip, addedNodes: [badge] }], history)
  const record = history.messages[0]
  const time = record.view.firstChild.textContent
  assert.equal(record.verified, true)
  badge.remove()
  assert.equal(env.api.captureMutations([{ target: message.chip, addedNodes: [] }], history), true)
  assert.equal(history.messages.length, 1)
  assert.equal(record.verified, false)
  assert.equal(record.view.firstChild.textContent, time)
  assert.equal(env.api.matchesFilter(record, history.settings), false)
  history.settings.users = ['@alice']
  assert.equal(env.api.matchesFilter(record, history.settings), true)
})

test('YouTube membership events: retain welcome and milestone details plus comments without including ordinary member chat', () => {
  const env = boot({ trustedTypes: true })
  const history = env.api.getHistory('channel:@host')
  const welcome = membershipMessage(env, { subtext: 'Welcome to Bronze!' })
  const milestone = membershipMessage(env, { id: 'milestone-1', primary: 'Member for 12 months',
    subtext: 'Silver', text: '謝謝這一年的直播！' })
  assert.equal(env.api.captureLine(welcome.line, history), true)
  assert.equal(env.api.captureLine(milestone.line, history), true)
  assert.equal(env.api.captureLine(env.message('@member', 'ordinary chat', 'member').line, history), false)
  assert.equal(history.messages[0].supportEvent, 'membership')
  assert.equal(history.messages[1].supportEvent, 'milestone')
  history.settings.excludedUsers = ['@member']
  const state = { history, list: new env.Element(), empty: {}, count: {}, latest: {} }
  env.api.renderMessages(state)
  assert.equal(state.count.textContent, '0 則')
  history.supportOnly = true
  env.api.renderMessages(state)
  assert.equal(state.count.textContent, '2 則')
  assert.equal(state.list.children[0].querySelector('.ytcf-amount').textContent, '會員加入')
  assert.equal(state.list.children[0].querySelector('.ytcf-event-details').textContent, 'Welcome to Bronze!')
  const row = state.list.children[1]
  assert.equal(row.querySelector('.ytcf-amount').textContent, '會員里程碑')
  assert.equal(row.querySelectorAll('.ytcf-event-details').map(node => node.textContent).join(' / '), 'Member for 12 months / Silver')
  assert.equal(row.children.at(-1).textContent, '謝謝這一年的直播！')
  milestone.body.textContent = '原生 DOM 清除'
  milestone.headers[0].textContent = '原生 DOM 清除'
  assert.equal(row.children.at(-1).textContent, '謝謝這一年的直播！')
  assert.equal(row.querySelector('.ytcf-event-details').textContent, 'Member for 12 months')
})

test('YouTube membership events: capture gifts with nested donor identities and ignore gift redemptions', () => {
  const env = boot()
  const history = env.api.getHistory('channel:@host')
  const root = new env.Element()
  for (const tag of ['ytd-sponsorships-live-chat-gift-purchase-announcement-renderer',
    'yt-live-chat-sponsorships-gift-purchase-announcement-renderer']) {
    const gift = membershipMessage(env, { tag, id: tag })
    gift.author.remove()
    gift.line.data = { header: { sponsorshipsLiveChatHeaderRenderer: {
      authorName: { simpleText: '@donor' }, authorExternalChannelId: 'UCAbCdEfGhIjKlMnOpQrStUv',
    } }, primaryText: { runs: [{ text: 'Gifted ' }, { text: '10' }, { text: ' memberships' }] } }
    root.appendChild(gift.line)
  }
  for (const tag of ['ytd-sponsorships-live-chat-gift-redemption-announcement-renderer',
    'yt-live-chat-sponsorships-gift-redemption-announcement-renderer']) {
    const gift = membershipMessage(env, { tag, id: tag, text: 'Received a gift membership from @donor' })
    root.appendChild(gift.line)
  }
  assert.equal(env.api.captureTree(root, history), true)
  assert.equal(history.messages.length, 2)
  for (const record of history.messages) {
    assert.equal(record.supportEvent, 'membershipGift')
    assert.equal(record.user, '@donor')
    assert.equal(record.channelId, 'UCAbCdEfGhIjKlMnOpQrStUv')
    assert.equal(record.view.querySelector('.ytcf-amount').textContent, '會員贈禮')
    assert.equal(record.view.querySelector('.ytcf-event-details').textContent, 'Gifted 10 memberships')
  }
})

test('YouTube membership events: deduplicate replays and update header-only changes without losing comments or time', () => {
  const env = boot()
  const history = env.api.getHistory('channel:@host')
  const options = { primary: 'Member for 6 months', text: 'hello' }
  const member = membershipMessage(env, options)
  env.api.captureLine(member.line, history)
  assert.equal(env.api.captureLine(membershipMessage(env, options).line, history), false)
  const record = history.messages[0]
  const time = record.view.firstChild.textContent
  member.headers[0].textContent = member.headers[0]._innerHTML = 'Member for 7 months'
  assert.equal(env.api.captureMutations([{ target: member.headers[0], addedNodes: [] }], history), true)
  assert.equal(history.messages.length, 1)
  assert.equal(record.view.querySelector('.ytcf-event-details').textContent, 'Member for 7 months')
  assert.equal(record.view.children.at(-1).textContent, 'hello')
  assert.equal(record.view.firstChild.textContent, time)
  member.line.setAttribute('is-deleted', '')
  env.api.captureLine(member.line, history)
  assert.equal(record.view.children.at(-1).textContent, '訊息已刪除')
  assert.equal(history.messages.length, 1)
})

function followingStickerPanel(env) {
  const { document, Element, api } = env
  const header = document.body.appendChild(new Element('yt-live-chat-header-renderer'))
  header.appendChild(new Element('button')).id = 'live-chat-header-context-menu'
  const scroller = document.body.appendChild(new Element('div')).appendChild(new Element('div'))
  scroller.id = 'item-scroller'
  scroller.appendChild(new Element('div')).id = 'items'
  api.refresh()
  const state = api.mounted
  const { list, history } = state
  api.captureLine(superStickerMessage(env).line, history)
  list.scrollHeight = 400
  list.clientHeight = 200
  let top = 0
  Object.defineProperty(list, 'scrollTop', { get: () => top,
    set: value => { top = Math.max(0, Math.min(value, list.scrollHeight - list.clientHeight)) } })
  api.setEnabled(state, true, true)
  return state
}

test('YouTube following: late sticker growth keeps the live edge in SC and search, but respects manual pause and releases observers', () => {
  const env = boot({ withResizeObserver: true })
  const state = followingStickerPanel(env)
  const { history, list } = state
  const observer = state.messageResizeObserver
  assert.equal(observer.targets.has(history.messages[0].view), true)
  assert.equal(list.scrollTop, 200)
  list.scrollHeight = 600
  list.listeners.get('scroll')() // Pending programmatic scroll delivered after image expansion.
  observer.notify()
  observer.notify()
  assert.equal(history.follow, true)
  assert.equal(env.frames.size, 1, 'resize and delayed scroll notifications share one follow frame')
  env.flushFrames()
  assert.equal(list.scrollTop, 400)
  assert.equal(state.latest.hidden, true)
  state.supportSearch.value = '拍手'
  state.supportSearch.listeners.get('input')()
  list.scrollHeight = 760
  observer.notify()
  env.flushFrames()
  assert.equal(list.scrollTop, 560, 'search results also follow late image growth')
  env.document.hidden = true
  list.scrollHeight = 900
  observer.notify()
  assert.equal(env.frames.size, 0)
  env.document.hidden = false
  env.api.handleMessageVisibility()
  env.flushFrames()
  assert.equal(list.scrollTop, 700, 'foreground recovery follows images that loaded while hidden')
  list.listeners.get('wheel')({ deltaY: -100 })
  list.scrollTop = 80
  list.listeners.get('scroll')()
  list.scrollHeight = 1100
  observer.notify()
  list.listeners.get('load')()
  env.flushFrames()
  assert.equal(history.follow, false)
  assert.equal(list.scrollTop, 80)
  assert.equal(state.latest.hidden, false)
  state.latest.listeners.get('click')()
  observer.notify()
  assert.equal(env.frames.size, 1)
  env.api.unmount()
  assert.equal(env.frames.size, 0)
  assert.equal(observer.targets.size, 0)
  observer.notify()
  assert.equal(env.frames.size, 0)
})

test('YouTube following: image load and error fallback keeps the bottom without ResizeObserver and coalesces with rendering', () => {
  const env = boot()
  const state = followingStickerPanel(env)
  const { list, history } = state
  assert.equal(state.messageResizeObserver, undefined)
  list.scrollHeight = 600
  list.listeners.get('load')()
  list.listeners.get('error')()
  assert.equal(env.frames.size, 1)
  env.flushFrames()
  assert.equal(list.scrollTop, 400)
  list.scrollHeight = 800
  list.listeners.get('load')()
  env.api.scheduleMessageRender(state)
  list.listeners.get('load')()
  assert.equal(env.frames.size, 1, 'a pending message render also corrects the live edge')
  env.flushFrames()
  assert.equal(list.scrollTop, 600)
  list.scrollTop = 80 // Scrollbar/accessibility scrolling can arrive without a wheel event.
  list.listeners.get('scroll')()
  list.scrollHeight = 1000
  list.listeners.get('error')()
  env.flushFrames()
  assert.equal(history.follow, false)
  assert.equal(list.scrollTop, 80)
  state.latest.listeners.get('click')()
  list.listeners.get('load')()
  env.api.setEnabled(state, false, true)
  assert.equal(env.frames.size, 0, 'closing the SC panel cancels pending corrections')
})

test('YouTube Super Stickers: collect with image, amount and palette independently of user filters, then search, locate and restore', async () => {
  const database = fakeIndexedDB()
  const env = boot({ database, trustedTypes: true })
  const history = env.api.getHistory('video:sticker-history')
  await history.restorePromise
  history.settings.excludedUsers = ['@donor']
  const sticker = superStickerMessage(env)
  assert.equal(env.api.captureLine(sticker.line, history), true)
  assert.equal(env.api.captureLine(superStickerMessage(env).line, history), false)
  const record = history.messages[0]
  assert.equal(record.supportEvent, 'superSticker')
  assert.equal(record.view.style.backgroundColor, '#00bfa5ff')
  const amount = record.view.querySelector('.ytcf-amount')
  assert.equal(amount.textContent, '￥1,000')
  assert.equal(amount.style.backgroundColor, '#00897bff')
  assert.equal(amount.style.color, '#ffffffff')
  assert.equal(record.view.querySelector('.ytcf-sticker').querySelector('img').getAttribute('src'), 'https://example.com/sticker.gif')
  const state = { history, list: new env.Element(), empty: {}, count: {}, latest: {} }
  state.list.clientHeight = 200
  state.list.scrollTop = 0
  env.api.renderMessages(state)
  assert.equal(state.count.textContent, '0 則')
  history.enabled = history.supportOnly = true
  history.supportSearch = '超級貼圖 拍手'
  env.api.renderMessages(state)
  assert.equal(state.count.textContent, '1 則符合')
  assert.equal(env.api.locateSupportRecord(state, record.storageId), true)
  assert.equal(record.view.hasAttribute('data-ytcf-located'), true)
  await env.api.flushHistory(history)
  const expiry = [...database.records.values()][0].expiresAt
  const fresh = boot({ database, trustedTypes: true })
  const restored = fresh.api.getHistory('video:sticker-history')
  await restored.restorePromise
  assert.equal(restored.messages.length, 1)
  const saved = restored.messages[0]
  assert.equal(saved.supportEvent, 'superSticker')
  assert.equal(saved.view.querySelector('.ytcf-sticker').querySelector('img').getAttribute('alt'), '拍手加油')
  assert.equal(saved.view.style.backgroundColor, '#00bfa5ff')
  assert.equal(saved.view.querySelector('.ytcf-amount').textContent, '￥1,000')
  assert.equal(saved.createdAt + 7 * 24 * 60 * 60 * 1000, expiry)
  restored.supportOnly = true
  restored.supportSearch = '拍手'
  const reloadedState = { history: restored, list: new fresh.Element(), empty: {}, count: {}, latest: {} }
  fresh.api.renderMessages(reloadedState)
  assert.equal(reloadedState.count.textContent, '1 則符合')
})

test('YouTube Super Stickers: metadata fallback and late image updates deduplicate by ID and deleted images stay removed', () => {
  const env = boot({ trustedTypes: true })
  const history = env.api.getHistory('video:sticker-late')
  const sticker = superStickerMessage(env, { imageInDOM: false })
  sticker.purchase.remove()
  env.api.captureLine(sticker.line, history)
  const record = history.messages[0]
  const createdAt = record.createdAt
  assert.equal(record.view.querySelector('.ytcf-amount').textContent, '￥1,000')
  assert.equal(record.view.querySelector('.ytcf-sticker').querySelector('img').getAttribute('src'), 'https://example.com/sticker.gif')
  const image = sticker.line.appendChild(new env.Element('img'))
  image.id = 'sticker'
  image.setAttribute('src', 'https://example.com/loaded-sticker.webp')
  image.setAttribute('alt', '新貼圖描述')
  assert.equal(env.api.captureMutations([{ type: 'attributes', attributeName: 'src', target: image }], history), true)
  assert.equal(record.view.querySelector('.ytcf-sticker').querySelector('img').getAttribute('src'), 'https://example.com/loaded-sticker.webp')
  assert.equal(record.view.querySelector('.ytcf-sticker').querySelector('img').getAttribute('alt'), '新貼圖描述')
  image.setAttribute('src', 'javascript:alert(1)')
  env.api.captureLine(sticker.line, history)
  assert.equal(record.view.querySelector('.ytcf-sticker').querySelector('img'), null)
  assert.equal(record.view.querySelector('.ytcf-sticker').textContent, '新貼圖描述')
  sticker.line.setAttribute('is-deleted', '')
  env.api.captureLine(sticker.line, history)
  assert.equal(record.view.querySelector('.ytcf-sticker'), null)
  assert.equal(history.messages.length, 1)
  assert.equal(record.createdAt, createdAt)
})

test('YouTube Super Chats: collect before opening and keep the SC list independent of user filters', () => {
  const env = boot({ trustedTypes: true })
  const history = env.api.getHistory('channel:@host')
  history.settings.moderators = false
  history.settings.broadcaster = false
  const paid = superChatMessage(env, '@donor', '謝謝直播', 'NT$150.00')
  assert.equal(env.api.captureLine(paid.line, history), true)
  assert.equal(env.api.captureLine(env.message('@donor', '一般留言').line, history), false)
  const state = { history, list: new env.Element(), empty: {}, count: {}, latest: {} }
  env.api.renderMessages(state)
  assert.equal(state.count.textContent, '0 則')
  paid.purchase.textContent = '原生 DOM 已清除'
  history.supportOnly = true
  env.api.renderMessages(state)
  assert.equal(state.count.textContent, '1 則')
  assert.equal(state.list.firstChild.querySelector('.ytcf-amount').textContent, 'NT$150.00')
  assert.equal(state.list.firstChild.children.at(-1).textContent, '謝謝直播')
  for (const key of ['excludedUsers', 'globalExcludedUsers']) {
    history.settings[key] = ['@donor']
    env.api.renderMessages(state)
    assert.equal(state.count.textContent, '1 則', 'SC records are independent of target account settings')
    history.settings[key] = []
  }
  history.supportOnly = false
  env.api.renderMessages(state)
  assert.equal(state.count.textContent, '0 則')
  history.settings.users = ['@donor']
  env.api.renderMessages(state)
  assert.equal(state.count.textContent, '1 則', 'selected authors still include their SC in the user filter')
})

test('YouTube Super Chats: retain amount-only payments, update amounts and deduplicate replay IDs', () => {
  const env = boot()
  const history = env.api.getHistory('channel:@host')
  history.supportOnly = true
  const paid = superChatMessage(env, '@donor', null, '¥200')
  assert.equal(env.api.captureLine(paid.line, history), true)
  const record = history.messages[0]
  const firstTime = record.view.firstChild.textContent
  assert.equal(record.view.querySelector('.ytcf-amount').textContent, '¥200')
  assert.equal(env.api.captureLine(superChatMessage(env, '@donor', null, '¥200').line, history), false)
  paid.purchase.textContent = '¥500'
  assert.equal(env.api.captureLine(paid.line, history), true)
  assert.equal(history.messages.length, 1)
  assert.equal(record.view.querySelector('.ytcf-amount').textContent, '¥500')
  assert.equal(record.view.firstChild.textContent, firstTime)
  paid.purchase.remove()
  paid.line.data = { purchaseAmountText: { runs: [{ text: '$' }, { text: '5.00' }] } }
  assert.equal(env.api.captureLine(paid.line, history), true)
  assert.equal(record.view.querySelector('.ytcf-amount').textContent, '$5.00')
  paid.line.setAttribute('is-deleted', '')
  assert.equal(env.api.captureLine(paid.line, history), true)
  assert.equal(record.view.children.at(-1).textContent, '訊息已刪除')
  assert.equal(history.messages.length, 1)
})

test('YouTube Super Chats: preserve all source tier palettes independently of amounts and later native changes', () => {
  const env = boot()
  const history = env.api.getHistory('channel:@host')
  for (const [index, [header, body, text]] of [
    ['1565c0', '1e88e5', 'ffffff'], ['00b8d4', '00e5ff', '000000'],
    ['00bfa5', '1de9b6', '000000'], ['ffb300', 'ffca28', '000000'],
    ['e65100', 'f57c00', 'ffffff'], ['c2185b', 'e91e63', 'ffffff'],
    ['d00000', 'e62117', 'ffffff'],
  ].entries()) {
    const paid = superChatMessage(env, '@donor', index ? '謝謝直播' : null, '跨幣別金額', `palette-${index}`)
    paid.line.polymerController = { data: {
      headerBackgroundColor: parseInt(`ff${header}`, 16),
      bodyBackgroundColor: parseInt(`ff${body}`, 16),
      headerTextColor: parseInt(`ff${text}`, 16), bodyTextColor: parseInt(`ff${text}`, 16),
      authorNameTextColor: parseInt(`ff${text}`, 16), timestampColor: parseInt(`b3${text}`, 16),
    } }
    assert.equal(env.api.captureLine(paid.line, history), true)
    const row = history.messages.at(-1).view
    assert.equal(row.style.backgroundColor, `#${body}ff`)
    assert.equal(row.style.color, `#${text}ff`)
    assert.equal(row.querySelector('.ytcf-amount').style.backgroundColor, `#${header}ff`)
    assert.equal(row.querySelector('.ytcf-amount').style.color, `#${text}ff`)
    assert.equal(row.querySelector('strong').style.color, `#${text}ff`)
    assert.equal(row.querySelector('time').style.color, `#${text}b3`)
    assert.equal(row.children.at(-1).style.color, `#${text}ff`)
    paid.line.polymerController.data.bodyBackgroundColor = 0
    assert.equal(row.style.backgroundColor, `#${body}ff`, 'retained colors must not depend on live renderer data')
  }
})

test('YouTube Super Chats: native CSS fallback and late palette changes update the same record', () => {
  const env = boot()
  const history = env.api.getHistory('channel:@host')
  const paid = superChatMessage(env, '@donor', 'hello', 'NT$150')
  const header = paid.line.appendChild(new env.Element())
  header.id = 'header'
  header.style.backgroundColor = 'rgb(255, 179, 0)'
  const content = paid.line.appendChild(new env.Element())
  content.id = 'content'
  content.style.backgroundColor = 'rgb(255, 202, 40)'
  paid.author.style.color = paid.body.style.color = paid.purchase.style.color = 'rgb(0, 0, 0)'
  env.api.captureLine(paid.line, history)
  const record = history.messages[0]
  assert.equal(record.view.style.backgroundColor, 'rgb(255, 202, 40)')
  assert.equal(record.view.querySelector('.ytcf-amount').style.backgroundColor, 'rgb(255, 179, 0)')
  assert.equal(record.view.style.color, 'rgb(0, 0, 0)')
  const time = record.view.firstChild.textContent
  content.style.backgroundColor = 'rgb(30, 136, 229)'
  assert.equal(env.api.captureMutations([{ target: content, addedNodes: [] }], history), true)
  assert.equal(history.messages.length, 1)
  assert.equal(record.view.style.backgroundColor, 'rgb(30, 136, 229)')
  assert.equal(record.view.firstChild.textContent, time)
  paid.line.data = { bodyBackgroundColor: -65536, headerTextColor: 0 }
  env.api.captureLine(paid.line, history)
  assert.equal(record.view.style.backgroundColor, '#ff0000ff', 'signed ARGB is supported')
  assert.equal(record.view.querySelector('.ytcf-amount').style.color, '#00000000', 'zero is a valid transparent ARGB color')
})

test('YouTube filters: mount, toggle and remount when Trusted Types rejects HTML strings', () => {
  const env = boot({ trustedTypes: true })
  const { document, Element, api } = env
  const header = document.body.appendChild(new Element('yt-live-chat-header-renderer'))
  const menu = header.appendChild(new Element('yt-live-chat-button'))
  menu.id = 'live-chat-header-context-menu'
  const close = header.appendChild(new Element('div'))
  close.id = 'close-button'
  const host = document.body.appendChild(new Element('div'))
  const scroller = host.appendChild(new Element('div'))
  scroller.id = 'item-scroller'
  const offset = scroller.appendChild(new Element('div'))
  offset.id = 'item-offset'
  const items = offset.appendChild(new Element('div'))
  items.id = 'items'
  items.appendChild(env.message('@host', 'hello', 'owner', 'owner-1').line)
  items.appendChild(superChatMessage(env, '@donor', null, 'NT$30').line)
  assert.throws(() => { menu.innerHTML = '<span>blocked</span>' }, /TrustedHTML/)
  api.refresh()
  let state = api.mounted
  assert.ok(state.button.isConnected)
  assert.ok(state.button.querySelector('svg').querySelector('path'))
  assert.ok(state.scButton.querySelector('svg').querySelector('path'))
  assert.equal(state.scButton.textContent, '')
  api.refreshHeader()
  assert.equal(header.children.map(node => node.id || node.getAttribute('id')).join(','),
    'live-chat-header-context-menu,yt-chat-tweaks-filter-button,yt-chat-tweaks-sc-button,yt-chat-tweaks-reload-button,close-button')
  assert.equal(state.button.title, undefined)
  assert.equal(header.querySelector('#yt-chat-tweaks-reload-button').title, undefined)
  const ytStyleText = env.document.head.querySelectorAll('style').map(node => node.textContent).join('\n')
  assert.match(ytStyleText, /#yt-chat-tweaks-filter-button:hover[\s\S]*--yt-spec-button-chip-background-hover/)
  assert.ok(state.panel.isConnected)
  assert.ok(state.panel.querySelector('.ytcf-targets').querySelector('[name="broadcaster"]'))
  const verifiedOption = state.panel.querySelector('[name="verified"]')
  assert.equal(verifiedOption.checked, true)
  verifiedOption.checked = false
  verifiedOption.listeners.get('change')()
  const savedSettings = env.storage.get('youtube-live-chat-tweaks-settings-v1')
  const fresh = boot({ saved: savedSettings })
  assert.equal(fresh.api.loadSettings(state.history.channel).verified, false)
  assert.equal(fresh.api.loadSettings('channel:@another').verified, false)
  assert.equal(state.panel.querySelector('[name="target-scope"]'), null)
  assert.equal(state.panel.querySelector('.ytcf-older'), null)
  const syncedSettings = JSON.parse(savedSettings)
  syncedSettings.verified = true
  env.storage.set('youtube-live-chat-tweaks-settings-v1', JSON.stringify(syncedSettings))
  env.listeners.get('storage')({ key: 'youtube-live-chat-tweaks-settings-v1' })
  assert.equal(verifiedOption.checked, true)
  assert.equal(state.history.settings.verified, true)
  assert.equal(state.panel.querySelector('.ytcf-options').querySelector('[name="moderators"]'), null)
  assert.equal(state.panel.querySelector('.ytcf-target-summary').getAttribute('aria-expanded'), 'false')
  assert.equal(state.panel.className.includes('ytcf-managing'), false)
  state.panel.querySelector('.ytcf-target-summary').listeners.get('click')()
  assert.equal(state.panel.querySelector('.ytcf-target-summary').getAttribute('aria-expanded'), 'true')
  state.panel.querySelector('.ytcf-target-summary').listeners.get('click')()
  assert.equal(state.panel.querySelector('.ytcf-target-summary').getAttribute('aria-expanded'), 'false')
  assert.equal(state.panel.className.includes('ytcf-managing'), false)
  assert.equal(state.panel.hidden, true)
  api.setEnabled(state, true)
  assert.equal(state.button.getAttribute('aria-pressed'), 'true')
  assert.equal(state.panel.hidden, false)
  assert.equal(state.count.textContent, '1 則')
  assert.equal(scroller.getAttribute('aria-hidden'), 'true')
  assert.equal(state.panel.querySelector('[name="super-chat"]'), null)
  state.panel.querySelector('.ytcf-target-summary').listeners.get('click')()
  state.scButton.listeners.get('click')()
  assert.equal(state.count.textContent, '1 則')
  assert.equal(state.button.getAttribute('aria-pressed'), 'false')
  assert.equal(state.scButton.getAttribute('aria-pressed'), 'true')
  assert.equal(state.panel.getAttribute('aria-label'), 'SC／會員紀錄')
  assert.equal(state.panel.querySelector('.ytcf-target-summary').hidden, true)
  assert.equal(state.panel.querySelector('.ytcf-targets').hidden, true)
  assert.equal(state.panel.className.includes('ytcf-managing'), false)
  assert.equal(state.list.children.find(row => !row.hidden).querySelector('.ytcf-amount').textContent, 'NT$30')
  state.button.remove()
  state.updateSettings(state.history.settings, '已移除帳號。')
  const oldTimer = state.statusTimer
  api.refresh()
  assert.equal(env.timers.has(oldTimer), false)
  state = api.mounted
  assert.equal(header.querySelectorAll('#yt-chat-tweaks-filter-button').length, 1)
  assert.equal(header.querySelectorAll('#yt-chat-tweaks-sc-button').length, 1)
  assert.equal(host.querySelectorAll('.ytcf-panel').length, 1)
  assert.equal(state.count.textContent, '1 則')
  assert.equal(state.scButton.getAttribute('aria-pressed'), 'true')
  state.scButton.listeners.get('click')()
  assert.equal(state.panel.hidden, true)
  assert.equal(state.scButton.getAttribute('aria-pressed'), 'false')
  state.scButton.listeners.get('click')()
  state.button.listeners.get('click')()
  assert.equal(state.panel.hidden, false)
  assert.equal(state.button.getAttribute('aria-pressed'), 'true')
  assert.equal(state.scButton.getAttribute('aria-pressed'), 'false')
  assert.equal(state.panel.querySelector('.ytcf-target-summary').hidden, false)
  state.button.listeners.get('click')()
  assert.equal(state.button.getAttribute('aria-pressed'), 'false')
  assert.equal(scroller.getAttribute('aria-hidden'), null)
})

require('./helpers/chat-update-cases.cjs')({ test, assert, boot, site: 'YouTube' })

test('YouTube message actions: author clicks are handled while message links keep default navigation', () => {
  const { api, Element, message, document } = boot()
  const { line, body, author } = message('@alice', 'hello')
  const menu = line.appendChild(new Element('div'))
  menu.id = 'menu'
  const button = menu.appendChild(new Element('button'))
  const icon = button.appendChild(new Element('svg'))
  const link = body.appendChild(new Element('a'))
  const unrelated = new Element('button')
  assert.equal(document.listeners.get('click'), api.guardMessageMenu)
  for (const [target, expected] of [[body, true], [author, true], [link, true], [icon, false], [button, false], [unrelated, false]]) {
    let stopped = false
    let prevented = false
    api.guardMessageMenu({ target, stopPropagation() { stopped = true }, preventDefault() { prevented = true } })
    assert.equal(stopped, expected)
    assert.equal(prevented, target === author)
  }
})

test('YouTube menus: an outside gesture only closes the popup; inside clicks and the next click work', () => {
  const { api, Element, document } = boot()
  const app = document.body.appendChild(new Element('yt-live-chat-app'))
  const popup = app.appendChild(new Element('tp-yt-iron-dropdown'))
  let closes = 0
  popup.close = () => { closes++; popup.hidden = true }
  const item = popup.appendChild(new Element('button'))
  const outside = app.appendChild(new Element('button'))
  const fire = (type, target) => {
    let stopped = false
    let prevented = false
    api.guardMenuDismissal({ type, target, stopImmediatePropagation() { stopped = true }, preventDefault() { prevented = true } })
    return [stopped, prevented]
  }
  assert.deepEqual(fire('click', item), [false, false])
  for (const type of ['pointerdown', 'mousedown']) {
    assert.deepEqual(fire(type, outside), [true, true])
    assert.equal(closes, 0)
  }
  assert.deepEqual(fire('click', outside), [true, true])
  assert.equal(closes, 1)
  assert.deepEqual(fire('click', outside), [false, false])
  popup.hidden = false
  popup.setAttribute('aria-hidden', 'true')
  assert.deepEqual(fire('click', outside), [false, false])
})

test('YouTube menus: parent-page guards are released on pagehide and restored on pageshow', () => {
  const parentHandlers = new Map()
  const parentWindow = {
    document: { querySelector: () => null }, location: { href: 'https://www.youtube.com/watch?v=sample_video' },
    addEventListener(name, fn) { parentHandlers.set(name, fn) },
    removeEventListener(name, fn) { if (parentHandlers.get(name) === fn) parentHandlers.delete(name) },
  }
  const { api, listeners } = boot({ parentWindow })
  assert.equal(parentHandlers.get('click'), api.guardMenuDismissal)
  assert.equal(parentHandlers.size, 3)
  listeners.get('pagehide')()
  assert.equal(parentHandlers.size, 0)
  listeners.get('pageshow')()
  assert.equal(parentHandlers.get('pointerdown'), api.guardMenuDismissal)
  assert.equal(parentHandlers.size, 3)
})

test('YouTube target status: clear after three seconds and cancel the previous notice timer', () => {
  const { api, Element, timers } = boot()
  const state = { status: new Element('p') }
  api.showTargetStatus(state, '已新增帳號。')
  const first = state.statusTimer
  assert.equal(timers.get(first).delay, 3000)
  api.showTargetStatus(state, '已移除帳號。')
  assert.equal(timers.has(first), false)
  assert.equal(state.status.textContent, '已移除帳號。')
  timers.get(state.statusTimer).fn()
  assert.equal(state.status.textContent, '')
  assert.equal(state.statusTimer, 0)
  api.showTargetStatus(state, '新的提示')
  const pending = state.statusTimer
  api.showTargetStatus(state)
  assert.equal(timers.has(pending), false)
  assert.equal(state.status.textContent, '')
})

test('YouTube filters: normalize Unicode handles and accept one account at a time', () => {
  const env = boot()
  assert.equal(env.api.normalizeAccount(' @直線番長-t1r '), '@直線番長-t1r')
  assert.equal(env.api.normalizeAccount('Alice'), '@alice')
  const settings = env.api.loadSettings('channel:@host')
  assert.equal(env.api.changeTargetUsers(settings, '@alice @bob'), null)
  const next = env.api.changeTargetUsers(settings, '@Alice')
  assert.equal(next.users.join(','), '@alice')
  const excluded = env.api.changeTargetUsers(next, '@Alice', false, true)
  assert.equal(excluded.excludedUsers.join(','), '@alice')
  assert.equal(excluded.users.join(','), '@alice')
})

test('YouTube filters: stable channel IDs and channel URLs survive handle changes and enforce exclusions', () => {
  const env = boot()
  const id = 'UCAbCdEfGhIjKlMnOpQrStUv'
  assert.equal(env.api.normalizeAccount(id), id)
  assert.equal(env.api.normalizeAccount(`https://www.youtube.com/channel/${id}?view=1`), id)
  assert.equal(env.api.normalizeAccount(`https://example.com/channel/${id}`), '')
  const history = env.api.getHistory('channel:@host')
  history.settings = env.api.changeTargetUsers(history.settings, id)
  env.api.saveSettings(history)
  assert.equal(env.api.loadSettings(history.channel).users[0], id)
  const first = env.message('@old_handle', 'first', '', 'id-1').line
  first.data = { authorExternalChannelId: id }
  assert.equal(env.api.readMessage(first).channelId, id)
  assert.equal(env.api.captureLine(first, history), true)
  const renamed = env.message('@new_handle', 'second', 'moderator', 'id-2').line
  renamed.data = { authorExternalChannelId: id }
  assert.equal(env.api.captureLine(renamed, history), true)
  const unrelated = env.message('@old_handle', 'different channel', '', 'id-3').line
  unrelated.data = { authorExternalChannelId: 'UCZYXWVUTSRQPONMLKJIHGFE' }
  assert.equal(env.api.captureLine(unrelated, history), false)
  history.settings = env.api.changeTargetUsers(history.settings, `https://youtube.com/channel/${id}`, false, true)
  assert.ok(history.messages.every(record => !env.api.matchesFilter(record, history.settings)))
  history.settings = env.api.changeTargetUsers(history.settings, id, true, true)
  assert.ok(history.messages.every(record => env.api.matchesFilter(record, history.settings)))
  const fallback = env.message('@no_data', 'DOM fallback').line
  fallback.setAttribute('author-external-channel-id', id)
  assert.equal(env.api.captureLine(fallback, history), true)
})

test('YouTube filters: roles, paid messages and exclusions use the actual author', () => {
  const env = boot()
  const history = env.api.getHistory('channel:@host')
  history.settings.users = ['@alice']
  for (const [user, role] of [['@host', 'owner'], ['@mod', 'moderator'], ['@alice', '']]) {
    const { line } = env.message(user, 'hello', role, user)
    if (user === '@mod') line.tagName = 'yt-live-chat-paid-message-renderer'
    assert.equal(env.api.captureLine(line, history), true)
    history.settings = env.api.changeTargetUsers(history.settings, user, false, true)
  }
  assert.equal(env.api.captureLine(env.message('@ordinary', 'ignored').line, history), false)
  const state = { history, list: new env.Element(), empty: {}, count: {}, latest: {} }
  env.api.renderMessages(state)
  assert.equal(state.count.textContent, '0 則')
  history.settings = env.api.changeTargetUsers(history.settings, '@mod', true, true)
  env.api.renderMessages(state)
  assert.equal(state.count.textContent, '1 則')
})

test('YouTube filters: replayed message IDs are deduplicated across DOM rebuilds', () => {
  const env = boot()
  const history = env.api.getHistory('channel:@host')
  const first = env.message('@mod', 'same text', 'moderator', 'message-1')
  env.api.captureLine(first.line, history)
  first.line.remove()
  assert.equal(env.api.captureLine(env.message('@mod', 'same text', 'moderator', 'message-1').line, history), false)
  assert.equal(env.api.captureLine(env.message('@mod', 'same text', 'moderator', 'message-2').line, history), true)
  assert.equal(history.messages.length, 2)
  assert.equal(history.ids.size, 2)
})

test('YouTube filters: native deletion hides the old body and clones remain independent', () => {
  const env = boot()
  const history = env.api.getHistory('channel:@host')
  const { line, body } = env.message('@mod', 'original', 'moderator', 'message-1')
  const img = body.appendChild(new env.Element('img'))
  img.setAttribute('alt', 'Kappa')
  img.setAttribute('id', 'native-emoji')
  env.api.captureLine(line, history)
  const copied = history.messages[0].view.children.at(-1)
  assert.equal(copied.children[0].getAttribute('id'), null)
  line.setAttribute('is-deleted', '')
  env.api.captureLine(line, history)
  assert.equal(history.messages.length, 1)
  assert.equal(history.messages[0].view.children.at(-1).textContent, '訊息已刪除')
  assert.equal('body' in history.messages[0], false)
})

test('YouTube filters: retain >2000 messages without count cap and keep paused reader position', () => {
  const env = boot()
  const history = env.api.getHistory('channel:@host')
  for (let i = 0; i < 2002; i++) env.api.captureLine(env.message('@mod', String(i), 'moderator', String(i)).line, history)
  assert.equal(history.messages.length, 2002)
  assert.equal(history.ids.size, 2002)
  assert.equal(history.ids.has('0'), true)
  const state = { history, list: new env.Element(), empty: {}, count: {}, latest: {} }
  state.list.scrollTop = 123
  history.follow = false
  env.api.renderMessages(state)
  assert.equal(state.list.scrollTop, 123)
  assert.equal(state.count.textContent, '2002 則')
})

test('YouTube filters: embedded streams and popouts share channel identity via the video alias and global settings', () => {
  const env = boot()
  const owner = new env.Element('a')
  owner.setAttribute('href', '/@Host')
  env.window.parent = {
    document: { querySelector: () => owner },
    location: { href: 'https://www.youtube.com/watch?v=sample_video' },
  }
  assert.equal(env.api.getChannel(), 'channel:@host')
  const history = env.api.getHistory(env.api.getChannel())
  history.settings.excludedUsers = ['@bot']
  env.api.saveSettings(history)
  env.window.parent = env.window
  assert.equal(env.api.getChannel(), 'channel:@host')
  assert.equal(env.api.loadSettings(env.api.getChannel()).excludedUsers.join(','), '@bot')
  assert.equal(env.api.loadSettings('channel:@other').excludedUsers.join(','), '@bot')
  env.location.href = 'https://www.youtube.com/live_chat?v=other_video'
  assert.equal(env.api.getChannel(), 'video:other_video')
})

test('YouTube filters: late channel identity keeps early records and user edits', () => {
  const env = boot()
  const early = env.api.getHistory(env.api.getChannel())
  early.enabled = true
  early.settings = env.api.changeTargetUsers(early.settings, '@alice')
  env.api.saveSettings(early)
  env.api.captureLine(env.message('@alice', 'early message', '', 'message-1').line, early)
  const owner = new env.Element('a')
  owner.setAttribute('href', '/@Host')
  env.window.parent = { document: { querySelector: () => owner }, location: { href: 'https://www.youtube.com/watch?v=sample_video' } }
  const resolved = env.api.getHistory(env.api.getChannel())
  assert.equal(resolved.channel, 'channel:@host')
  assert.equal(resolved.enabled, true)
  assert.equal(resolved.messages.length, 1)
  assert.equal(env.api.loadSettings('channel:@host').users.join(','), '@alice')
})

const settle = () => new Promise(resolve => setImmediate(resolve))
const channelA = 'UCAbCdEfGhIjKlMnOpQrStUv'
const channelB = 'UCZYXWVUTSRQPONMLKJIHGFE'
const menuResult = params => ({ data: { liveChatItemContextMenuSupportedRenderers: { menuRenderer: {
  items: [{ menuServiceItemRenderer: { text: { simpleText: '報告' }, serviceEndpoint: { fixtureReport: { params } } } }],
} } } })

test('YouTube author identity: renderer controller preserves handles despite third-party display-name changes', () => {
  const env = boot()
  const { line } = env.message('頻道名稱', 'hello')
  line.data = { authorExternalChannelId: channelB }
  line.polymerController = { data: { authorExternalChannelId: channelA,
    authorName: { simpleText: '@OriginalHandle' }, contextMenuEndpoint: { liveChatItemContextMenuEndpoint: { params: 'message-A' } } } }
  const read = env.api.readMessage(line)
  assert.equal(read.user, '@originalhandle')
  assert.equal(read.channelId, channelA)
  assert.equal(read.contextMenuEndpoint.liveChatItemContextMenuEndpoint.params, 'message-A')
})

test('YouTube profile requests: deduplicate in-flight lookups, cache names and failures, and reject mismatched IDs', async () => {
  let resolveProfile
  const env = boot({ fetchProfile: () => new Promise(resolve => { resolveProfile = resolve }) })
  assert.equal(await env.api.getProfile('bad-id'), null)
  assert.equal(env.profileCalls.length, 0)
  const first = env.api.getProfile(channelA)
  const second = env.api.getProfile(channelA)
  assert.equal(first, second)
  assert.equal(env.profileCalls.length, 1)
  assert.equal(env.profileCalls[0].options.credentials, 'omit')
  assert.equal(JSON.parse(env.profileCalls[0].options.body).browseId, channelA)
  resolveProfile({ ok: true, json: async () => ({ metadata: { channelMetadataRenderer: {
    externalId: channelA, title: '真正的頻道名稱', vanityChannelUrl: 'https://www.youtube.com/@OriginalHandle',
  } } }) })
  assert.equal((await first).title, '真正的頻道名稱')
  assert.equal((await env.api.getProfile(channelA)).handle, '@OriginalHandle')
  assert.equal(env.profileCalls.length, 1)
  const failed = env.api.getProfile(channelB)
  resolveProfile({ ok: true, json: async () => ({ metadata: { channelMetadataRenderer: { externalId: channelA, title: '錯誤用戶' } } }) })
  assert.equal(await failed, null)
  assert.equal(await env.api.getProfile(channelB), null)
  assert.equal(env.profileCalls.length, 2)
})

test('YouTube user cards: open immediately under Trusted Types; late results cannot replace another user', async () => {
  const profileResolvers = []
  const menuResolvers = []
  const env = boot({ trustedTypes: true,
    fetchProfile: () => new Promise(resolve => profileResolvers.push(resolve)),
    nativeMenu: () => new Promise(resolve => menuResolvers.push(resolve)),
  })
  const app = env.document.body.appendChild(new env.Element('yt-live-chat-app'))
  const first = env.message('@first', 'first message')
  app.appendChild(first.line)
  first.line.data = { authorExternalChannelId: channelA,
    contextMenuEndpoint: { liveChatItemContextMenuEndpoint: { params: 'first-message' } } }
  env.api.guardMessageMenu({ target: first.author, preventDefault() {}, stopPropagation() {} })
  const cardA = env.api.getAuthorCard()
  assert.ok(cardA.isConnected)
  assert.equal(cardA.querySelector('.ytuc-id').textContent, channelA)
  assert.equal(cardA.querySelector('.ytuc-name').textContent, '@first')
  const second = env.message('@second', 'second message')
  app.appendChild(second.line)
  second.line.data = { authorExternalChannelId: channelB,
    contextMenuEndpoint: { liveChatItemContextMenuEndpoint: { params: 'second-message' } } }
  const snapshot = env.api.authorSnapshot(env.api.readMessage(second.line))
  const stateB = env.api.showAuthorCard(snapshot, second.author)
  profileResolvers[0]({ ok: true, json: async () => ({ metadata: { channelMetadataRenderer: { externalId: channelA, title: '第一位' } } }) })
  menuResolvers[0](menuResult('first-message'))
  await settle()
  assert.equal(cardA.isConnected, false)
  assert.equal(stateB.title.textContent, '@second')
  assert.equal(stateB.menuHost.querySelector('ytd-menu-popup-renderer'), null)
  profileResolvers[1]({ ok: true, json: async () => ({ metadata: { channelMetadataRenderer: { externalId: channelB, title: '第二位' } } }) })
  menuResolvers[1](menuResult('second-message'))
  await settle()
  assert.equal(stateB.title.textContent, '第二位')
  assert.equal(stateB.menuHost.querySelector('ytd-menu-popup-renderer').data.items[0].menuServiceItemRenderer.serviceEndpoint.fixtureReport.params, 'second-message')
})

test('YouTube author snapshots: preserve the clicked message and badge visuals without retaining live DOM', async () => {
  const env = boot({ nativeMenu: endpoint => Promise.resolve(menuResult(endpoint.liveChatItemContextMenuEndpoint.params)) })
  const app = env.document.body.appendChild(new env.Element('yt-live-chat-app'))
  const history = env.api.getHistory('channel:@host')
  const message = env.message('@moderator', 'retained', 'moderator', 'first-message')
  message.line.data = { authorExternalChannelId: channelA,
    contextMenuEndpoint: { liveChatItemContextMenuEndpoint: { params: 'first-message' } } }
  app.appendChild(message.line)
  const badge = message.chip.appendChild(new env.Element('yt-live-chat-author-badge-renderer'))
  badge.setAttribute('type', 'member')
  badge.setAttribute('aria-label', '會員 2 年')
  const icon = badge.appendChild(new env.Element('svg'))
  icon.appendChild(new env.Element('path')).setAttribute('d', 'M0 0h1v1z')
  const snapshot = env.api.authorSnapshot(env.api.readMessage(message.line))
  env.api.captureLine(message.line, history)
  assert.equal(env.profileCalls.length, 0)
  assert.equal(message.author.getAttribute('tabindex'), '0')
  const view = history.messages[0].view
  app.appendChild(view)
  message.line.remove()
  message.line.data.contextMenuEndpoint.liveChatItemContextMenuEndpoint.params = 'different-message'
  const author = view.querySelector('strong')
  assert.equal(view.querySelector('button'), null)
  assert.equal(author.getAttribute('role'), 'button')
  author.listeners.get('click')({ preventDefault() {}, stopPropagation() {} })
  await settle()
  assert.equal(env.menuCalls[0].liveChatItemContextMenuEndpoint.params, 'first-message')
  assert.equal(env.api.getAuthorCard().querySelector('.ytuc-id').textContent, channelA)
  const copiedIcon = env.api.getAuthorCard().querySelector('.ytuc-badge').querySelector('svg')
  assert.notEqual(copiedIcon, icon)
  assert.notEqual(copiedIcon, snapshot.badges[0].visual)
  assert.equal(copiedIcon.querySelector('path').getAttribute('d'), 'M0 0h1v1z')
  assert.equal(snapshot.badges[0].visual.parentElement, null)
})

test('YouTube author cards: keep native role colors and badges below identity without a heading', async () => {
  for (const [role, color] of [['member', 'rgb(43, 166, 64)'], ['moderator', 'rgb(62, 166, 255)'], ['owner', 'rgb(255, 214, 0)']]) {
    const env = boot({ fetchProfile: () => Promise.resolve({ ok: true, json: async () => ({ metadata: {
      channelMetadataRenderer: { externalId: channelA, title: '頻道名稱', vanityChannelUrl: 'https://www.youtube.com/@example' },
    } }) }) })
    const app = env.document.body.appendChild(new env.Element('yt-live-chat-app'))
    const message = env.message('@example', 'hello', role)
    message.line.data = { authorExternalChannelId: channelA }
    message.author.style.color = color
    const badge = message.chip.appendChild(new env.Element('yt-live-chat-author-badge-renderer'))
    badge.setAttribute('type', role)
    badge.style.color = color
    badge.appendChild(new env.Element('svg'))
    app.appendChild(message.line)
    const state = env.api.showAuthorCard(env.api.authorSnapshot(env.api.readMessage(message.line)), message.author)
    await settle()
    assert.equal(state.title.textContent, '頻道名稱')
    assert.equal(state.title.style.color, color)
    const identity = state.card.querySelector('.ytuc-identity')
    const nameRow = identity.querySelector('.ytuc-name-row')
    assert.equal(nameRow.children[0], state.title)
    assert.equal(nameRow.children.length, 1)
    assert.equal(state.card.querySelector('.ytuc-badge').style.color, color)
    assert.equal(identity.children[1].className, 'ytuc-handle')
    assert.equal(identity.children[2].className, 'ytuc-id')
    assert.equal(identity.parentElement.className, 'ytuc-header')
    assert.equal(state.card.querySelector('.ytuc-badge-section').parentElement, state.card)
    assert.equal(state.card.querySelector('.ytuc-badge-heading'), null)
  }
})

test('YouTube author cards: highlighted owner names and verified badges never copy dark chip ink onto the card', () => {
  const env = boot()
  const app = env.document.body.appendChild(new env.Element('yt-live-chat-app'))
  const message = env.message('@BlueSR', 'CHAT', 'owner')
  message.chip.setAttribute('is-highlighted', '')
  message.author.style.color = 'rgb(15, 15, 15)'
  const verified = message.author.appendChild(new env.Element('yt-live-chat-author-badge-renderer'))
  verified.setAttribute('type', 'verified')
  verified.setAttribute('aria-label', '確認済み')
  verified.style.color = 'rgb(15, 15, 15)'
  verified.appendChild(new env.Element('svg')).appendChild(new env.Element('path'))
  app.appendChild(message.line)
  const snapshot = env.api.authorSnapshot(env.api.readMessage(message.line))
  const state = env.api.showAuthorCard(snapshot, message.author)
  assert.equal(state.title.style.color, 'var(--yt-live-chat-owner-color, #ffd600)')
  const badges = state.card.querySelectorAll('.ytuc-badge')
  assert.equal(badges[0].style.color, undefined)
  assert.ok(badges[0].querySelector('svg'))
  assert.equal(badges[1].textContent, 'Broadcaster')
  assert.equal(badges[1].style.color, 'var(--yt-live-chat-owner-color, #ffd600)')
  assert.equal(message.author.style.color, 'rgb(15, 15, 15)')
})

test('YouTube filtered messages: highlighted names use role colors without copying dark chip ink', () => {
  for (const [role, expected] of [
    ['owner', 'var(--yt-live-chat-owner-color, #ffd600)'],
    ['moderator', 'var(--yt-live-chat-moderator-color, #5e84f1)'],
    ['', ''],
  ]) {
    const env = boot()
    const history = env.api.getHistory('channel:@host')
    history.settings.users = ['@example']
    const message = env.message('@example', 'hello', role, 'highlighted-message')
    message.chip.setAttribute('is-highlighted', '')
    message.author.style.color = 'rgb(15, 15, 15)'
    assert.equal(env.api.captureLine(message.line, history), true)
    const author = history.messages[0].view.querySelector('strong')
    assert.equal(author.textContent, '@example')
    assert.equal(author.style.color, expected)
    assert.equal(message.author.style.color, 'rgb(15, 15, 15)')
  }
  const env = boot()
  const history = env.api.getHistory('channel:@host')
  const message = env.message('@mod', 'hello', 'moderator', 'normal-message')
  message.author.style.color = 'rgb(62, 166, 255)'
  env.api.captureLine(message.line, history)
  assert.equal(history.messages[0].view.querySelector('strong').style.color, 'rgb(62, 166, 255)')
})

test('YouTube filter mode: close existing cards and ignore underlying native authors and menus', () => {
  const env = boot()
  const app = env.document.body.appendChild(new env.Element('yt-live-chat-app'))
  const opener = app.appendChild(new env.Element('button'))
  env.api.showAuthorCard({ user: '@alice', name: '@alice', channelId: '' }, opener)
  assert.ok(env.api.getAuthorCard())
  const state = { history: env.api.getHistory('channel:@host'), panel: new env.Element(), host: new env.Element(),
    button: new env.Element(), scroller: new env.Element(), sourceAriaHidden: null,
    list: new env.Element(), empty: {}, count: {}, latest: {} }
  env.api.setMounted(state)
  env.api.setEnabled(state, true)
  assert.equal(env.api.getAuthorCard(), null)
  assert.equal(env.api.showAuthorCard({ user: '@alice', name: '@alice', channelId: channelA }, opener), undefined)
  assert.equal(env.profileCalls.length, 0)
  const popup = app.appendChild(new env.Element('tp-yt-iron-dropdown'))
  let blocked = false
  env.api.guardMenuDismissal({ type: 'click', target: state.panel, preventDefault() {}, stopImmediatePropagation() { blocked = true } })
  assert.equal(blocked, false)
  assert.equal(popup.hidden, false)
  env.api.setMounted(null)
})

test('YouTube filter and SC names: open above the panel, dismiss without click-through and close on mode changes', () => {
  for (const supportOnly of [false, true]) {
    const env = boot()
    const app = env.document.body.appendChild(new env.Element('yt-live-chat-app'))
    const history = env.api.getHistory('channel:@host')
    const state = { history, panel: app.appendChild(new env.Element()), host: new env.Element(),
      button: new env.Element(), scroller: new env.Element(), sourceAriaHidden: null,
      list: new env.Element(), empty: {}, count: {}, latest: {} }
    state.panel.showPopover = () => {}
    state.panel.hidePopover = () => {}
    const entry = supportOnly ? superChatMessage(env, '@donor', 'thanks', 'NT$30')
      : env.message('@moderator', 'hello', 'moderator', 'filtered')
    entry.line.data = { authorExternalChannelId: channelA }
    if (supportOnly) entry.author.style.color = 'rgb(0, 0, 0)'
    env.api.captureLine(entry.line, history)
    env.api.setMounted(state)
    env.api.setEnabled(state, true, supportOnly)
    state.panel.appendChild(history.messages[0].view)
    const author = history.messages[0].view.querySelector('.ytcf-author')
    let opened = 0, closed = 0
    env.Element.prototype.showPopover = function () { opened++; assert.equal(this.parentElement, app) }
    env.Element.prototype.hidePopover = () => { closed++ }
    author.listeners.get('click')({ preventDefault() {}, stopPropagation() {} })
    assert.equal(opened, 1)
    const card = env.api.getAuthorCard()
    assert.equal(card.getAttribute('popover'), 'manual')
    assert.equal(card.querySelector('.ytuc-id').textContent, channelA)
    if (supportOnly) assert.notEqual(card.querySelector('.ytuc-name').style.color, 'rgb(0, 0, 0)')
    let blocked = false
    env.api.guardMenuDismissal({ type: 'click', target: card.querySelector('.ytuc-name'),
      preventDefault() {}, stopImmediatePropagation() { blocked = true } })
    assert.equal(blocked, false)
    env.api.guardMenuDismissal({ type: 'click', target: author,
      preventDefault() {}, stopImmediatePropagation() { blocked = true } })
    assert.equal(blocked, true)
    assert.equal(closed, 1)
    assert.equal(env.api.getAuthorCard(), null)
    for (const key of ['Enter', ' ']) {
      author.listeners.get('keydown')({ key, preventDefault() {}, stopPropagation() {} })
      assert.ok(env.api.getAuthorCard())
      env.document.listeners.get('keydown')({ key: 'Escape', preventDefault() {}, stopImmediatePropagation() {} })
      assert.equal(env.document.activeElement, author)
    }
    author.listeners.get('click')({ preventDefault() {}, stopPropagation() {} })
    env.api.setEnabled(state, false)
    assert.equal(env.api.getAuthorCard(), null)
  }
})

test('YouTube archived names: restored filter and SC records open cards without stale native commands', () => {
  for (const supportOnly of [false, true]) {
    const env = boot()
    const app = env.document.body.appendChild(new env.Element('yt-live-chat-app'))
    const history = env.api.getHistory('channel:@host')
    const entry = supportOnly ? superChatMessage(env, '@donor', 'thanks', 'NT$30')
      : env.message('@moderator', 'hello', 'moderator', 'filtered')
    entry.line.data = { authorExternalChannelId: channelA,
      contextMenuEndpoint: { liveChatItemContextMenuEndpoint: { params: 'old-message' } } }
    if (supportOnly) entry.author.style.color = 'rgb(0, 0, 0)'
    env.api.captureLine(entry.line, history)
    const saved = JSON.parse(JSON.stringify(env.api.archiveRecord(history, history.messages[0])))
    const record = env.api.restoreRecord(saved)
    app.appendChild(record.view)
    const author = record.view.querySelector('.ytcf-author')
    assert.equal(author.getAttribute('tabindex'), '0')
    author.listeners.get('click')({ preventDefault() {}, stopPropagation() {} })
    assert.equal(env.api.getAuthorCard().querySelector('.ytuc-id').textContent, channelA)
    assert.equal(env.api.getAuthorCard().querySelector('.ytuc-name').textContent, entry.author.textContent)
    if (supportOnly) assert.notEqual(env.api.getAuthorCard().querySelector('.ytuc-name').style.color, 'rgb(0, 0, 0)')
    assert.equal(env.profileCalls.length, 1)
    assert.equal(env.menuCalls.length, 0)
    assert.equal(env.api.getAuthorCard().querySelector('.ytuc-actions').textContent.includes('此訊息沒有可用的操作。'), true)
  }
})

test('YouTube filter layer: use the browser top layer, track the chat bounds and release it on disable', () => {
  const env = boot()
  const panel = new env.Element()
  let opened = 0, closed = 0
  panel.showPopover = () => { opened++ }
  panel.hidePopover = () => { closed++ }
  const host = new env.Element()
  host.getBoundingClientRect = () => ({ left: 40, top: 80, width: 410, height: 500 })
  const state = { panel, host }
  env.api.setPanelLayer(state, true)
  assert.equal(opened, 1)
  assert.equal(panel.getAttribute('popover'), 'manual')
  assert.equal(panel.style.width, '410px')
  assert.equal(panel.style.top, '80px')
  host.getBoundingClientRect = () => ({ left: 50, top: 100, width: 300, height: 400 })
  env.api.positionFilterPanel(state)
  assert.equal(panel.style.left, '50px')
  assert.equal(panel.style.height, '400px')
  env.api.setPanelLayer(state, true)
  assert.equal(opened, 1)
  env.api.setPanelLayer(state, false)
  assert.equal(closed, 1)
  assert.equal(panel.style.position, '')
  assert.equal(panel.getAttribute('popover'), null)
})

test('YouTube filter layer: summaries can shrink the native scroller without shrinking the filter', () => {
  const env = boot()
  const renderer = new env.Element('yt-live-chat-renderer')
  renderer.getBoundingClientRect = () => ({ left: 20, top: 10, width: 330, bottom: 650, height: 640 })
  const input = renderer.appendChild(new env.Element())
  input.id = 'input-panel'
  input.getBoundingClientRect = () => ({ top: 590, height: 60 })
  const header = new env.Element()
  header.getBoundingClientRect = () => ({ bottom: 60 })
  const host = new env.Element()
  host.getBoundingClientRect = () => ({ left: 20, top: 60, width: 330, height: 530 })
  const state = { renderer, header, host, panel: new env.Element(), inTopLayer: true }
  env.api.positionFilterPanel(state)
  assert.equal(state.panel.style.top, '60px')
  assert.equal(state.panel.style.height, '530px')
  host.getBoundingClientRect = () => ({ left: 20, top: 60, width: 330, height: 200 })
  env.api.positionFilterPanel(state)
  assert.equal(state.panel.style.height, '530px')
  // Some native panels replace the input instead of keeping it visible.
  input.getBoundingClientRect = () => ({ top: 0, height: 0 })
  env.api.positionFilterPanel(state)
  assert.equal(state.panel.style.height, '590px')
})

test('YouTube author cards: shrink actual text widths to one line and restore sizes when the card widens', () => {
  const env = boot()
  let available = 120
  const text = (length) => {
    const node = new env.Element()
    Object.defineProperty(node, 'clientWidth', { get: () => available })
    Object.defineProperty(node, 'scrollWidth', { get: () => Math.ceil(length * parseFloat(node.style.fontSize) * 0.6) })
    return node
  }
  const state = { title: text(40), handle: text(30), id: text(24) }
  env.api.fitCardText(state)
  for (const node of Object.values(state)) assert.ok(node.scrollWidth <= node.clientWidth)
  assert.ok(parseFloat(state.title.style.fontSize) < 18)
  available = 600
  env.api.fitCardText(state)
  assert.equal(state.title.style.fontSize, '18px')
  assert.equal(state.handle.style.fontSize, '13px')
  assert.equal(state.id.style.fontSize, '12px')
})

test('YouTube user cards: exactly match chat bounds without an inset or width cap', () => {
  const env = boot()
  const app = env.document.body.appendChild(new env.Element('yt-live-chat-app'))
  const chat = app.appendChild(new env.Element('yt-live-chat-renderer'))
  chat.getBoundingClientRect = () => ({ left: 20.5, right: 720.75, top: 40, width: 700.25, height: 500 })
  const opener = chat.appendChild(new env.Element('button'))
  const state = env.api.showAuthorCard({ user: '@alice', name: '@alice', channelId: '' }, opener)
  assert.equal(state.card.style.left, '20.5px')
  assert.equal(state.card.style.width, '700.25px')
})

test('YouTube card actions: preserve native report service and block navigation items in every language', async () => {
  for (const labels of [['檢舉', '封鎖'], ['報告', 'ブロック'], ['Report', 'Block']]) {
    const blockEndpoint = { showLiveChatDialogEndpoint: { fixture: 'native-block' } }
    const items = [
      { menuServiceItemRenderer: { text: { simpleText: labels[0] }, serviceEndpoint: { fixtureReport: true } } },
      { menuNavigationItemRenderer: { text: { simpleText: labels[1] }, navigationEndpoint: blockEndpoint } },
    ]
    const env = boot({ nativeMenu: () => Promise.resolve({ data: { liveChatItemContextMenuSupportedRenderers: { menuRenderer: {
      items,
    } } } }) })
    const app = env.document.body.appendChild(new env.Element('yt-live-chat-app'))
    const opener = app.appendChild(new env.Element('button'))
    const state = env.api.showAuthorCard({ user: '@alice', name: '@alice', channelId: '',
      contextMenuEndpoint: { liveChatItemContextMenuEndpoint: { params: 'message' } } }, opener)
    await settle()
    const menu = state.menuHost.querySelector('ytd-menu-popup-renderer')
    assert.equal(menu.data.items.map(item => (item.menuServiceItemRenderer || item.menuNavigationItemRenderer).text.simpleText).join('|'), labels.join('|'))
    assert.equal(menu.data.items[1].menuNavigationItemRenderer.navigationEndpoint, blockEndpoint)
  }
})

test('YouTube user cards: outside click dismisses without click-through; native commands retain a connected event path', async () => {
  const env = boot({ nativeMenu: () => Promise.resolve(menuResult('sample')) })
  const app = env.document.body.appendChild(new env.Element('yt-live-chat-app'))
  const opener = app.appendChild(new env.Element('button'))
  const author = { user: '@alice', name: '@alice', channelId: '', contextMenuEndpoint: { liveChatItemContextMenuEndpoint: { params: 'sample' } } }
  const state = env.api.showAuthorCard(author, opener)
  let blocked = false
  env.api.guardMenuDismissal({ type: 'click', target: opener, preventDefault() {}, stopImmediatePropagation() { blocked = true } })
  assert.equal(blocked, true)
  assert.equal(env.api.getAuthorCard(), null)
  blocked = false
  env.api.guardMenuDismissal({ type: 'click', target: opener, preventDefault() {}, stopImmediatePropagation() { blocked = true } })
  assert.equal(blocked, false)
  assert.equal(state.card.isConnected, false)
  const next = env.api.showAuthorCard(author, opener)
  await settle()
  const native = next.menuHost.querySelector('ytd-menu-popup-renderer')
  env.listeners.get('yt-action')({ target: native, detail: { actionName: 'yt-close-popup-action' }, stopPropagation() {} })
  assert.equal(env.api.getAuthorCard(), null)
  assert.equal(next.card.hidden, true)
  assert.equal(native.isConnected, true)
  const retire = [...env.timers].find(([, timer]) => timer.delay === 30000)
  assert.ok(retire)
  retire[1].fn()
  assert.equal(native.isConnected, false)
})

test('YouTube user cards: Enter and Space open the author card; Escape returns focus to its opener', () => {
  const env = boot()
  const app = env.document.body.appendChild(new env.Element('yt-live-chat-app'))
  const message = env.message('@keyboard_user', 'hello')
  app.appendChild(message.line)
  const fire = key => env.document.listeners.get('keydown')({ key, target: message.author,
    preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} })
  fire('Enter')
  assert.ok(env.api.getAuthorCard())
  fire('Escape')
  assert.equal(env.api.getAuthorCard(), null)
  assert.equal(env.document.activeElement, message.author)
  fire(' ')
  assert.ok(env.api.getAuthorCard())
})


test('YouTube scopes: migrate legacy channel and @global lists into flat global settings', () => {
  const env = boot({ saved: JSON.stringify({
    '@global': { users: ['@g_user'], excludedUsers: ['@g_bad'] },
    'channel:@host': { users: ['@chosen'], moderators: false },
    'channel:@other': { users: ['@chosen', '@extra'], excludedUsers: ['@c_bad'] },
  }) })
  const first = env.api.getHistory('channel:@host')
  const second = env.api.getHistory('channel:@other')
  assert.equal(first.settings.users.join(','), '@g_user,@chosen,@extra')
  assert.equal(second.settings.users.join(','), '@g_user,@chosen,@extra')
  assert.equal(first.settings.excludedUsers.join(','), '@g_bad,@c_bad')
  assert.equal(first.settings.moderators, false)
  assert.equal(env.api.saveSettings(first), true)
  const saved = JSON.parse(env.storage.get('youtube-live-chat-tweaks-settings-v1'))
  assert.equal(saved['@global'], undefined)
  assert.equal(saved['channel:@host'], undefined)
  assert.equal(saved.users.join(','), '@g_user,@chosen,@extra')
  assert.equal(saved.excludedUsers.join(','), '@g_bad,@c_bad')
  assert.equal(saved.moderators, false)
  const fresh = boot({ saved: env.storage.get('youtube-live-chat-tweaks-settings-v1') })
  assert.equal(fresh.api.loadSettings('channel:@other').users.join(','), '@g_user,@chosen,@extra')
  assert.equal(fresh.api.loadSettings('channel:@other').moderators, false)
})

test('YouTube scopes: apply global targets in every channel and let exclusions override includes and roles', () => {
  const env = boot()
  const first = env.api.getHistory('channel:@host')
  const second = env.api.getHistory('channel:@other')
  first.settings = env.api.changeTargetUsers(first.settings, '@chosen', false, false)
  env.api.saveSettings(first)
  const a = env.message('@chosen', 'global in first')
  const b = env.message('@chosen', 'global in second')
  assert.equal(env.api.captureLine(a.line, first), true)
  assert.equal(env.api.captureLine(b.line, second), true)
  assert.equal(env.api.matchesFilter(second.messages[0], second.settings), true)
  second.settings = env.api.changeTargetUsers(second.settings, '@chosen', false, true)
  env.api.saveSettings(second)
  assert.equal(env.api.matchesFilter(first.messages[0], first.settings), false)
  assert.equal(env.api.matchesFilter(second.messages[0], second.settings), false)
  assert.equal(env.api.matchesFilter({ user: '@chosen', moderator: true, broadcaster: true }, first.settings), false)
  assert.equal(first.messages.length, 1)
})

test('YouTube scopes: global channel IDs keep matching renamed handles in different channels', () => {
  const env = boot()
  const first = env.api.getHistory('channel:@host')
  const second = env.api.getHistory('channel:@other')
  first.settings = env.api.changeTargetUsers(first.settings, channelA, false, false)
  env.api.saveSettings(first)
  const a = env.message('@old_handle', 'first stream')
  const b = env.message('@new_handle', 'second stream')
  a.line.data = b.line.data = { authorExternalChannelId: channelA }
  assert.equal(env.api.captureLine(a.line, first), true)
  assert.equal(env.api.captureLine(b.line, second), true)
  assert.equal(env.api.matchesFilter(second.messages[0], second.settings), true)
  first.settings = env.api.changeTargetUsers(first.settings, channelA, false, true)
  env.api.saveSettings(first)
  assert.equal(env.api.matchesFilter(first.messages[0], first.settings), false)
  assert.equal(env.api.matchesFilter(second.messages[0], second.settings), false)
})

test('YouTube scopes: sync global edits across stored histories and keep settings for the page when storage is blocked', () => {
  const env = boot()
  const first = env.api.getHistory('channel:@host')
  const second = env.api.getHistory('channel:@other')
  env.storage.set('youtube-live-chat-tweaks-settings-v1', JSON.stringify({ users: ['@chosen'], excludedUsers: ['@chosen'] }))
  env.listeners.get('storage')({ key: 'youtube-live-chat-tweaks-settings-v1' })
  assert.equal(first.settings.users.join(','), '@chosen')
  assert.equal(second.settings.excludedUsers.join(','), '@chosen')
  env.storage.delete('youtube-live-chat-tweaks-settings-v1')
  env.listeners.get('storage')({ key: null })
  assert.equal(first.settings.users.length, 0)
  assert.equal(second.settings.excludedUsers.length, 0)
  const blocked = boot({ blocked: true })
  const history = blocked.api.getHistory('channel:@host')
  history.settings = blocked.api.changeTargetUsers(history.settings, '@chosen', false, false)
  assert.equal(blocked.api.saveSettings(history), false)
  assert.equal(blocked.api.getHistory('channel:@other').settings.users.join(','), '@chosen')
})

test('YouTube SC search: keeps exact chronological DOM order when an existing row moves ahead of later rows', () => {
  const env = boot()
  const app = env.document.body.appendChild(new env.Element('yt-live-chat-app'))
  const history = env.api.getHistory('video:search-reorder')
  history.enabled = true
  history.supportOnly = true
  history.supportSearch = 'needle'
  for (const [id, createdAt] of [['a', 100], ['c', 200], ['b', 300], ['d', 400]]) {
    env.api.captureLine(superChatMessage(env, '@donor', `needle ${id}`, 'NT$150', id).line, history)
    history.ids.get(id).createdAt = createdAt
  }
  const state = {
    history,
    list: app.appendChild(new env.Element('div')),
    empty: new env.Element('div'),
    count: new env.Element('span'),
    latest: new env.Element('button'),
  }
  env.api.renderMessages(state)
  assert.deepEqual(
    state.list.children.map(node => node),
    ['a', 'c', 'b', 'd'].map(id => history.ids.get(id).view)
  )
  // Resolve an earlier creation time for `b` while `d` stays last.
  history.ids.get('b').createdAt = 150
  env.api.renderMessages(state)
  assert.deepEqual(
    state.list.children.map(node => node),
    ['a', 'b', 'c', 'd'].map(id => history.ids.get(id).view)
  )
})

test('YouTube chat sanitization: strips unsafe avatar and badge URLs, encodes card links and allows avif archive images', async () => {
  const database = fakeIndexedDB()
  const env = boot({ database })
  const app = env.document.body.appendChild(new env.Element('yt-live-chat-app'))
  const msg = env.message('@sanitize_user', 'hi')
  const photo = msg.line.appendChild(new env.Element('div'))
  photo.id = 'author-photo'
  const avatarImg = photo.appendChild(new env.Element('img'))
  avatarImg.setAttribute('src', 'javascript:alert(1)')
  const badBadge = msg.chip.appendChild(new env.Element('yt-live-chat-author-badge-renderer'))
  badBadge.setAttribute('aria-label', 'bad')
  const badBadgeImg = badBadge.appendChild(new env.Element('img'))
  badBadgeImg.setAttribute('src', 'javascript:alert(2)')
  badBadgeImg.setAttribute('srcset', 'javascript:alert(3) 2x')

  const read = env.api.readMessage(msg.line)
  assert.equal(read.avatar, '')
  const history = env.api.getHistory('channel:@sanitize')
  await history.restorePromise
  history.settings.users = ['@sanitize_user']
  assert.equal(env.api.captureLine(msg.line, history), true)
  const record = history.messages[0]
  assert.equal(record.view.querySelector('.ytcf-avatar'), null)

  env.api.showAuthorCard({
    user: '@bad/user?x=1',
    name: 'Test',
    channelId: 'UC123/../../evil?q=1',
    avatar: 'javascript:alert(4)',
    badges: [{ label: 'bad', visual: badBadgeImg }],
  }, msg.author)
  const card = env.api.getAuthorCard()
  assert.equal(card.querySelector('.ytuc-photo').querySelector('img'), null)
  const badgeOut = card.querySelector('.ytuc-badge').querySelector('img')
  assert.equal(badgeOut.getAttribute('src'), null)
  assert.equal(badgeOut.getAttribute('srcset'), null)
  assert.equal(card.querySelector('.ytuc-name').href, 'https://www.youtube.com/channel/UC123%2F..%2F..%2Fevil%3Fq%3D1')

  env.api.showAuthorCard({ user: '@alice/../hack?x=1', name: 'Alice', channelId: '', avatar: '' }, msg.author)
  assert.equal(env.api.getAuthorCard().querySelector('.ytuc-name').href, 'https://www.youtube.com/@alice%2F..%2Fhack%3Fx%3D1')

  const avifImg = env.api.restoreTree({ tag: 'img', attributes: [['src', 'data:image/avif;base64,AAAA']] })
  assert.equal(avifImg.getAttribute('src'), 'data:image/avif;base64,AAAA')

  // Evicting an LRU channel flushes pending saveQueue entries to IndexedDB.
  const lru1 = env.api.getHistory('channel:@lru1')
  await lru1.restorePromise
  const sc = superChatMessage(env, '@donor', 'save on evict', 'NT$150', 'lru-evict-sc')
  env.api.captureLine(sc.line, lru1)
  for (let i = 2; i <= 6; i++) env.api.getHistory(`channel:@lru${i}`)
  await new Promise(resolve => setTimeout(resolve, 20))
  const reloaded = boot({ database })
  const restored = reloaded.api.getHistory('channel:@lru1')
  await restored.restorePromise
  assert.ok(restored.ids.has('lru-evict-sc'))
})

test('YouTube target list: displays name, @handle, and UCID, persists metadata, searches all fields, and supports URL/@handle/UCID input', async () => {
  const sharedStorage = new Map()
  const fetchByProfile = url => {
    const endpoint = String(url)
    return (_, options) => {
      const body = JSON.parse(options.body)
      if (endpoint.includes('navigation/resolve_url')) {
        if (body.url === 'https://www.youtube.com/@bob') {
          return Promise.resolve({ ok: true, json: async () => ({
            endpoint: { browseEndpoint: { browseId: 'UC1111111111111111111111', canonicalBaseUrl: '/@BobReal' } },
          }) })
        }
        return Promise.resolve({ ok: true, json: async () => ({}) })
      }
      if (endpoint.includes('browse')) {
        const profilesById = {
          UCAbCdEfGhIjKlMnOpQrStUv: { title: 'Alice 的頻道', vanityChannelUrl: 'https://www.youtube.com/@AliceOfficial' },
          UC1111111111111111111111: { title: 'Bob Channel', vanityChannelUrl: 'https://www.youtube.com/@BobReal' },
        }
        const entry = profilesById[body.browseId]
        return Promise.resolve(entry ? { ok: true, json: async () => ({
          metadata: { channelMetadataRenderer: { externalId: body.browseId, ...entry } },
        }) } : { ok: false })
      }
      return Promise.resolve({ ok: false })
    }
  }
  const env = boot({
    storage: sharedStorage,
    fetchProfile: (url, options) => fetchByProfile(url)(url, options),
  })
  const { document, Element, api } = env
  assert.equal(api.normalizeAccount('https://www.youtube.com/@AliceOfficial'), '@aliceofficial')
  assert.equal(api.normalizeAccount('https://www.youtube.com/channel/UCAbCdEfGhIjKlMnOpQrStUv'), 'UCAbCdEfGhIjKlMnOpQrStUv')

  const header = document.body.appendChild(new Element('yt-live-chat-header-renderer'))
  header.appendChild(new Element('button')).id = 'live-chat-header-context-menu'
  const scroller = document.body.appendChild(new Element('div')).appendChild(new Element('div'))
  scroller.id = 'item-scroller'
  scroller.appendChild(new Element('div')).id = 'items'
  api.refresh()
  const state = api.mounted

  const usersInput = state.panel.querySelector('[name="users"]')
  const form = state.panel.querySelector('.ytcf-users')
  usersInput.value = 'UCAbCdEfGhIjKlMnOpQrStUv'
  form.listeners.get('submit')({ preventDefault() {} })
  await new Promise(resolve => setTimeout(resolve, 10))

  usersInput.value = 'https://www.youtube.com/@bob'
  form.listeners.get('submit')({ preventDefault() {} })
  await new Promise(resolve => setTimeout(resolve, 10))

  const rows = state.panel.querySelector('.ytcf-target-list').querySelectorAll('li')
  assert.equal(rows.length, 2)
  const bobRow = rows.find(row => row.dataset.targetUser === '@bob')
  const aliceRow = rows.find(row => row.dataset.targetUser === 'UCAbCdEfGhIjKlMnOpQrStUv')
  assert.ok(aliceRow && bobRow)
  assert.equal(aliceRow.querySelector('.ytcf-target-name').textContent, 'Alice 的頻道')
  assert.equal(aliceRow.querySelector('.ytcf-target-handle').textContent, '@AliceOfficial')
  assert.equal(aliceRow.querySelector('.ytcf-target-id').textContent, 'UCAbCdEfGhIjKlMnOpQrStUv')
  assert.equal(bobRow.querySelector('.ytcf-target-name').textContent, 'Bob Channel')
  assert.equal(bobRow.querySelector('.ytcf-target-handle').textContent, '@BobReal')
  assert.equal(bobRow.querySelector('.ytcf-target-id').textContent, 'UC1111111111111111111111')

  const storedProfiles = JSON.parse(sharedStorage.get(api.TARGET_PROFILES_KEY))
  assert.equal(storedProfiles.UCAbCdEfGhIjKlMnOpQrStUv.name, 'Alice 的頻道')
  assert.equal(storedProfiles['@bob'].channelId, 'UC1111111111111111111111')
  const flatSettings = JSON.parse(sharedStorage.get('youtube-live-chat-tweaks-settings-v1'))
  assert.deepEqual(flatSettings.users, ['UCAbCdEfGhIjKlMnOpQrStUv', '@bob'])

  // Reload in another session: cached metadata renders all three fields without network requests.
  const reloaded = boot({
    storage: sharedStorage,
    fetchProfile: () => { throw new Error('Cached target metadata should not refetch') },
  })
  const rHeader = reloaded.document.body.appendChild(new reloaded.Element('yt-live-chat-header-renderer'))
  rHeader.appendChild(new reloaded.Element('button')).id = 'live-chat-header-context-menu'
  const rScroller = reloaded.document.body.appendChild(new reloaded.Element('div')).appendChild(new reloaded.Element('div'))
  rScroller.id = 'item-scroller'
  rScroller.appendChild(new reloaded.Element('div')).id = 'items'
  reloaded.api.refresh()
  const rState = reloaded.api.mounted
  rState.panel.querySelector('.ytcf-target-summary').listeners.get('click')()
  const rRows = rState.panel.querySelector('.ytcf-target-list').querySelectorAll('li')
  assert.equal(rRows.length, 2)
  assert.equal(rRows.find(r => r.dataset.targetUser === '@bob').querySelector('.ytcf-target-id').textContent, 'UC1111111111111111111111')

  // Search filters across channel name, @handle, and UCID.
  const searchInput = rState.panel.querySelector('[name="search-users"]')
  for (const [query, expectedUser] of [
    ['Bob Chan', '@bob'],
    ['@AliceOfficial', 'UCAbCdEfGhIjKlMnOpQrStUv'],
    ['UC1111111111', '@bob'],
  ]) {
    searchInput.value = query
    searchInput.listeners.get('input')()
    const filtered = rState.panel.querySelector('.ytcf-target-list').querySelectorAll('li')
    assert.equal(filtered.length, 1)
    assert.equal(filtered[0].dataset.targetUser, expectedUser)
  }
  searchInput.value = ''
  searchInput.listeners.get('input')()
  rState.panel.querySelector('.ytcf-target-list').querySelectorAll('li')
    .find(r => r.dataset.targetUser === 'UCAbCdEfGhIjKlMnOpQrStUv')
    .querySelector('button').listeners.get('click')()
  const remaining = rState.panel.querySelector('.ytcf-target-list').querySelectorAll('li')
  assert.equal(remaining.length, 1)
  assert.equal(remaining[0].dataset.targetUser, '@bob')
})

test('YouTube target list: notes live/archived message metadata passively and displays offline fallbacks cleanly', async () => {
  const database = fakeIndexedDB()
  const seed = boot({ database })
  seed.location.href = 'https://www.youtube.com/watch?v=passive_vid'
  seed.api.getChannel()
  const seedHistory = seed.api.getHistory('channel:@passive_room')
  await seedHistory.restorePromise
  const archivedMsg = seed.message('@ArchivedHandle', 'old message', '', 'archived-passive-1')
  archivedMsg.line.data = { authorExternalChannelId: 'UC3333333333333333333333', authorName: { simpleText: '@ArchivedHandle' } }
  seedHistory.settings.users = ['@archivedhandle']
  assert.equal(seed.api.captureLine(archivedMsg.line, seedHistory), true)
  await seed.api.flushHistory(seedHistory)
  seedHistory.messages[0].profileName = '已存檔頻道'
  seedHistory.messages[0].profileHandle = '@ArchivedHandle'
  // Persist enriched archived record directly into IndexedDB.
  const db = await new Promise((resolve, reject) => {
    const req = database.open('youtube-live-chat-tweaks-archive-v1', 1)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  const tx = db.transaction('messages', 'readwrite')
  tx.objectStore('messages').put({
    ...seed.api.archiveRecord(seedHistory, seedHistory.messages[0]),
    profileName: '已存檔頻道',
    profileHandle: '@ArchivedHandle',
  })
  await new Promise(resolve => { tx.oncomplete = resolve })

  const env = boot({
    database,
    saved: JSON.stringify({ users: ['UC2222222222222222222222', '@archivedhandle', '@offline_handle', 'UC9999999999999999999999'] }),
    fetchProfile: () => Promise.resolve({ ok: false }),
  })
  const header = env.document.body.appendChild(new env.Element('yt-live-chat-header-renderer'))
  header.appendChild(new env.Element('button')).id = 'live-chat-header-context-menu'
  const scroller = env.document.body.appendChild(new env.Element('div')).appendChild(new env.Element('div'))
  scroller.id = 'item-scroller'
  scroller.appendChild(new env.Element('div')).id = 'items'
  env.location.href = 'https://www.youtube.com/watch?v=passive_vid'
  const owner = env.document.body.appendChild(new env.Element('div'))
  owner.id = 'owner'
  const ownerLink = owner.appendChild(new env.Element('a'))
  ownerLink.setAttribute('href', '/@passive_room')

  env.api.refresh()
  const state = env.api.mounted
  await state.history.restorePromise

  // Live message supplies channel name for a UCID target without extra network lookups.
  const callsBeforeLive = env.profileCalls.length
  const liveMsg = env.message('現場頻道名稱', 'live hi', '', 'live-passive-1')
  liveMsg.line.data = { authorExternalChannelId: 'UC2222222222222222222222', authorName: { simpleText: '現場頻道名稱' } }
  assert.equal(env.api.captureLine(liveMsg.line, state.history), true)
  assert.equal(env.profileCalls.length, callsBeforeLive)

  await Promise.allSettled(env.api.resolveMissingTargets(state))
  env.api.renderTargets(state)
  const rows = state.panel.querySelector('.ytcf-target-list').querySelectorAll('li')
  const byUser = new Map(rows.map(r => [r.dataset.targetUser, r]))

  assert.equal(byUser.get('UC2222222222222222222222').querySelector('.ytcf-target-name').textContent, '現場頻道名稱')
  assert.equal(byUser.get('UC2222222222222222222222').querySelector('.ytcf-target-handle').textContent, '@帳號未取得')
  assert.equal(byUser.get('UC2222222222222222222222').querySelector('.ytcf-target-id').textContent, 'UC2222222222222222222222')

  assert.equal(byUser.get('@archivedhandle').querySelector('.ytcf-target-name').textContent, '已存檔頻道')
  assert.equal(byUser.get('@archivedhandle').querySelector('.ytcf-target-handle').textContent, '@ArchivedHandle')
  assert.equal(byUser.get('@archivedhandle').querySelector('.ytcf-target-id').textContent, 'UC3333333333333333333333')

  assert.equal(byUser.get('@offline_handle').querySelector('.ytcf-target-name').textContent, '名稱未取得')
  assert.equal(byUser.get('@offline_handle').querySelector('.ytcf-target-handle').textContent, '@offline_handle')
  assert.equal(byUser.get('@offline_handle').querySelector('.ytcf-target-id').textContent, 'UCID 未取得')

  assert.equal(byUser.get('UC9999999999999999999999').querySelector('.ytcf-target-name').textContent, '名稱未取得')
  assert.equal(byUser.get('UC9999999999999999999999').querySelector('.ytcf-target-handle').textContent, '@帳號未取得')
  assert.equal(byUser.get('UC9999999999999999999999').querySelector('.ytcf-target-id').textContent, 'UC9999999999999999999999')
})

test('YouTube panel accessibility and restoreHistory yielding: explicit labels, search landmarks, error-only status role, and 50ms scheduler/timer yield', async () => {
  const database = fakeIndexedDB()
  const seed = boot({ database })
  seed.location.href = 'https://www.youtube.com/watch?v=yield_vid'
  const seedHistory = seed.api.getHistory(seed.api.getChannel())
  await seedHistory.restorePromise
  seedHistory.settings.users = ['@u']
  for (let i = 0; i < 4; i++) {
    const msg = seed.message('@u', `msg-${i}`, '', `y-${i}`)
    seed.api.captureLine(msg.line, seedHistory)
  }
  await seed.api.flushHistory(seedHistory)

  // Branch A: uses scheduler.yield when budget exceeded
  let nowA = 0
  let schedulerYields = 0
  const envA = boot({
    database,
    performance: { now: () => (nowA += 30) },
    scheduler: { yield: async () => { schedulerYields++ } },
  })
  const hA = envA.document.body.appendChild(new envA.Element('yt-live-chat-header-renderer'))
  hA.appendChild(new envA.Element('button')).id = 'live-chat-header-context-menu'
  const sA = envA.document.body.appendChild(new envA.Element('div')).appendChild(new envA.Element('div'))
  sA.id = 'item-scroller'
  sA.appendChild(new envA.Element('div')).id = 'items'
  envA.location.href = 'https://www.youtube.com/watch?v=yield_vid'
  envA.api.refresh()
  const panel = envA.api.mounted.panel

  // Verify forms/landmarks & error-only role="status"
  for (const [labelText, inputId] of [
    ['Broadcaster', 'ytcf-role-broadcaster'],
    ['Moderator', 'ytcf-role-moderators'],
    ['Verified', 'ytcf-role-verified'],
    ['新增帳號', 'ytcf-input-users'],
    ['搜尋帳號', 'ytcf-input-search-users'],
    ['搜尋 SC／會員紀錄', 'ytcf-input-search-support'],
  ]) {
    const label = panel.querySelectorAll('label').find(node => node.textContent === labelText)
    assert.ok(label, `missing label ${labelText}`)
    assert.equal(label.getAttribute('for'), inputId)
    assert.equal(panel.querySelector(`#${inputId}`)?.tagName, 'input')
  }
  assert.equal(panel.querySelectorAll('search').length, 2)
  const historyStatus = panel.querySelector('.ytcf-history-status')
  assert.equal(historyStatus.getAttribute('role'), null)

  await envA.api.mounted.history.restorePromise
  assert.ok(schedulerYields > 0, 'restoreHistory should yield via scheduler.yield past 50ms')
  assert.equal(envA.api.mounted.history.messages.length, 4)

  // Branch B: falls back to setTimeout(0) when scheduler is absent, and sets role="status" on IndexedDB error
  let nowB = 0
  const envB = boot({
    database,
    performance: { now: () => (nowB += 30) },
  })
  const hB = envB.document.body.appendChild(new envB.Element('yt-live-chat-header-renderer'))
  hB.appendChild(new envB.Element('button')).id = 'live-chat-header-context-menu'
  const sB = envB.document.body.appendChild(new envB.Element('div')).appendChild(new envB.Element('div'))
  sB.id = 'item-scroller'
  sB.appendChild(new envB.Element('div')).id = 'items'
  envB.location.href = 'https://www.youtube.com/watch?v=yield_vid'
  envB.api.refresh()
  let flushedFallbacks = 0
  for (let step = 0; step < 20; step++) {
    await new Promise(resolve => setTimeout(resolve, 5))
    const zeroTimers = [...envB.timers.entries()].filter(([, timer]) => timer.delay === 0)
    if (!zeroTimers.length) {
      if (flushedFallbacks > 0) break
      continue
    }
    for (const [id, timer] of zeroTimers) {
      envB.timers.delete(id)
      flushedFallbacks++
      timer.fn()
    }
  }
  await envB.api.mounted.history.restorePromise
  assert.ok(flushedFallbacks > 0, 'restoreHistory should fall back to setTimeout(0)')
  assert.equal(envB.api.mounted.history.messages.length, 4)

  const envErr = boot({
    database: { open() { throw new Error('IDB blocked') } },
  })
  const hErr = envErr.document.body.appendChild(new envErr.Element('yt-live-chat-header-renderer'))
  hErr.appendChild(new envErr.Element('button')).id = 'live-chat-header-context-menu'
  const sErr = envErr.document.body.appendChild(new envErr.Element('div')).appendChild(new envErr.Element('div'))
  sErr.id = 'item-scroller'
  sErr.appendChild(new envErr.Element('div')).id = 'items'
  envErr.api.refresh()
  await envErr.api.mounted.history.restorePromise
  assert.equal(envErr.api.mounted.panel.querySelector('.ytcf-history-status').getAttribute('role'), 'status')
})

test('YouTube SC type & color filters: default checked state, Chinese labels without counts, superchat parent indeterminate selection, and gift redemption ignore', () => {
  const env = boot({ trustedTypes: true })
  const header = env.document.body.appendChild(new env.Element('yt-live-chat-header-renderer'))
  header.appendChild(new env.Element('button')).id = 'live-chat-header-context-menu'
  const scroller = env.document.body.appendChild(new env.Element('div')).appendChild(new env.Element('div'))
  scroller.id = 'item-scroller'
  scroller.appendChild(new env.Element('div')).id = 'items'
  env.api.refresh()
  const state = env.api.mounted
  const { history, panel } = state

  // 1. Seed events: membership(1), milestone(1), membershipGift(2), gift redemptions (ignored), 7 SC colors
  env.api.captureLine(membershipMessage(env, { id: 'm-1', subtext: 'Welcome!' }).line, history)
  env.api.captureLine(membershipMessage(env, { id: 'ms-1', primary: 'Member for 6 months', text: 'yay' }).line, history)
  const giftA = membershipMessage(env, { tag: 'ytd-sponsorships-live-chat-gift-purchase-announcement-renderer', id: 'g-1' })
  giftA.author.textContent = '@donor99'
  giftA.line.data = { primaryText: { simpleText: '@donor99 gifted 10 memberships' } }
  const giftB = membershipMessage(env, { tag: 'ytd-sponsorships-live-chat-gift-purchase-announcement-renderer', id: 'g-2' })
  giftB.line.data = { primaryText: { simpleText: '送出了 5 個會籍' } }
  env.api.captureLine(giftA.line, history)
  env.api.captureLine(giftB.line, history)
  const rcpt1 = membershipMessage(env, { tag: 'ytd-sponsorships-live-chat-gift-redemption-announcement-renderer', id: 'r-1', text: 'received' })
  const rcpt2 = membershipMessage(env, { tag: 'yt-live-chat-sponsorships-gift-redemption-announcement-renderer', id: 'r-2' })
  rcpt2.line.data = { authorName: { simpleText: '@rcpt2' }, message: { simpleText: 'Received a gift from @donor' } }
  assert.equal(env.api.captureLine(rcpt1.line, history), false)
  assert.equal(env.api.captureLine(rcpt2.line, history), false)

  const tiers = [
    ['blue', '1565c0', '1e88e5', '藍色'],
    ['cyan', '00b8d4', '00e5ff', '淺藍'],
    ['green', '00bfa5', '1de9b6', '綠色'],
    ['yellow', 'ffb300', 'ffca28', '黃色'],
    ['orange', 'e65100', 'f57c00', '橙色'],
    ['magenta', 'c2185b', 'e91e63', '洋紅'],
    ['red', 'd00000', 'e62117', '紅色'],
  ]
  for (const [key, headerHex, bodyHex] of tiers) {
    const paid = superChatMessage(env, '@donor', `msg-${key}`, 'NT$150', `sc-${key}`)
    paid.line.data = { headerBackgroundColor: parseInt(`ff${headerHex}`, 16), bodyBackgroundColor: parseInt(`ff${bodyHex}`, 16) }
    env.api.captureLine(paid.line, history)
  }

  // Open SC mode and check default UI state with Chinese labels
  env.api.setEnabled(state, true, true)
  const scSearch = panel.querySelector('.ytcf-sc-search')
  const fieldset = panel.querySelector('.ytcf-sc-filters')
  assert.equal(scSearch.hidden, false)
  assert.equal(fieldset.tagName, 'fieldset')
  assert.equal(fieldset.querySelector('legend')?.textContent, '篩選事件類型與金額顏色')

  const typeBox = type => panel.querySelector(`[data-sc-type="${type}"]`)
  const colorBox = key => panel.querySelector(`[data-sc-color="${key}"]`)
  const labelFor = input => panel.querySelectorAll('label').find(l => l.getAttribute('for') === input.getAttribute('id'))

  assert.equal(typeBox('giftRecipients'), null)
  assert.equal(panel.querySelectorAll('.ytcf-sc-count').length, 0)
  assert.equal(labelFor(typeBox('membership')).textContent, '會員加入')
  assert.equal(labelFor(typeBox('milestone')).textContent, '會員里程碑')
  assert.equal(labelFor(typeBox('membershipGift')).textContent, '會員贈禮')
  assert.equal(labelFor(typeBox('gift')).textContent, '禮物')
  assert.equal(typeBox('gift').checked, true)
  assert.equal(labelFor(typeBox('superchat')).textContent, '超級留言')
  for (const [key, , , colorLabel] of tiers) {
    const input = colorBox(key)
    const label = labelFor(input)
    assert.equal(input.checked, true)
    assert.equal(label.getAttribute('title'), `超級留言 ${colorLabel}`)
    const swatch = label.querySelector('.ytcf-sc-swatch')
    assert.ok(swatch)
    assert.equal(swatch.getAttribute('aria-hidden'), 'true')
    assert.equal(swatch.getAttribute('style'), null, 'swatch avoids inline style attributes for strict CSP')
    assert.ok(!/[()]/.test(label.textContent), `color label ${label.textContent} omits parenthesized counts`)
    assert.equal(label.textContent, colorLabel)
  }
  assert.equal(typeBox('superchat').checked, true)
  assert.equal(typeBox('superchat').indeterminate, false)
  assert.equal(state.count.textContent, '11 則')

  // Uncheck membership
  typeBox('membership').checked = false
  typeBox('membership').listeners.get('change')()
  assert.equal(state.count.textContent, '10 則')
  assert.equal(labelFor(typeBox('membership')).textContent, '會員加入')

  // Uncheck one color -> superchat parent becomes indeterminate (checked=false, indeterminate=true)
  colorBox('blue').checked = false
  colorBox('blue').listeners.get('change')()
  assert.equal(typeBox('superchat').checked, false)
  assert.equal(typeBox('superchat').indeterminate, true)
  assert.equal(state.count.textContent, '9 則')

  // Click superchat while indeterminate -> checks all 7 colors again
  typeBox('superchat').checked = true
  typeBox('superchat').listeners.get('change')()
  assert.equal(typeBox('superchat').indeterminate, false)
  assert.equal(colorBox('blue').checked, true)
  assert.equal(state.count.textContent, '10 則')

  // Click superchat to uncheck all 7 colors -> 1 more click on red isolates red SC cleanly
  typeBox('superchat').checked = false
  typeBox('superchat').listeners.get('change')()
  for (const [key] of tiers) assert.equal(colorBox(key).checked, false)
  assert.equal(state.count.textContent, '3 則') // milestone(1) + membershipGift(2)

  colorBox('red').checked = true
  colorBox('red').listeners.get('change')()
  assert.equal(typeBox('superchat').checked, false)
  assert.equal(typeBox('superchat').indeterminate, true)
  assert.equal(state.count.textContent, '4 則')
  assert.ok(state.list.children.some(row => row.textContent.includes('msg-red')))
  assert.ok(!state.list.children.some(row => row.textContent.includes('msg-blue')))

  // Switching to target-user filter hides SC filters and never leaks SC filter exclusions into target chat
  history.settings.users = ['@donor']
  env.api.setEnabled(state, true, false)
  assert.equal(scSearch.hidden, true)
  assert.equal(state.list.children.filter(row => row.textContent.includes('msg-')).length, 7)
  // Switching back to SC preserves selections
  env.api.setEnabled(state, true, true)
  assert.equal(scSearch.hidden, false)
  assert.equal(state.count.textContent, '4 則')
  assert.equal(colorBox('blue').checked, false)
  assert.equal(colorBox('red').checked, true)
})

test('YouTube SC type & color filters: persist selections across reloads, sync tabs, classify Super Stickers lazily, and fall back when corrupt or blocked', async () => {
  const database = fakeIndexedDB()
  const sharedStorage = new Map()
  const mountChat = env => {
    const header = env.document.body.appendChild(new env.Element('yt-live-chat-header-renderer'))
    header.appendChild(new env.Element('button')).id = 'live-chat-header-context-menu'
    const scroller = env.document.body.appendChild(new env.Element('div')).appendChild(new env.Element('div'))
    scroller.id = 'item-scroller'
    scroller.appendChild(new env.Element('div')).id = 'items'
    env.location.href = 'https://www.youtube.com/live_chat?v=sc-filter-persist'
    const history = env.api.getHistory(env.api.getChannel())
    return history.restorePromise.then(() => {
      env.api.refresh()
      return env.api.mounted
    })
  }

  const seed = boot({ database, storage: sharedStorage, trustedTypes: true })
  seed.location.href = 'https://www.youtube.com/live_chat?v=sc-filter-persist'
  const seedHistory = seed.api.getHistory(seed.api.getChannel())
  await seedHistory.restorePromise

  // Super Sticker (#00bfa5 body -> green, not cyan!)
  seed.api.captureLine(superStickerMessage(seed, { id: 'st-green' }).line, seedHistory)
  const orangeSc = superChatMessage(seed, '@donor', 'orange needle', 'NT$750', 'sc-orange')
  orangeSc.line.data = { headerBackgroundColor: 0xffe65100, bodyBackgroundColor: 0xfff57c00 }
  seed.api.captureLine(orangeSc.line, seedHistory)
  const redSc = superChatMessage(seed, '@donor', 'red rose', 'NT$3,000', 'sc-red')
  redSc.line.data = { headerBackgroundColor: 0xffd00000, bodyBackgroundColor: 0xffe62117 }
  seed.api.captureLine(redSc.line, seedHistory)
  const member = membershipMessage(seed, { id: 'm-saved', subtext: 'Welcome!' })
  const milestone = membershipMessage(seed, { id: 'ms-saved', primary: 'Member for 6 months', text: 'yay' })
  const gift = membershipMessage(seed, { tag: 'ytd-sponsorships-live-chat-gift-purchase-announcement-renderer', id: 'g-saved' })
  gift.line.data = { primaryText: { simpleText: 'Gifted 3 memberships' } }
  seed.api.captureLine(member.line, seedHistory)
  seed.api.captureLine(milestone.line, seedHistory)
  seed.api.captureLine(gift.line, seedHistory)
  await seed.api.flushHistory(seedHistory)

  // Save partial filter via UI checkboxes (uncheck membership/milestone and all colors except magenta/red)
  seed.api.refresh()
  const seedHeader = seed.document.body.appendChild(new seed.Element('yt-live-chat-header-renderer'))
  seedHeader.appendChild(new seed.Element('button')).id = 'live-chat-header-context-menu'
  const seedScroller = seed.document.body.appendChild(new seed.Element('div')).appendChild(new seed.Element('div'))
  seedScroller.id = 'item-scroller'
  seedScroller.appendChild(new seed.Element('div')).id = 'items'
  seed.api.refresh()
  const seedState = seed.api.mounted
  seed.api.setEnabled(seedState, true, true)
  const seedType = type => seedState.panel.querySelector(`[data-sc-type="${type}"]`)
  const seedColor = key => seedState.panel.querySelector(`[data-sc-color="${key}"]`)
  seedType('membership').checked = false
  seedType('membership').listeners.get('change')()
  seedType('milestone').checked = false
  seedType('milestone').listeners.get('change')()
  for (const key of ['blue', 'cyan', 'green', 'yellow', 'orange']) {
    seedColor(key).checked = false
    seedColor(key).listeners.get('change')()
  }
  assert.equal(seedState.count.textContent, '2 則') // red SC + membershipGift
  assert.equal(sharedStorage.get('youtube-live-chat-tweaks-settings-v1'), undefined, 'SC filter stays separate from target-user settings')
  assert.ok(sharedStorage.get(seed.api.SUPPORT_FILTER_KEY))

  // Simulate pre-existing IndexedDB records lacking scColor plus a legacy giftRecipients item from 0.8.11
  let template
  for (const [key, item] of database.records) {
    const legacy = { ...item }
    delete legacy.scColor
    delete legacy.giftCount
    database.records.set(key, legacy)
    template = template || legacy
  }
  database.records.set(`${template.scope}|r-legacy`, {
    ...template, storageId: 'r-legacy', id: 'r-legacy', supportEvent: 'giftRecipients', superChat: false,
  })

  // Fresh boot (simulates reload): restores previous selections, classifies archived trees lazily, drops legacy giftRecipients
  const fresh = boot({ database, storage: sharedStorage, trustedTypes: true })
  const state = await mountChat(fresh)
  const restored = state.history

  // Verify lazy tree color classification drops legacy giftRecipients and avoids hydrating views before opening
  assert.equal(restored.messages.length, 6)
  assert.equal(fresh.api.getRecordColorTier(restored.messages[0]), 'green')
  assert.equal(fresh.api.getRecordColorTier(restored.messages[1]), 'orange')
  assert.equal(fresh.api.matchesSupportFilter(restored.messages[0], { colors: { green: true, cyan: false } }), true)
  assert.equal(fresh.api.matchesSupportFilter(restored.messages[0], { colors: { green: false, cyan: true } }), false)
  assert.equal(restored.messages.every(r => r._hasView === false), true)

  fresh.api.setEnabled(state, true, true)
  const colorBox = key => state.panel.querySelector(`[data-sc-color="${key}"]`)
  const typeBox = type => state.panel.querySelector(`[data-sc-type="${type}"]`)
  assert.equal(typeBox('membership').checked, false)
  assert.equal(typeBox('milestone').checked, false)
  assert.equal(typeBox('membershipGift').checked, true)
  assert.equal(typeBox('gift').checked, true)
  assert.equal(typeBox('superchat').checked, false)
  assert.equal(typeBox('superchat').indeterminate, true)
  assert.equal(colorBox('blue').checked, false)
  assert.equal(colorBox('green').checked, false)
  assert.equal(colorBox('orange').checked, false)
  assert.equal(colorBox('magenta').checked, true)
  assert.equal(colorBox('red').checked, true)
  assert.equal(state.count.textContent, '2 則')

  // Enable orange -> updates persisted state & search matches orange needle, excludes green sticker
  colorBox('orange').checked = true
  colorBox('orange').listeners.get('change')()
  assert.equal(state.count.textContent, '3 則')
  state.supportSearch.value = '拍手'
  state.supportSearch.listeners.get('input')()
  assert.equal(state.count.textContent, '0 則符合')
  assert.equal(state.empty.hidden, false)
  state.supportSearch.value = 'needle'
  state.supportSearch.listeners.get('input')()
  assert.equal(state.count.textContent, '1 則符合')

  // Locate re-enables green cleanly AND persists it across subsequent reloads
  state.list.clientHeight = 200
  state.list.scrollTop = 0
  assert.equal(fresh.api.locateSupportRecord(state, 'st-green'), true)
  assert.equal(colorBox('green').checked, true)
  assert.equal(state.count.textContent, '4 則')
  assert.equal(JSON.parse(sharedStorage.get(fresh.api.SUPPORT_FILTER_KEY)).colors.green, true)

  // Cross-tab storage sync updates another open tab immediately
  const tabB = boot({ database, storage: sharedStorage, trustedTypes: true })
  const stateB = await mountChat(tabB)
  tabB.api.setEnabled(stateB, true, true)
  assert.equal(stateB.count.textContent, '4 則')
  typeBox('membership').checked = true
  typeBox('membership').listeners.get('change')()
  tabB.listeners.get('storage')({ key: tabB.api.SUPPORT_FILTER_KEY })
  assert.equal(stateB.panel.querySelector('[data-sc-type="membership"]').checked, true)
  assert.equal(stateB.count.textContent, '5 則')

  // Corrupt JSON in localStorage falls back cleanly to all checked
  sharedStorage.set(fresh.api.SUPPORT_FILTER_KEY, '{broken-json')
  const corruptEnv = boot({ storage: sharedStorage })
  assert.deepEqual(JSON.parse(JSON.stringify(corruptEnv.api.loadSupportFilter())), {
    membership: true,
    milestone: true,
    membershipGift: true,
    gift: true,
    colors: { blue: true, cyan: true, green: true, yellow: true, orange: true, magenta: true, red: true },
  })

  // Blocked localStorage retains support filter in-memory across channels on the same page
  const blockedEnv = boot({ blocked: true, trustedTypes: true })
  const blockedState = await mountChat(blockedEnv)
  blockedEnv.api.setEnabled(blockedState, true, true)
  const blockedGift = blockedState.panel.querySelector('[data-sc-type="membershipGift"]')
  blockedGift.checked = false
  blockedGift.listeners.get('change')()
  blockedEnv.location.href = 'https://www.youtube.com/live_chat?v=another-video'
  const secondHistory = blockedEnv.api.getHistory(blockedEnv.api.getChannel())
  await secondHistory.restorePromise
  assert.equal(secondHistory.supportFilter.membershipGift, false)
})

test('YouTube live gifts: capture v2/v1 gift events, normalize protocol-relative images, deduplicate late loads, persist, search, and filter', async () => {
  const database = fakeIndexedDB()
  const sharedStorage = new Map()
  // Legacy saved supportFilter missing `gift` must default `gift` to true.
  sharedStorage.set('youtube-live-chat-tweaks-support-filter-v1', JSON.stringify({
    membership: true, milestone: true, membershipGift: true,
    colors: { blue: true, cyan: true, green: true, yellow: true, orange: true, magenta: true, red: true },
  }))
  const env = boot({ database, storage: sharedStorage, trustedTypes: true })
  const header = env.document.body.appendChild(new env.Element('yt-live-chat-header-renderer'))
  header.appendChild(new env.Element('button')).id = 'live-chat-header-context-menu'
  const scroller = env.document.body.appendChild(new env.Element('div')).appendChild(new env.Element('div'))
  scroller.id = 'item-scroller'
  scroller.appendChild(new env.Element('div')).id = 'items'
  env.location.href = 'https://www.youtube.com/live_chat?v=live-gift-vid'
  env.api.refresh()
  const state = env.api.mounted
  const { history, panel } = state
  await history.restorePromise

  // Capture v2 gift with trailing space in authorName, protocol-relative image, and empty DOM img initially.
  const gift = liveGiftMessage(env, { id: 'gift-v2-1', imageInDOM: false })
  gift.line.data.giftImage = undefined
  assert.equal(env.api.captureLine(gift.line, history), true)
  assert.equal(history.messages.length, 1)
  const record = history.messages[0]
  assert.equal(record.supportEvent, 'gift')
  assert.equal(record.user, '@매리도')
  assert.equal(record.authorName, '@매리도')
  assert.equal(record.view.querySelector('.ytcf-amount').textContent, '禮物')
  assert.equal(record.view.style.backgroundColor, '#7406ac')
  assert.equal(record.view.querySelector('.ytcf-amount').style.backgroundColor, '#52077a')
  assert.equal(record.view.querySelector('.ytcf-gift-image'), null)

  // Late giftImage DOM load updates existing record without duplicating it.
  const giftHost = gift.line.querySelector('#content').appendChild(new env.Element('yt-image'))
  giftHost.id = 'gift-image'
  const giftImg = giftHost.appendChild(new env.Element('img'))
  giftImg.setAttribute('src', '//www.gstatic.com/youtube/img/pdg/gift/assets/yoshiyoshi.png=w480-h480')
  assert.equal(env.api.captureMutations([{ target: giftImg, addedNodes: [giftImg] }], history), true)
  assert.equal(history.messages.length, 1)
  const renderedGiftImg = record.view.querySelector('.ytcf-gift-image')
  assert.ok(renderedGiftImg)
  assert.equal(renderedGiftImg.getAttribute('src'), 'https://www.gstatic.com/youtube/img/pdg/gift/assets/yoshiyoshi.png=w480-h480')
  assert.equal(renderedGiftImg.getAttribute('alt'), '@매리도 さんから よしよし のギフトが送られました')

  // Capture legacy v1 gift layout and verify ordinary target filter ignores it.
  const giftV1 = liveGiftMessage(env, { id: 'gift-v1-1', user: '@v1sender', text: 'ハート を送信しました',
    a11yLabel: '@v1sender さんから ハート のギフトが送られました', v1: true })
  assert.equal(env.api.captureLine(giftV1.line, history), true)
  env.api.setEnabled(state, true, false)
  assert.equal(state.count.textContent, '0 則')

  // Switch to SC／會員紀錄, check filter toggle, search, and locate.
  env.api.setEnabled(state, true, true)
  const giftCheckbox = panel.querySelector('[data-sc-type="gift"]')
  assert.equal(giftCheckbox.checked, true)
  assert.equal(state.count.textContent, '2 則')

  // Search by label ('禮物'), gift text, and giftImageA11yLabel.
  state.supportSearch.value = '禮物'
  state.supportSearch.listeners.get('input')()
  assert.equal(state.count.textContent, '2 則符合')
  state.supportSearch.value = 'よしよし のギフト'
  state.supportSearch.listeners.get('input')()
  assert.equal(state.count.textContent, '1 則符合')
  state.supportSearch.value = ''
  state.supportSearch.listeners.get('input')()

  // Uncheck 禮物 filter -> hides gifts, persists, and locateSupportRecord re-enables it.
  giftCheckbox.checked = false
  giftCheckbox.listeners.get('change')()
  assert.equal(state.count.textContent, '0 則')
  assert.equal(JSON.parse(sharedStorage.get(env.api.SUPPORT_FILTER_KEY)).gift, false)
  state.list.clientHeight = 200
  state.list.scrollTop = 0
  assert.equal(env.api.locateSupportRecord(state, 'gift-v2-1'), true)
  assert.equal(giftCheckbox.checked, true)
  assert.equal(state.count.textContent, '2 則')

  // Persist to IndexedDB and restore cleanly on reload.
  await env.api.flushHistory(history)
  const fresh = boot({ database, storage: sharedStorage, trustedTypes: true })
  fresh.location.href = 'https://www.youtube.com/live_chat?v=live-gift-vid'
  const restored = fresh.api.getHistory(fresh.api.getChannel())
  await restored.restorePromise
  assert.equal(restored.messages.length, 2)
  assert.equal(restored.messages[0].supportEvent, 'gift')
  assert.equal(restored.messages[0].view.querySelector('.ytcf-amount').textContent, '禮物')
  assert.equal(restored.messages[0].view.querySelector('.ytcf-gift-image').getAttribute('src'),
    'https://www.gstatic.com/youtube/img/pdg/gift/assets/yoshiyoshi.png=w480-h480')
})

test('YouTube live gifts: resolve handle to channel name and UCID in SC records and native author cards, and align native chat CSS', async () => {
  const database = fakeIndexedDB()
  const fetchByEndpoint = (url, options) => {
    const endpoint = String(url)
    const body = JSON.parse(options.body)
    if (endpoint.includes('navigation/resolve_url')) {
      if (body.url === 'https://www.youtube.com/@%EB%A7%A4%EB%A6%AC%EB%8F%84') {
        return Promise.resolve({ ok: true, json: async () => ({
          endpoint: { browseEndpoint: { browseId: 'UC4444444444444444444444', canonicalBaseUrl: '/@매리도' } },
        }) })
      }
      return Promise.resolve({ ok: true, json: async () => ({}) })
    }
    if (endpoint.includes('browse') && body.browseId === 'UC4444444444444444444444') {
      return Promise.resolve({ ok: true, json: async () => ({
        metadata: { channelMetadataRenderer: {
          externalId: 'UC4444444444444444444444', title: '매리도真實名稱', vanityChannelUrl: 'https://www.youtube.com/@매리도',
        } },
      }) })
    }
    return Promise.resolve({ ok: false })
  }
  const env = boot({ database, fetchProfile: fetchByEndpoint })
  const app = env.document.body.appendChild(new env.Element('yt-live-chat-app'))
  const history = env.api.getHistory('channel:@host')
  await history.restorePromise

  // Verify injected CSS aligns yt-gift-message-view-model with regular messages.
  const stylesText = env.document.head.querySelectorAll('style').map(s => s.textContent).join('\n')
  assert.match(stylesText, /#items > yt-gift-message-view-model[\s\S]*padding:\s*var\(--chat-message-padding-block\)\s+var\(--chat-inline-padding\)/)
  assert.match(stylesText, /#item-scroller #items > yt-gift-message-view-model[\s\S]*font-size:\s*14px\s*!important/)
  assert.match(stylesText, /#item-scroller #items > yt-gift-message-view-model #author-photo[\s\S]*width:\s*1\.4em\s*!important/)
  assert.match(stylesText, /:is\([^)]*yt-gift-message-view-model[^)]*\)\s*:is\(#author-name,\s*#author-name-v2\)/)

  // Capture gift -> resolveSupportAuthor resolves UCID and channel name via resolveHandle.
  const gift = liveGiftMessage(env, { id: 'gift-resolve-1' })
  app.appendChild(gift.line)
  assert.equal(env.api.captureLine(gift.line, history), true)
  const record = history.messages[0]
  assert.equal(record.channelId, '')
  await env.api.resolveSupportAuthor(history, record)
  assert.equal(record.channelId, 'UC4444444444444444444444')
  assert.equal(record.view.querySelector('strong').textContent, '매리도真實名稱 @매리도')

  // Clicking #author-name-v2 on native gift element opens author card and stops propagation.
  let propagated = false
  env.api.guardMessageMenu({
    target: gift.author,
    preventDefault() {},
    stopPropagation() { propagated = true },
  })
  assert.equal(propagated, true)
  const card = env.api.getAuthorCard()
  assert.ok(card)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(card.querySelector('.ytuc-name').textContent, '매리도真實名稱')
  assert.equal(card.querySelector('.ytuc-id').textContent, 'UC4444444444444444444444')
  assert.equal(card.querySelector('.ytuc-name').href, 'https://www.youtube.com/channel/UC4444444444444444444444')
  env.api.dismissCard()

  // Pressing Enter on #author-name-v2 also opens the author card.
  env.document.listeners.get('keydown')({
    key: 'Enter', target: gift.author,
    preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {},
  })
  assert.ok(env.api.getAuthorCard())
  env.api.dismissCard()

  // Clicking non-gift author without channelId must NOT invoke resolveHandle.
  const callsBeforePlain = env.profileCalls.length
  const plain = env.message('@no_id_plain', 'hi')
  app.appendChild(plain.line)
  env.api.guardMessageMenu({ target: plain.author, preventDefault() {}, stopPropagation() {} })
  assert.equal(env.profileCalls.length, callsBeforePlain)
})

test('YouTube native target highlight: matches roles, handles, UCIDs, replay, support events, exclusions, and CSS rules', async () => {
  const database = fakeIndexedDB()
  const saved = JSON.stringify({
    broadcaster: true,
    moderators: true,
    verified: true,
    users: ['@alice', 'UCtargetById000000000001'],
    excludedUsers: ['@blocked_mod', 'UCexcludedById0000000001'],
  })
  const env = boot({ database, saved, trustedTypes: true })

  // Verify injected CSS tokens, oklab mixing, adjacent divider, sticky rules, high-contrast and forced-colors rules.
  const stylesText = env.document.head.querySelectorAll('style').map(s => s.textContent).join('\n')
  assert.match(stylesText, /:root\s*\{\s*--ytcf-target-highlight-color:\s*#f59e0b;\s*\}/)
  assert.match(stylesText, /#item-scroller\s*\{\s*isolation:\s*isolate;\s*\}/)
  assert.match(stylesText, /#item-scroller:has\(#items > \.ytcf-target-line\)\s*\{\s*scroll-padding-top:\s*var\(--ytcf-sticky-offset,\s*48px\);\s*\}/)
  assert.match(stylesText, /#item-scroller #item-offset\s*\{[\s\S]*overflow:\s*clip\s*!important;/)
  assert.match(stylesText, /#item-scroller #items\s*\{\s*overflow:\s*visible\s*!important;\s*\}/)
  assert.match(stylesText, /#item-scroller #items:has\(> \.ytcf-target-line\),\s*#item-scroller\.ytcf-has-targets #items\s*\{[\s\S]*transform:\s*none\s*!important;[\s\S]*transition:\s*none\s*!important;[\s\S]*will-change:\s*auto\s*!important;/)
  assert.match(stylesText, /#item-scroller #items > :is\([^)]+\)\.ytcf-target-line\b[\s\S]*position:\s*sticky\s*!important;[\s\S]*top:\s*0\s*!important;[\s\S]*z-index:\s*2;[\s\S]*color-mix\(in oklab, var\(--ytcf-target-highlight-color, #f59e0b\) var\(--ytcf-target-bg-mix\), var\(--yt-live-chat-background-color, #fff\)\)/)
  assert.match(stylesText, /#item-scroller #items > :is\([^)]+\)\.ytcf-target-line\.ytcf-target-unsticky\s*\{[\s\S]*position:\s*relative\s*!important;[\s\S]*top:\s*auto\s*!important;/)
  assert.match(stylesText, /#item-scroller #items > :is\([^)]+\)\.ytcf-target-line\.ytcf-target-stuck\s*\{[\s\S]*--ytcf-target-stuck-shadow:/)
  assert.match(stylesText, /#item-scroller #items > :is\([^)]+\)\.ytcf-target-line \+ :is\([^)]+\)\.ytcf-target-line\b/)
  assert.match(stylesText, /@media \(prefers-contrast:\s*more\)[\s\S]*\.ytcf-target-line/)
  assert.match(stylesText, /@media \(forced-colors:\s*active\)[\s\S]*\.ytcf-target-line[\s\S]*background-color:\s*Canvas;[\s\S]*Highlight/)

  const mountNativeChat = (url) => {
    env.location.href = url
    const header = env.document.body.appendChild(new env.Element('yt-live-chat-header-renderer'))
    header.appendChild(new env.Element('button')).id = 'live-chat-header-context-menu'
    const scrollerWrap = env.document.body.appendChild(new env.Element('div'))
    const scroller = scrollerWrap.appendChild(new env.Element('div'))
    scroller.id = 'item-scroller'
    const items = scroller.appendChild(new env.Element('div'))
    items.id = 'items'
    return { header, scroller, items }
  }

  for (const chatUrl of [
    'https://www.youtube.com/live_chat?v=highlight_live',
    'https://www.youtube.com/live_chat_replay?v=highlight_replay',
  ]) {
    env.document.body.replaceChildren()
    const { items } = mountNativeChat(chatUrl)

    const owner = env.message('@owner', 'hi stream', 'owner', `${chatUrl}-owner`)
    const mod = env.message('@mod_user', 'welcome', 'moderator', `${chatUrl}-mod`)
    const verified = env.message('@verified_user', 'check', 'verified', `${chatUrl}-verified`)
    const alice = env.message('@Alice', 'from handle', '', `${chatUrl}-alice`)
    const renamedById = env.message('@renamed_handle', 'matched by UCID', '', `${chatUrl}-ucid`)
    renamedById.line.data = { authorExternalChannelId: 'UCtargetById000000000001' }
    const targetSc = superChatMessage(env, '@alice', 'target SC', 'NT$150', `${chatUrl}-target-sc`)
    const targetGift = liveGiftMessage(env, { id: `${chatUrl}-target-gift`, user: '@alice' })

    const ordinary = env.message('@viewer', 'just chatting', '', `${chatUrl}-viewer`)
    const member = env.message('@member_user', 'member chat', 'member', `${chatUrl}-member`)
    const ordinarySc = superChatMessage(env, '@donor', 'ordinary SC', 'NT$75', `${chatUrl}-ordinary-sc`)
    const ordinaryMemberEvent = membershipMessage(env, { id: `${chatUrl}-member-event`, subtext: 'Welcome!' })
    const ordinaryGift = liveGiftMessage(env, { id: `${chatUrl}-ordinary-gift`, user: '@ordinary_donor' })
    const excludedMod = env.message('@blocked_mod', 'excluded mod', 'moderator', `${chatUrl}-excluded-mod`)
    const excludedById = env.message('@someone_included', 'excluded UCID', 'verified', `${chatUrl}-excluded-ucid`)
    excludedById.line.data = { authorExternalChannelId: 'UCexcludedById0000000001' }

    for (const item of [owner, mod, verified, alice, renamedById, targetSc, targetGift,
      ordinary, member, ordinarySc, ordinaryMemberEvent, ordinaryGift, excludedMod, excludedById]) {
      items.appendChild(item.line)
    }

    env.api.refresh()
    const state = env.api.mounted
    await state.history.restorePromise

    assert.equal(owner.line.classList.contains('ytcf-target-line'), true)
    assert.equal(mod.line.classList.contains('ytcf-target-line'), true)
    assert.equal(verified.line.classList.contains('ytcf-target-line'), true)
    assert.equal(alice.line.classList.contains('ytcf-target-line'), true)
    assert.equal(renamedById.line.classList.contains('ytcf-target-line'), true)
    assert.equal(targetSc.line.classList.contains('ytcf-target-line'), true)
    assert.equal(targetGift.line.classList.contains('ytcf-target-line'), true)

    assert.equal(ordinary.line.classList.contains('ytcf-target-line'), false)
    assert.equal(member.line.classList.contains('ytcf-target-line'), false)
    assert.equal(ordinarySc.line.classList.contains('ytcf-target-line'), false)
    assert.equal(ordinaryMemberEvent.line.classList.contains('ytcf-target-line'), false)
    assert.equal(ordinaryGift.line.classList.contains('ytcf-target-line'), false)
    assert.equal(excludedMod.line.classList.contains('ytcf-target-line'), false)
    assert.equal(excludedById.line.classList.contains('ytcf-target-line'), false)

    // Filtered panel rows (.ytcf-message) must never receive ytcf-target-line.
    env.api.setEnabled(state, true, false)
    const panelRows = state.list.querySelectorAll('.ytcf-message')
    assert.ok(panelRows.length > 0)
    assert.equal(panelRows.every(row => !row.classList.contains('ytcf-target-line')), true)

    env.api.unmount()
  }
})

test('YouTube native target highlight: dynamic settings, mutations, recycling, cross-tab sync, late UCID resolution, and unmount cleanup', async () => {
  const database = fakeIndexedDB()
  const sharedStorage = new Map([
    ['youtube-live-chat-tweaks-settings-v1', JSON.stringify({
      broadcaster: true,
      moderators: true,
      verified: true,
      users: ['UCgiftTarget000000000001'],
      excludedUsers: [],
    })],
  ])
  const fetchByEndpoint = (url, options) => {
    const endpoint = String(url)
    const body = JSON.parse(options.body)
    if (endpoint.includes('browse') && body.browseId === 'UCgiftTarget000000000001') {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          metadata: {
            channelMetadataRenderer: {
              externalId: 'UCgiftTarget000000000001',
              title: 'Gift Target Name',
              vanityChannelUrl: 'https://www.youtube.com/@gift_target',
            },
          },
        }),
      })
    }
    return Promise.resolve({ ok: false })
  }

  const env = boot({ database, storage: sharedStorage, trustedTypes: true, fetchProfile: fetchByEndpoint })
  env.location.href = 'https://www.youtube.com/live_chat?v=highlight_dynamic'
  const header = env.document.body.appendChild(new env.Element('yt-live-chat-header-renderer'))
  header.appendChild(new env.Element('button')).id = 'live-chat-header-context-menu'
  const scrollerWrap = env.document.body.appendChild(new env.Element('div'))
  const scroller = scrollerWrap.appendChild(new env.Element('div'))
  scroller.id = 'item-scroller'
  const items = scroller.appendChild(new env.Element('div'))
  items.id = 'items'

  const owner = env.message('@owner', 'owner msg', 'owner', 'dyn-owner')
  const mod = env.message('@mod', 'mod msg', 'moderator', 'dyn-mod')
  const verified = env.message('@verified', 'verified msg', 'verified', 'dyn-verified')
  const viewer = env.message('@alice', 'alice msg', '', 'dyn-alice')
  const gift = liveGiftMessage(env, { id: 'dyn-gift', user: '@gift_target' })
  for (const item of [owner, mod, verified, viewer, gift]) items.appendChild(item.line)

  env.api.refresh()
  const state = env.api.mounted
  await state.history.restorePromise

  assert.equal(owner.line.classList.contains('ytcf-target-line'), true)
  assert.equal(mod.line.classList.contains('ytcf-target-line'), true)
  assert.equal(verified.line.classList.contains('ytcf-target-line'), true)
  assert.equal(viewer.line.classList.contains('ytcf-target-line'), false)
  // Live gift initially lacks channelId, so UCID-only target does not match yet.
  assert.equal(gift.line.classList.contains('ytcf-target-line'), false)

  // Resolving the target UCID profile learns @gift_target -> UCgiftTarget000000000001 and highlights the gift line.
  await env.api.resolveTargetIdentity('UCgiftTarget000000000001', state)
  assert.equal(gift.line.classList.contains('ytcf-target-line'), true)

  // Toggling role checkboxes updates existing native lines immediately (even with unchanged fingerprints).
  const broadcasterBox = state.panel.querySelector('[name="broadcaster"]')
  const modBox = state.panel.querySelector('[name="moderators"]')
  const verifiedBox = state.panel.querySelector('[name="verified"]')
  broadcasterBox.checked = false
  broadcasterBox.listeners.get('change')()
  assert.equal(owner.line.classList.contains('ytcf-target-line'), false)
  modBox.checked = false
  modBox.listeners.get('change')()
  assert.equal(mod.line.classList.contains('ytcf-target-line'), false)
  verifiedBox.checked = false
  verifiedBox.listeners.get('change')()
  assert.equal(verified.line.classList.contains('ytcf-target-line'), false)

  broadcasterBox.checked = true
  broadcasterBox.listeners.get('change')()
  assert.equal(owner.line.classList.contains('ytcf-target-line'), true)

  // Adding include and exclude accounts via panel form / updateSettings updates native highlights immediately.
  const userInput = state.panel.querySelector('[name="users"]')
  userInput.value = '@alice'
  state.panel.querySelector('.ytcf-users').listeners.get('submit')({ preventDefault() {} })
  assert.equal(viewer.line.classList.contains('ytcf-target-line'), true)

  state.updateSettings({ ...state.history.settings, excludedUsers: ['@alice'] })
  assert.equal(viewer.line.classList.contains('ytcf-target-line'), false)

  // captureMutations: badge added/removed & Polymer DOM recycling from target to non-target or invalid node.
  const late = env.message('@late_user', 'hi', '', 'dyn-late')
  items.appendChild(late.line)
  env.api.captureMutations([{ target: items, addedNodes: [late.line] }], state.history)
  assert.equal(late.line.classList.contains('ytcf-target-line'), false)

  verifiedBox.checked = true
  verifiedBox.listeners.get('change')()
  const badge = new env.Element('yt-live-chat-author-badge-renderer')
  badge.setAttribute('type', 'verified')
  late.chip.appendChild(badge)
  env.api.captureMutations([{ target: late.chip, addedNodes: [badge] }], state.history)
  assert.equal(late.line.classList.contains('ytcf-target-line'), true)

  badge.remove()
  env.api.captureMutations([{ target: late.chip, addedNodes: [] }], state.history)
  assert.equal(late.line.classList.contains('ytcf-target-line'), false)

  // Recycled target line -> ordinary viewer clears ytcf-target-line.
  owner.line.setAttribute('author-type', '')
  owner.author.textContent = '@ordinary_recycled'
  env.api.captureMutations([{ target: owner.line, addedNodes: [] }], state.history)
  assert.equal(owner.line.classList.contains('ytcf-target-line'), false)

  // Recycled line with empty author clears ytcf-target-line.
  modBox.checked = true
  modBox.listeners.get('change')()
  assert.equal(mod.line.classList.contains('ytcf-target-line'), true)
  mod.author.textContent = ''
  env.api.captureMutations([{ target: mod.line, addedNodes: [] }], state.history)
  assert.equal(mod.line.classList.contains('ytcf-target-line'), false)

  // Cross-tab storage sync updates native highlights in another tab (both settings and target profiles).
  const tabB = boot({ database, storage: sharedStorage, trustedTypes: true })
  tabB.location.href = 'https://www.youtube.com/live_chat?v=highlight_dynamic'
  const headerB = tabB.document.body.appendChild(new tabB.Element('yt-live-chat-header-renderer'))
  headerB.appendChild(new tabB.Element('button')).id = 'live-chat-header-context-menu'
  const scrollerB = tabB.document.body.appendChild(new tabB.Element('div')).appendChild(new tabB.Element('div'))
  scrollerB.id = 'item-scroller'
  const itemsB = scrollerB.appendChild(new tabB.Element('div'))
  itemsB.id = 'items'
  const aliceB = tabB.message('@alice', 'tab b alice', '', 'tab-b-alice')
  const modB = tabB.message('@mod_b', 'tab b mod', 'moderator', 'tab-b-mod')
  const giftB = liveGiftMessage(tabB, { id: 'tab-b-gift', user: '@gift_target_b' })
  itemsB.appendChild(aliceB.line)
  itemsB.appendChild(modB.line)
  itemsB.appendChild(giftB.line)
  tabB.api.refresh()
  await tabB.api.mounted.history.restorePromise
  assert.equal(aliceB.line.classList.contains('ytcf-target-line'), false)
  assert.equal(modB.line.classList.contains('ytcf-target-line'), true)
  assert.equal(giftB.line.classList.contains('ytcf-target-line'), false)

  sharedStorage.set('youtube-live-chat-tweaks-settings-v1', JSON.stringify({
    broadcaster: true,
    moderators: false,
    verified: true,
    users: ['UCgiftTargetB00000000001'],
    excludedUsers: [],
  }))
  tabB.listeners.get('storage')({ key: 'youtube-live-chat-tweaks-settings-v1' })
  assert.equal(modB.line.classList.contains('ytcf-target-line'), false)
  assert.equal(giftB.line.classList.contains('ytcf-target-line'), false)

  const profileB = { channelId: 'UCgiftTargetB00000000001', handle: '@gift_target_b', name: 'Gift B' }
  sharedStorage.set(tabB.api.TARGET_PROFILES_KEY, JSON.stringify({
    UCgiftTargetB00000000001: profileB,
    '@gift_target_b': profileB,
  }))
  tabB.listeners.get('storage')({ key: tabB.api.TARGET_PROFILES_KEY })
  assert.equal(giftB.line.classList.contains('ytcf-target-line'), true)

  // Unmount removes ytcf-target-line from all native lines.
  tabB.api.unmount()
  assert.equal(giftB.line.classList.contains('ytcf-target-line'), false)
  env.api.unmount()
  assert.equal(verified.line.classList.contains('ytcf-target-line'), false)
  assert.equal(gift.line.classList.contains('ytcf-target-line'), false)
})

test('YouTube gift redemption announcements: align native chat layout CSS with regular messages while staying excluded from SC and target capture', () => {
  const env = boot()
  const stylesText = env.document.head.querySelectorAll('style').map(s => s.textContent).join('\n')
  for (const tag of [
    'ytd-sponsorships-live-chat-gift-redemption-announcement-renderer',
    'yt-live-chat-sponsorships-gift-redemption-announcement-renderer',
  ]) {
    assert.match(stylesText, new RegExp(`#items > ${tag}[\\s\\S]*padding:\\s*var\\(--chat-message-padding-block\\)\\s+var\\(--chat-inline-padding\\)`))
    assert.match(stylesText, new RegExp(`#item-scroller #items > ${tag}[\\s\\S]*display:\\s*block\\s*!important`))
    assert.match(stylesText, new RegExp(`#item-scroller #items > ${tag}[\\s\\S]*font-size:\\s*14px\\s*!important`))
    assert.match(stylesText, new RegExp(`#item-scroller #items > ${tag}[\\s\\S]*line-height:\\s*1\\.5\\s*!important`))
    assert.match(stylesText, new RegExp(`#item-scroller #items > ${tag} > #content[\\s\\S]*display:\\s*inline\\s*!important`))
    assert.match(stylesText, new RegExp(`#item-scroller #items > ${tag} > #author-photo[\\s\\S]*width:\\s*1\\.4em\\s*!important`))
    assert.match(stylesText, new RegExp(`#item-scroller #items > ${tag} > #author-photo[\\s\\S]*margin:\\s*0 4px 0 0\\s*!important`))
    assert.match(stylesText, new RegExp(`#item-scroller #items > ${tag} > #author-photo > img[\\s\\S]*object-fit:\\s*cover\\s*!important`))
    assert.match(stylesText, new RegExp(`#item-scroller #items > ${tag} :is\\(yt-live-chat-author-chip, #author-name, #message\\)[\\s\\S]*font-size:\\s*inherit\\s*!important`))
  }
  assert.doesNotMatch(stylesText, /#items > ytd-sponsorships-live-chat-gift-redemption-announcement-renderer > #author-photo\s*\{\s*margin:\s*0 var\(--chat-inline-padding\) 0 0/)

  const history = env.api.getHistory('channel:@host')
  history.settings.users = ['@member']
  const root = new env.Element()
  for (const tag of [
    'ytd-sponsorships-live-chat-gift-redemption-announcement-renderer',
    'yt-live-chat-sponsorships-gift-redemption-announcement-renderer',
  ]) {
    const redemption = membershipMessage(env, { tag, id: `redemption-css-${tag}`, text: 'received a gift' })
    root.appendChild(redemption.line)
    assert.equal(env.api.captureMutations([{ target: redemption.line, addedNodes: [redemption.line] }], history), false)
    assert.equal(redemption.line.classList.contains('ytcf-target-line'), false)
  }
  assert.equal(env.api.captureTree(root, history), false)
  assert.equal(history.messages.length, 0)
})

test('YouTube native target sticky: sticks latest target (including SC/membership/gift), unsticks superseded targets, restores on scroll-up, tracks smooth-scroll transform, panel toggle, and unmount cleanup', async () => {
  const database = fakeIndexedDB()
  const saved = JSON.stringify({
    broadcaster: true,
    moderators: true,
    verified: true,
    users: ['@alice'],
    excludedUsers: [],
  })
  const env = boot({ database, saved, trustedTypes: true })
  env.location.href = 'https://www.youtube.com/live_chat?v=sticky_targets'

  const header = env.document.body.appendChild(new env.Element('yt-live-chat-header-renderer'))
  header.appendChild(new env.Element('button')).id = 'live-chat-header-context-menu'
  const scrollerWrap = env.document.body.appendChild(new env.Element('div'))
  const scroller = scrollerWrap.appendChild(new env.Element('div'))
  scroller.id = 'item-scroller'
  scroller.clientHeight = 400
  scroller.scrollTop = 0
  let scrollerHeight = 400
  scroller.getBoundingClientRect = () => ({ top: 52, bottom: 52 + scrollerHeight, left: 0, right: 340, width: 340, height: scrollerHeight })
  const items = scroller.appendChild(new env.Element('div'))
  items.id = 'items'

  const rectOf = (top, height) => ({ top, bottom: top + height, left: 0, right: 340, width: 340, height })
  let posA = 52
  let posB = 180
  let posC = 320

  const targetA = env.message('@alice', 'target text', '', 'sticky-a')
  targetA.line.getBoundingClientRect = () => rectOf(posA, 36)
  const targetB = superChatMessage(env, '@alice', 'target sc', 'NT$300', 'sticky-b')
  targetB.line.getBoundingClientRect = () => rectOf(posB, 96)
  const targetC = liveGiftMessage(env, { id: 'sticky-c', user: '@alice' })
  targetC.line.getBoundingClientRect = () => rectOf(posC, 54)
  const ordinary = env.message('@viewer', 'plain', '', 'sticky-plain')

  for (const item of [targetA, ordinary, targetB, targetC]) items.appendChild(item.line)

  env.api.refresh()
  const state = env.api.mounted
  await state.history.restorePromise

  // At scrollTop = 0, target A sits naturally at top: no stuck/unsticky and no sticky offset.
  assert.equal(targetA.line.classList.contains('ytcf-target-line'), true)
  assert.equal(targetB.line.classList.contains('ytcf-target-line'), true)
  assert.equal(targetC.line.classList.contains('ytcf-target-line'), true)
  assert.equal(targetA.line.classList.contains('ytcf-target-stuck'), false)
  assert.equal(targetA.line.classList.contains('ytcf-target-unsticky'), false)
  assert.equal(scroller.classList.contains('ytcf-has-targets'), true)
  assert.equal(scroller.style['--ytcf-sticky-offset'], undefined)

  // Scrolling down: A becomes stuck at top, offset = 36px; B and C stay in flow.
  scroller.scrollTop = 120
  scroller.listeners.get('scroll')()
  env.flushFrames()
  assert.equal(targetA.line.classList.contains('ytcf-target-stuck'), true)
  assert.equal(targetA.line.classList.contains('ytcf-target-unsticky'), false)
  assert.equal(targetB.line.classList.contains('ytcf-target-stuck'), false)
  assert.equal(targetC.line.classList.contains('ytcf-target-stuck'), false)
  assert.equal(scroller.style['--ytcf-sticky-offset'], '36px')

  // Scrolling further down: B (Super Chat) reaches top and supersedes A; A gets unsticky, B gets stuck (96px).
  scroller.scrollTop = 300
  posA = 52
  posB = 52
  posC = 160
  scroller.listeners.get('scroll')()
  env.flushFrames()
  assert.equal(targetA.line.classList.contains('ytcf-target-stuck'), false)
  assert.equal(targetA.line.classList.contains('ytcf-target-unsticky'), true)
  assert.equal(targetB.line.classList.contains('ytcf-target-stuck'), true)
  assert.equal(targetB.line.classList.contains('ytcf-target-unsticky'), false)
  assert.equal(scroller.style['--ytcf-sticky-offset'], '96px')

  // Scrolling back up: B moves below top and A (above top at -68) is restored to stuck (36px).
  scroller.scrollTop = 120
  posA = -68
  posB = 180
  posC = 320
  scroller.listeners.get('scroll')()
  env.flushFrames()
  assert.equal(targetA.line.classList.contains('ytcf-target-stuck'), true)
  assert.equal(targetA.line.classList.contains('ytcf-target-unsticky'), false)
  assert.equal(targetB.line.classList.contains('ytcf-target-stuck'), false)
  assert.equal(scroller.style['--ytcf-sticky-offset'], '36px')

  // Scrolling down so C (gift) supersedes A and B, then excluding all clears sticky classes and offset.
  scroller.scrollTop = 420
  posA = -120
  posB = 52
  posC = 52
  env.api.syncNativeStickyTarget(state)
  assert.equal(targetA.line.classList.contains('ytcf-target-unsticky'), true)
  assert.equal(targetB.line.classList.contains('ytcf-target-unsticky'), true)
  assert.equal(targetC.line.classList.contains('ytcf-target-stuck'), true)
  assert.equal(scroller.style['--ytcf-sticky-offset'], '54px')

  state.updateSettings({ ...state.history.settings, excludedUsers: ['@alice'] })
  assert.equal(scroller.classList.contains('ytcf-has-targets'), false)
  for (const item of [targetA, targetB, targetC]) {
    assert.equal(item.line.classList.contains('ytcf-target-line'), false)
    assert.equal(item.line.classList.contains('ytcf-target-stuck'), false)
    assert.equal(item.line.classList.contains('ytcf-target-unsticky'), false)
  }
  assert.equal(scroller.style['--ytcf-sticky-offset'], undefined)

  // Re-include @alice and test hidden/unmeasured scroller clears stuck state & offset.
  state.updateSettings({ ...state.history.settings, excludedUsers: [] })
  assert.equal(scroller.classList.contains('ytcf-has-targets'), true)
  assert.equal(targetC.line.classList.contains('ytcf-target-stuck'), true)
  assert.equal(scroller.style['--ytcf-sticky-offset'], '54px')
  scrollerHeight = 0
  scroller.clientHeight = 0
  env.api.syncNativeStickyTarget(state)
  assert.equal(targetC.line.classList.contains('ytcf-target-stuck'), false)
  assert.equal(targetA.line.classList.contains('ytcf-target-unsticky'), false)
  assert.equal(scroller.style['--ytcf-sticky-offset'], undefined)

  // Restore scroller height, open filtered panel (skips sticky sync), close panel (re-schedules sticky sync).
  scrollerHeight = 400
  scroller.clientHeight = 400
  env.api.setEnabled(state, true, false)
  assert.equal(env.frames.size, 0)
  env.api.setEnabled(state, false)
  assert.equal(env.frames.size, 1)
  env.flushFrames()
  assert.equal(targetC.line.classList.contains('ytcf-target-stuck'), true)
  assert.equal(scroller.style['--ytcf-sticky-offset'], '54px')

  // Transform on #items is neutralized by CSS while targets exist: no transform-chasing rAF loop,
  // style-only mutations on #items do not trigger sticky resync, while new message nodes do.
  items.style.transform = 'translateY(24px)'
  env.api.syncNativeStickyTarget(state)
  assert.equal(env.frames.size, 0)
  state.observer.cb([{ type: 'attributes', target: items, attributeName: 'style', addedNodes: [] }])
  assert.equal(env.frames.size, 0)
  const newPlain = env.message('@viewer', 'new message', '', 'sticky-plain-2')
  items.appendChild(newPlain.line)
  state.observer.cb([{ type: 'childList', target: items, addedNodes: [newPlain.line] }])
  assert.equal(env.frames.size, 1)
  env.flushFrames()
  assert.equal(env.frames.size, 0)

  // Unmount removes all target/sticky classes, ytcf-has-targets, and --ytcf-sticky-offset.
  env.api.unmount()
  assert.equal(scroller.classList.contains('ytcf-has-targets'), false)
  for (const item of [targetA, targetB, targetC]) {
    assert.equal(item.line.classList.contains('ytcf-target-line'), false)
    assert.equal(item.line.classList.contains('ytcf-target-stuck'), false)
    assert.equal(item.line.classList.contains('ytcf-target-unsticky'), false)
  }
  assert.equal(scroller.style['--ytcf-sticky-offset'], undefined)
})
