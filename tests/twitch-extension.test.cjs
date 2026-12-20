const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const fakeIndexedDB = require('./helpers/indexeddb.cjs')

const ROOT = path.join(__dirname, '..')
const EXT_DIR = path.join(ROOT, 'twitch-extension')
const configApi = require(path.join(EXT_DIR, 'shared', 'config.js'))

const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))

function createFakeTimers() {
  let nextId = 1
  const timers = new Map()
  return {
    setTimeout: (fn, delay = 0) => {
      const id = nextId++
      timers.set(id, { fn, delay, interval: false })
      return id
    },
    clearTimeout: (id) => {
      timers.delete(id)
    },
    setInterval: (fn, delay = 0) => {
      const id = nextId++
      timers.set(id, { fn, delay, interval: true })
      return id
    },
    clearInterval: (id) => {
      timers.delete(id)
    },
    runTimeouts: (predicate = () => true) => {
      for (const [id, entry] of [...timers.entries()]) {
        if (entry.interval || !predicate(entry)) continue
        timers.delete(id)
        entry.fn()
      }
    },
    count: () => timers.size,
  }
}

function createStorageArea(initial = {}, { failOnSet = false } = {}) {
  const store = new Map(Object.entries(initial).map(([k, v]) => [k, structuredClone(v)]))
  return {
    _store: store,
    failOnSet,
    async get(keys) {
      if (keys === null || keys === undefined) {
        const out = {}
        for (const [k, v] of store.entries()) out[k] = structuredClone(v)
        return out
      }
      const list = Array.isArray(keys) ? keys : (typeof keys === 'string' ? [keys] : Object.keys(keys))
      const defaults = typeof keys === 'object' && !Array.isArray(keys) ? keys : {}
      const out = {}
      for (const k of list) {
        if (store.has(k)) out[k] = structuredClone(store.get(k))
        else if (Object.prototype.hasOwnProperty.call(defaults, k)) out[k] = structuredClone(defaults[k])
      }
      return out
    },
    async set(obj) {
      if (this.failOnSet) throw new Error('QUOTA_BYTES_PER_ITEM quota exceeded')
      const changes = {}
      for (const [k, v] of Object.entries(obj)) {
        const oldValue = store.has(k) ? structuredClone(store.get(k)) : undefined
        const newValue = structuredClone(v)
        store.set(k, newValue)
        changes[k] = { oldValue, newValue }
      }
      return changes
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys]
      const changes = {}
      for (const k of list) {
        if (store.has(k)) {
          const oldValue = structuredClone(store.get(k))
          store.delete(k)
          changes[k] = { oldValue, newValue: undefined }
        }
      }
      return changes
    },
  }
}

function createChromeMock({
  syncInitial = {},
  localInitial = {},
  sessionInitial = {},
  failSyncSet = false,
  manifestVersion = '1.0.0',
} = {}) {
  const storageListeners = new Set()
  const messageListeners = new Set()
  const installedListeners = new Set()
  const determiningListeners = new Set()
  const notificationClickedListeners = new Set()
  const notificationClosedListeners = new Set()

  const syncArea = createStorageArea(syncInitial, { failOnSet: failSyncSet })
  const localArea = createStorageArea(localInitial)
  const sessionArea = createStorageArea(sessionInitial)

  const wrapArea = (area, areaName) => ({
    get: (keys) => area.get(keys),
    set: async (obj) => {
      const changes = await area.set(obj)
      if (Object.keys(changes).length) {
        for (const fn of [...storageListeners]) fn(changes, areaName)
      }
    },
    remove: async (keys) => {
      const changes = await area.remove(keys)
      if (Object.keys(changes).length) {
        for (const fn of [...storageListeners]) fn(changes, areaName)
      }
    },
    _store: area._store,
    setFailOnSet: (flag) => { area.failOnSet = flag },
  })

  const notifications = new Map()
  const badgeCalls = []
  const tabUpdates = []
  const windowUpdates = []
  let activeSender = {
    id: 'mock-id',
    url: 'https://www.twitch.tv/shroud',
    tab: { id: 42, windowId: 7, url: 'https://www.twitch.tv/shroud' },
  }

  const chrome = {
    runtime: {
      id: 'mock-id',
      getManifest: () => ({ version: manifestVersion }),
      getURL: (p) => `chrome-extension://mock-id/${p.replace(/^\/+/, '')}`,
      onInstalled: { addListener: (fn) => installedListeners.add(fn) },
      onMessage: { addListener: (fn) => messageListeners.add(fn) },
      sendMessage: (msg) =>
        new Promise((resolve) => {
          let responded = false
          const sendResponse = (res) => {
            if (responded) return
            responded = true
            resolve(res)
          }
          for (const fn of [...messageListeners]) {
            const ret = fn(msg, activeSender, sendResponse)
            if (ret === true) return
          }
          if (!responded) resolve(undefined)
        }),
    },
    storage: {
      sync: wrapArea(syncArea, 'sync'),
      local: wrapArea(localArea, 'local'),
      session: wrapArea(sessionArea, 'session'),
      onChanged: { addListener: (fn) => storageListeners.add(fn) },
    },
    downloads: {
      onDeterminingFilename: { addListener: (fn) => determiningListeners.add(fn) },
    },
    notifications: {
      create: async (id, options) => {
        notifications.set(id, options)
        return id
      },
      clear: async (id) => notifications.delete(id),
      onClicked: { addListener: (fn) => notificationClickedListeners.add(fn) },
      onClosed: { addListener: (fn) => notificationClosedListeners.add(fn) },
    },
    action: {
      setBadgeText: async (details) => badgeCalls.push({ fn: 'setBadgeText', ...details }),
      setBadgeBackgroundColor: async (details) =>
        badgeCalls.push({ fn: 'setBadgeBackgroundColor', ...details }),
    },
    tabs: {
      update: async (tabId, props) => tabUpdates.push({ tabId, props }),
    },
    windows: {
      update: async (windowId, props) => windowUpdates.push({ windowId, props }),
    },
    _emitInstalled: async (details = { reason: 'install' }) => {
      for (const fn of [...installedListeners]) await fn(details)
    },
    _emitDeterminingFilename: (item) =>
      new Promise((resolve) => {
        let handled = false
        for (const fn of [...determiningListeners]) {
          const ret = fn(item, (suggestion) => {
            handled = true
            resolve({ async: true, suggestion })
          })
          if (ret === true) return
        }
        if (!handled) resolve({ async: false, suggestion: undefined })
      }),
    _emitNotificationClicked: async (id) => {
      for (const fn of [...notificationClickedListeners]) await fn(id)
    },
    _emitNotificationClosed: async (id) => {
      for (const fn of [...notificationClosedListeners]) await fn(id)
    },
    _setSender: (s) => { activeSender = s },
    _notifications: notifications,
    _badgeCalls: badgeCalls,
    _tabUpdates: tabUpdates,
    _windowUpdates: windowUpdates,
  }

  return chrome
}

function runScript(relPath, contextObj) {
  const code = fs.readFileSync(path.join(EXT_DIR, relPath), 'utf8')
  const ctx = vm.createContext(contextObj)
  vm.runInContext(code, ctx, { filename: relPath })
  return ctx
}

const flushMicrotasks = async (rounds = 6) => {
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => setImmediate(r))
  }
}

// =========================================================================
// 1. Manifest, icons, and Popup HTML static invariants
// =========================================================================
test('extension manifest, icons, and popup HTML satisfy MV3 and CSP rules', () => {
  const manifestPath = path.join(EXT_DIR, 'manifest.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))

  assert.equal(manifest.manifest_version, 3)
  assert.equal(manifest.version, '1.0.22')
  assert.deepEqual(manifest.permissions, ['storage', 'downloads'])
  assert.equal(manifest.host_permissions, undefined)

  // Verify no .js file appears in multiple content_scripts blocks (prevents Chromium deduplication)
  const seenContentScripts = new Set()
  for (const cs of manifest.content_scripts) {
    for (const file of cs.js) {
      assert.equal(
        seenContentScripts.has(file),
        false,
        `Duplicate content script path across blocks: ${file}`
      )
      seenContentScripts.add(file)
    }
  }

  // Verify no legacy CustomEvent cross-world bridge remains in twitch-extension/
  for (const rel of [
    'shared/config.js',
    'content/bridge.js',
    'content/main-runtime.js',
  ]) {
    const src = fs.readFileSync(path.join(EXT_DIR, rel), 'utf8')
    assert.equal(src.includes('CustomEvent'), false, `${rel} should not use CustomEvent`)
    assert.equal(src.includes('EVENT_TO_MAIN'), false, `${rel} should not use EVENT_TO_MAIN`)
    assert.equal(src.includes('EVENT_TO_BRIDGE'), false, `${rel} should not use EVENT_TO_BRIDGE`)
  }

  // Verify service worker and popup exist
  assert.ok(fs.existsSync(path.join(EXT_DIR, manifest.background.service_worker)))
  assert.ok(fs.existsSync(path.join(EXT_DIR, manifest.action.default_popup)))

  // Verify icons exist, have PNG signature, and exact pixel dimensions in IHDR
  for (const [sizeStr, iconRel] of Object.entries(manifest.icons)) {
    const size = Number(sizeStr)
    const iconPath = path.join(EXT_DIR, iconRel)
    assert.ok(fs.existsSync(iconPath), `Missing icon ${iconRel}`)
    const buf = fs.readFileSync(iconPath)
    assert.deepEqual([...buf.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10])
    assert.equal(buf.subarray(12, 16).toString('ascii'), 'IHDR')
    assert.equal(buf.readUInt32BE(16), size)
    assert.equal(buf.readUInt32BE(20), size)
  }

  // Verify all content scripts exist and match Twitch over HTTPS only
  assert.equal(manifest.content_scripts.length, 3)
  for (const cs of manifest.content_scripts) {
    assert.deepEqual(cs.matches, ['https://www.twitch.tv/*'])
    assert.equal(cs.all_frames, false)
    for (const file of cs.js) {
      assert.ok(fs.existsSync(path.join(EXT_DIR, file)), `Missing content script ${file}`)
    }
  }

  // Verify popup HTML has lang, title, color-scheme, and zero inline scripts/handlers
  const popupHtml = fs.readFileSync(path.join(EXT_DIR, 'popup', 'popup.html'), 'utf8')
  assert.match(popupHtml, /<html[^>]+lang="zh-Hant"/i)
  assert.match(popupHtml, /<meta[^>]+name="color-scheme"[^>]+content="light dark"/i)
  assert.match(popupHtml, /<title>[^<]+<\/title>/i)
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(popupHtml), false)
  assert.equal(/\son[a-z]+\s*=/i.test(popupHtml), false)
})

// =========================================================================
// 2. shared/config.js normalization & sanitization
// =========================================================================
test('shared/config.js normalizes ranges, sanitizes paths, and migrates legacy chat settings', () => {
  assert.equal(configApi.sanitizeSubfolder('..\\..\\ScreenShot\\Twitch:Clips*?'), 'ScreenShot/TwitchClips')
  assert.equal(configApi.sanitizeSubfolder('', 'ScreenShot'), '')
  assert.equal(configApi.sanitizeSubfolder(undefined, 'ScreenShot'), 'ScreenShot')
  assert.equal(configApi.sanitizeSubfolder('   ...   '), '')

  assert.equal(configApi.sanitizeFilename('C:\\temp\\twitch-20261213.png'), 'twitch-20261213.png')
  assert.equal(configApi.sanitizeFilename('evil.exe'), '')
  assert.equal(configApi.sanitizeFilename('a<b>c.png'), 'abc.png')

  const normalized = configApi.normalizeExtConfig({
    maxVolumeGain: 99,
    liveCatchupRate: 0.5,
    liveCatchupTargetBuffer: 10,
    vodClockFormat: 9,
    screenshotSubfolder: '..\\Caps',
    playerEnabled: false,
  })
  assert.equal(normalized.playerEnabled, false)
  assert.equal(normalized.maxVolumeGain, 5)
  assert.equal(normalized.liveCatchupRate, 1.1)
  assert.equal(normalized.liveCatchupTargetBuffer, 3)
  assert.equal(normalized.vodClockFormat, 1)
  assert.equal(normalized.screenshotSubfolder, 'Caps')

  // Legacy per-channel + @global chat settings
  const chat = configApi.normalizeChatSettings({
    '@global': { moderators: false, verified: false, vodTimeMode: 'broadcast', users: ['@Alice'] },
    shroud: { users: ['Bob', 'alice'], excludedUsers: ['Troll1'], watchUsers: ['@ModOne'] },
  })
  assert.equal(chat.moderators, false)
  assert.equal(chat.vip, true)
  assert.equal(chat.verified, false)
  assert.equal(chat.replies, true)
  assert.equal(chat.vodTimeMode, 'broadcast')
  assert.equal(configApi.DEFAULT_CHAT_SETTINGS.verified, true)
  assert.equal(configApi.normalizeChatSettings({ replies: false }).replies, true)
  assert.equal(configApi.normalizeChatSettings({ verified: false }).verified, false)
  assert.equal(configApi.normalizeChatSettings({ vip: false }).verified, true)
  assert.deepEqual(chat.users, ['alice', 'bob'])
  assert.deepEqual(chat.excludedUsers, ['troll1'])
  assert.deepEqual(chat.watchUsers, ['modone'])

  const favs = configApi.normalizeFavoriteEmotes([
    { code: 'LUL', src: 'https://static-cdn.jtvnw.net/emoticons/v2/425618/default/dark/1.0' },
    { code: 'LUL', src: 'https://static-cdn.jtvnw.net/emoticons/v2/425618/default/dark/1.0' },
    { code: 'Bad', src: 'javascript:alert(1)' },
  ])
  assert.equal(favs.length, 1)
  assert.equal(favs[0].code, 'LUL')
})

// =========================================================================
// 3. background/service-worker.js
// =========================================================================
test('service-worker handles install, download subfolder routing, and badges', async () => {
  const chrome = createChromeMock()
  let now = 1_700_000_000_000
  const RealDate = Date
  const MockDate = class extends RealDate {
    static now() { return now }
  }

  runScript('background/service-worker.js', {
    chrome,
    console,
    Date: MockDate,
    importScripts: (rel) => {
      const resolved = path.posix.normalize(path.posix.join('background', rel))
      const code = fs.readFileSync(path.join(EXT_DIR, resolved), 'utf8')
      vm.runInThisContext(code)
    },
    __TWITCH_TWEAKS_CONFIG__: configApi,
  })

  await chrome._emitInstalled({ reason: 'install' })
  assert.deepEqual(chrome.storage.sync._store.get('extConfig'), configApi.DEFAULT_EXT_CONFIG)

  // Non-twitch or non-png returns synchronously false
  const nonTwitch = await chrome._emitDeterminingFilename({
    url: 'https://example.com/file.png',
    filename: 'file.png',
    mime: 'image/png',
  })
  assert.equal(nonTwitch.async, false)

  // Prepare screenshot download and intercept blob download
  const prepRes = await chrome.runtime.sendMessage({
    type: 'PREPARE_SCREENSHOT_DOWNLOAD',
    filename: 'shroud-20261213-120000.png',
    subfolder: '..\\ScreenShot\\Clips',
  })
  assert.equal(prepRes.ok, true)

  const matchRes = await chrome._emitDeterminingFilename({
    url: 'blob:https://www.twitch.tv/1234-5678',
    filename: 'shroud-20261213-120000.png',
    mime: 'image/png',
  })
  assert.equal(matchRes.async, true)
  assert.deepEqual(plain(matchRes.suggestion), {
    filename: 'ScreenShot/Clips/shroud-20261213-120000.png',
    conflictAction: 'uniquify',
  })

  // Second download without pending entry resolves gracefully with default suggest()
  const unmatchedRes = await chrome._emitDeterminingFilename({
    url: 'blob:https://www.twitch.tv/9999',
    filename: 'shroud-20261213-120000.png',
    mime: 'image/png',
  })
  assert.equal(unmatchedRes.async, true)
  assert.equal(unmatchedRes.suggestion, undefined)

  // Expired pending entry should not rewrite
  await chrome.runtime.sendMessage({
    type: 'PREPARE_SCREENSHOT_DOWNLOAD',
    filename: 'expired.png',
    subfolder: 'ScreenShot',
  })
  now += 70_000
  const expiredRes = await chrome._emitDeterminingFilename({
    url: 'blob:https://www.twitch.tv/expired',
    filename: 'expired.png',
    mime: 'image/png',
  })
  assert.equal(expiredRes.async, true)
  assert.equal(expiredRes.suggestion, undefined)

  // Insecure HTTP blob URL must not match
  const httpBlob = await chrome._emitDeterminingFilename({
    url: 'blob:http://www.twitch.tv/1234',
    filename: 'http-shot.png',
    mime: 'image/png',
  })
  assert.equal(httpBlob.async, false)

  // Non-Twitch or wrong-extension sender must be rejected
  chrome._setSender({ id: 'mock-id', url: 'https://evil.example/', tab: { id: 99, windowId: 1, url: 'https://evil.example/' } })
  const evilOriginRes = await chrome.runtime.sendMessage({ type: 'WATCH_STATUS_UPDATE', channel: 'shroud', onlineCount: 5 })
  assert.equal(evilOriginRes, undefined)
  chrome._setSender({ id: 'other-ext', url: 'https://www.twitch.tv/shroud', tab: { id: 42, windowId: 7, url: 'https://www.twitch.tv/shroud' } })
  const wrongExtRes = await chrome.runtime.sendMessage({ type: 'WATCH_STATUS_UPDATE', channel: 'shroud', onlineCount: 5 })
  assert.equal(wrongExtRes, undefined)
  chrome._setSender({ id: 'mock-id', url: 'https://www.twitch.tv/shroud', tab: { id: 42, windowId: 7, url: 'https://www.twitch.tv/shroud' } })

  // Per-tab badge updates (clamped to 999)
  await chrome.runtime.sendMessage({ type: 'WATCH_STATUS_UPDATE', channel: 'shroud', onlineCount: 2 })
  await chrome.runtime.sendMessage({ type: 'WATCH_STATUS_UPDATE', channel: 'shroud', onlineCount: 0 })
  assert.deepEqual(plain(chrome._badgeCalls), [
    { fn: 'setBadgeText', tabId: 42, text: '2' },
    { fn: 'setBadgeBackgroundColor', tabId: 42, color: '#16a34a' },
    { fn: 'setBadgeText', tabId: 42, text: '' },
  ])
})

// =========================================================================
// 4. content/bridge.js + content/main-runtime.js
// =========================================================================
function createDualWorldHarness({
  chrome,
  initialLocalStorage = {},
  clock = { now: 1000 },
} = {}) {
  const fakeTimers = createFakeTimers()
  const localMap = new Map(Object.entries(initialLocalStorage))
  const localStorageMock = {
    getItem: (k) => (localMap.has(k) ? localMap.get(k) : null),
    setItem: (k, v) => localMap.set(k, String(v)),
    removeItem: (k) => localMap.delete(k),
  }

  const mainMessageListeners = new Set()
  const bridgeMessageListeners = new Set()

  const broadcastMessage = (data) => {
    const cloned = data === undefined ? undefined : JSON.parse(JSON.stringify(data))
    queueMicrotask(() => {
      for (const fn of [...mainMessageListeners]) {
        fn({ data: structuredClone(cloned), source: mainWin, origin: 'https://www.twitch.tv' })
      }
      for (const fn of [...bridgeMessageListeners]) {
        fn({ data: structuredClone(cloned), source: bridgeWin, origin: 'https://www.twitch.tv' })
      }
    })
  }

  const mainWin = {
    localStorage: localStorageMock,
    location: { origin: 'https://www.twitch.tv', href: 'https://www.twitch.tv/shroud' },
    addEventListener: (type, fn) => {
      if (type === 'message') mainMessageListeners.add(fn)
    },
    postMessage: (data) => broadcastMessage(data),
  }
  mainWin.window = mainWin
  mainWin.globalThis = mainWin

  const bridgeWin = {
    localStorage: localStorageMock,
    location: { origin: 'https://www.twitch.tv', href: 'https://www.twitch.tv/shroud' },
    addEventListener: (type, fn) => {
      if (type === 'message') bridgeMessageListeners.add(fn)
    },
    postMessage: (data) => broadcastMessage(data),
    chrome,
    __TWITCH_TWEAKS_CONFIG__: configApi,
  }
  bridgeWin.window = bridgeWin
  bridgeWin.globalThis = bridgeWin

  runScript('content/bridge.js', {
    ...bridgeWin,
    Date: class extends Date { static now() { return clock.now } },
    setTimeout: fakeTimers.setTimeout,
    clearTimeout: fakeTimers.clearTimeout,
  })

  // Do NOT inject shared/config.js into mainWin (matches real manifest.json MAIN world)
  runScript('content/main-runtime.js', {
    ...mainWin,
    Date,
    URL,
    setTimeout: fakeTimers.setTimeout,
    clearTimeout: fakeTimers.clearTimeout,
  })

  return { mainWin, bridgeWin, localMap, mainMessageListeners, bridgeMessageListeners, fakeTimers }
}

test('bridge migrates legacy localStorage once, restores cleared localStorage, and falls back on sync quota', async () => {
  const legacyChat = {
    moderators: true,
    broadcaster: true,
    vip: false,
    replies: true,
    vodTimeMode: 'broadcast',
    users: ['TargetA'],
    excludedUsers: ['TrollX'],
    watchUsers: ['WatchY'],
  }
  const legacyPins = ['streamer1', 'streamer2']
  const legacyFavs = [{ code: 'Kappa', src: 'https://static-cdn.jtvnw.net/emoticons/v2/25/default/dark/1.0' }]

  const chrome = createChromeMock()
  const { mainWin, localMap } = createDualWorldHarness({
    chrome,
    initialLocalStorage: {
      [configApi.LOCAL_STORAGE_KEYS.chatSettings]: JSON.stringify(legacyChat),
      [configApi.LOCAL_STORAGE_KEYS.pinnedStreamers]: JSON.stringify(legacyPins),
      [configApi.LOCAL_STORAGE_KEYS.favoriteEmotes]: JSON.stringify(legacyFavs),
    },
  })

  await flushMicrotasks()

  assert.equal(mainWin.__TWITCH_TWEAKS_EXT_ACTIVE__, true)
  const synced = plain(mainWin.__twitchTweaksExt.getSyncedData())
  assert.equal(synced.hydrated, true)
  assert.equal(synced.chatSettings.vip, false)
  assert.equal(synced.chatSettings.verified, true)
  assert.deepEqual(synced.chatSettings.users, ['targeta'])
  assert.deepEqual(synced.pinnedStreamers, ['streamer1', 'streamer2'])
  assert.equal(synced.favoriteEmotes.length, 1)

  const meta = plain(chrome.storage.local._store.get(configApi.STORAGE_KEYS.migrationMeta))
  assert.equal(meta.migratedFromLocalStorage, true)
  assert.deepEqual(meta.migratedKeys.sort(), ['chatSettings', 'favoriteEmotes', 'pinnedStreamers'])

  // Simulate site data cleared on a new tab while chrome.storage remains intact
  const harness2 = createDualWorldHarness({ chrome, initialLocalStorage: {} })
  await flushMicrotasks()

  assert.ok(harness2.localMap.get(configApi.LOCAL_STORAGE_KEYS.chatSettings))
  assert.deepEqual(
    JSON.parse(harness2.localMap.get(configApi.LOCAL_STORAGE_KEYS.pinnedStreamers)),
    ['streamer1', 'streamer2']
  )
  assert.equal(
    JSON.parse(harness2.localMap.get(configApi.LOCAL_STORAGE_KEYS.favoriteEmotes)).length,
    1
  )

  // Live storage.onChanged propagates extConfig (including unchecks) to main-runtime without reload
  const observed = []
  const observedPlayerEnabled = []
  harness2.mainWin.__twitchTweaksExt.onConfigChange((cfg) => {
    observed.push(cfg.vodClockFormat)
    observedPlayerEnabled.push(cfg.playerEnabled)
  })
  await chrome.storage.sync.set({
    [configApi.STORAGE_KEYS.extConfig]: {
      ...configApi.DEFAULT_EXT_CONFIG,
      vodClockFormat: 4,
      playerEnabled: false,
    },
  })
  await flushMicrotasks()
  assert.deepEqual(observed, [4])
  assert.deepEqual(observedPlayerEnabled, [false])

  // Foreign message events (wrong source, wrong origin, or missing channel marker) must be ignored
  for (const fn of harness2.mainMessageListeners) {
    fn({
      source: {},
      origin: 'https://www.twitch.tv',
      data: {
        __twitchTweaksBridge: configApi.BRIDGE_CHANNEL,
        direction: configApi.BRIDGE_DIR_TO_MAIN,
        payload: { type: 'SYNC_STATE', extConfig: { ...configApi.DEFAULT_EXT_CONFIG, vodClockFormat: 6 } },
      },
    })
    fn({
      source: harness2.mainWin,
      origin: 'https://evil.example',
      data: {
        __twitchTweaksBridge: configApi.BRIDGE_CHANNEL,
        direction: configApi.BRIDGE_DIR_TO_MAIN,
        payload: { type: 'SYNC_STATE', extConfig: { ...configApi.DEFAULT_EXT_CONFIG, vodClockFormat: 6 } },
      },
    })
    fn({
      source: harness2.mainWin,
      origin: 'https://www.twitch.tv',
      data: { type: 'SYNC_STATE', extConfig: { ...configApi.DEFAULT_EXT_CONFIG, vodClockFormat: 6 } },
    })
  }
  await flushMicrotasks()
  assert.equal(harness2.mainWin.__twitchTweaksExt.getConfig().vodClockFormat, 4)

  // __twitchTweaksExt API is frozen and non-enumerable, and getConfig() returns a frozen cached snapshot
  assert.equal(Object.isFrozen(harness2.mainWin.__twitchTweaksExt), true)
  assert.equal(Object.prototype.propertyIsEnumerable.call(harness2.mainWin, '__twitchTweaksExt'), false)
  const cfgRef1 = harness2.mainWin.__twitchTweaksExt.getConfig()
  const cfgRef2 = harness2.mainWin.__twitchTweaksExt.getConfig()
  assert.equal(Object.isFrozen(cfgRef1), true)
  assert.equal(cfgRef1, cfgRef2)

  // Cold-start synchronous extConfig seed prevents disabled flash before SYNC_STATE arrives
  const coldStartHarness = createDualWorldHarness({
    chrome,
    initialLocalStorage: {
      [configApi.LOCAL_STORAGE_KEYS.extConfig]: JSON.stringify({
        ...configApi.DEFAULT_EXT_CONFIG,
        chatEnabled: false,
        playerEnabled: false,
      }),
    },
  })
  assert.equal(coldStartHarness.mainWin.__twitchTweaksExt.getConfig().chatEnabled, false)
  assert.equal(coldStartHarness.mainWin.__twitchTweaksExt.getConfig().playerEnabled, false)

  // Sync quota error falls back to chrome.storage.local for both pinnedStreamers and extConfig
  chrome.storage.sync.setFailOnSet(true)
  harness2.mainWin.__twitchTweaksExt.savePinnedStreamers(['fallback_pin'])
  await chrome.storage.local.set({
    [configApi.STORAGE_KEYS.extConfigFallback]: {
      ...configApi.DEFAULT_EXT_CONFIG,
      vodClockFormat: 5,
      chatEnabled: false,
    },
  })
  await flushMicrotasks()
  assert.deepEqual(
    plain(chrome.storage.local._store.get(configApi.STORAGE_KEYS.pinnedStreamersFallback)),
    ['fallback_pin']
  )
  assert.equal(harness2.mainWin.__twitchTweaksExt.getConfig().vodClockFormat, 5)
  assert.equal(harness2.mainWin.__twitchTweaksExt.getConfig().chatEnabled, false)

  // Screenshot preparation round-trip & timeout fallback
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === 'PREPARE_SCREENSHOT_DOWNLOAD') {
      sendResponse({ ok: true })
    }
  })
  const prepOk = await harness2.mainWin.__twitchTweaksExt.prepareScreenshotDownload('shot.png', 'ScreenShot', 200)
  assert.equal(prepOk.ok, true)
  assert.equal(localMap.size, 4)
  assert.ok(harness2.localMap.get(configApi.LOCAL_STORAGE_KEYS.extConfig))
})

// =========================================================================
// 5. content/player-tweaks.js
// =========================================================================
test('player-tweaks honors live extConfig changes, volume gain reset, and screenshot prep', async () => {
  let extCfg = { ...configApi.DEFAULT_EXT_CONFIG }
  const cfgListeners = new Set()
  const prepCalls = []
  const downloadClicks = []

  class El {
    constructor(tag = 'div') {
      this.tagName = tag
      this.nodeType = 1
      this.children = []
      this.attrs = new Map()
      this.dataset = {}
      this.style = { setProperty: () => {}, removeProperty: () => {} }
      this.listeners = new Map()
      this._hidden = false
      this.textContent = ''
    }
    get hidden() { return this._hidden }
    set hidden(v) { this._hidden = Boolean(v) }
    get isConnected() { return true }
    get parentElement() { return this._parent || null }
    set parentElement(p) { this._parent = p }
    get previousElementSibling() {
      const sibs = this.parentElement?.children
      if (!sibs) return null
      const idx = sibs.indexOf(this)
      return idx > 0 ? sibs[idx - 1] : null
    }
    appendChild(c) {
      c.remove?.()
      c._parent = this
      this.children.push(c)
      return c
    }
    insertBefore(c, ref) {
      c.remove?.()
      c._parent = this
      const i = ref ? this.children.indexOf(ref) : -1
      if (i === -1) this.children.push(c)
      else this.children.splice(i, 0, c)
      return c
    }
    remove() {
      if (!this._parent) return
      const i = this._parent.children.indexOf(this)
      if (i !== -1) this._parent.children.splice(i, 1)
      this._parent = null
    }
    cloneNode() {
      const c = new El(this.tagName)
      c.className = this.className
      c.attrs = new Map(this.attrs)
      return c
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v))
      if (k === 'class') this.className = String(v)
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
        this.dataset[camel] = String(v)
      }
      if (k === 'hidden') this._hidden = true
    }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null }
    removeAttribute(k) {
      this.attrs.delete(k)
      if (k === 'hidden') this._hidden = false
    }
    hasAttribute(k) { return this.attrs.has(k) }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, [])
      this.listeners.get(type).push(fn)
    }
    removeEventListener() {}
    dispatchEvent(evt) {
      for (const fn of this.listeners.get(evt.type) || []) fn(evt)
    }
    click() {
      if (this.tagName === 'a' && this.download) downloadClicks.push(this.download)
    }
    closest(sel) {
      if (sel.split(',').some((s) => this.matches(s.trim()))) return this
      return this.parentElement?.closest?.(sel) || null
    }
    contains(node) {
      if (node === this) return true
      return this.children.some((c) => c.contains(node))
    }
    getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 40 } }
    matches(sel) {
      return sel.split(',').some((p) => {
        p = p.trim()
        if (p.includes('player-theatre-mode-button')) return this.getAttribute('data-a-target') === 'player-theatre-mode-button'
        if (p.includes('player-settings-button')) return this.getAttribute('data-a-target') === 'player-settings-button'
        if (p.includes('video-player')) return this.getAttribute('data-a-target') === 'video-player'
        if (p.includes('player-seekbar-current-time')) return this.getAttribute('data-a-target') === 'player-seekbar-current-time'
        if (p.includes('twitch-player-tweaks-slot')) {
          const m = p.match(/\[data-twitch-player-tweaks-slot="([^"]+)"\]/)
          if (m) return this.getAttribute('data-twitch-player-tweaks-slot') === m[1] || this.dataset.twitchPlayerTweaksSlot === m[1]
        }
        if (p.includes('twitch-player-tweaks')) {
          const m = p.match(/\[data-twitch-player-tweaks="([^"]+)"\]/)
          if (m) return this.getAttribute('data-twitch-player-tweaks') === m[1] || this.dataset.twitchPlayerTweaks === m[1]
        }
        if (p.startsWith('.')) return (this.className || '').split(/\s+/).includes(p.slice(1))
        return p.toLowerCase() === this.tagName.toLowerCase()
      })
    }
    querySelectorAll(sel) {
      return this.children
        .filter((c) => c.nodeType === 1)
        .flatMap((c) => [...(c.matches(sel) ? [c] : []), ...c.querySelectorAll(sel)])
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null }
  }

  const head = new El('head')
  const body = new El('body')
  const htmlEl = new El('html')
  htmlEl.appendChild(head)
  htmlEl.appendChild(body)

  const player = body.appendChild(new El('div'))
  player.setAttribute('data-a-target', 'video-player')

  const controls = player.appendChild(new El('div'))
  controls.className = 'player-controls__right-control-group'
  const theaterSlot = controls.appendChild(new El('div'))
  const theaterWrapper = theaterSlot.appendChild(new El('div'))
  const theaterBtn = theaterWrapper.appendChild(new El('button'))
  theaterBtn.setAttribute('data-a-target', 'player-theatre-mode-button')

  const seekbarGroup = player.appendChild(new El('div'))
  const timeEl = seekbarGroup.appendChild(new El('span'))
  timeEl.setAttribute('data-a-target', 'player-seekbar-current-time')
  timeEl.textContent = '0:10'

  const video = player.appendChild(new El('video'))
  video.videoWidth = 1920
  video.videoHeight = 1080
  video.volume = 0.5
  video.currentSrc = 'blob:https://www.twitch.tv/stream'
  video.duration = 3600

  let gainNodeRef = null
  class AudioContextMock {
    constructor() { this.state = 'running'; this.destination = {} }
    createGain() {
      gainNodeRef = { gain: { value: 1 }, connect: () => {}, disconnect: () => {} }
      return gainNodeRef
    }
    createMediaElementSource() { return { connect: () => {}, disconnect: () => {} } }
    suspend() { return Promise.resolve() }
  }

  const doc = {
    head,
    body,
    documentElement: htmlEl,
    createElement: (t) => new El(t),
    createElementNS: (_ns, t) => new El(t),
    querySelectorAll: (sel) => htmlEl.querySelectorAll(sel),
    querySelector: (sel) => htmlEl.querySelector(sel),
    addEventListener: () => {},
    removeEventListener: () => {},
  }

  const URLMock = class extends URL {
    static createObjectURL() { return 'blob:https://www.twitch.tv/shot' }
    static revokeObjectURL() {}
  }

  const startMs = new Date(2026, 11, 13, 10, 0, 0).getTime()
  const win = {
    document: doc,
    location: { href: 'https://www.twitch.tv/videos/123456', origin: 'https://www.twitch.tv', pathname: '/videos/123456' },
    history: { pushState: () => {}, replaceState: () => {} },
    AudioContext: AudioContextMock,
    HTMLInputElement: class {},
    MutationObserver: class { observe() {} disconnect() {} },
    URL: URLMock,
    navigator: {},
    __twitchTweaksExt: {
      getConfig: () => ({ ...extCfg }),
      onConfigChange: (fn) => { cfgListeners.add(fn); return () => cfgListeners.delete(fn) },
      prepareScreenshotDownload: async (filename, subfolder) => {
        prepCalls.push({ filename, subfolder })
        return { ok: true }
      },
    },
    fetch: async () => ({
      ok: true,
      json: async () => ({ data: { video: { id: '123456', broadcastType: 'ARCHIVE', createdAt: new Date(startMs).toISOString() } } }),
    }),
  }
  win.window = win
  win.globalThis = win

  const fakeTimers = createFakeTimers()
  const consoleMock = {
    log: console.log,
    warn: (...args) => { throw new Error(`Unexpected console.warn: ${args.join(' ')}`) },
  }
  runScript('content/player-tweaks.js', {
    ...win,
    setTimeout: fakeTimers.setTimeout,
    clearTimeout: fakeTimers.clearTimeout,
    setInterval: fakeTimers.setInterval,
    clearInterval: fakeTimers.clearInterval,
    requestAnimationFrame: (fn) => { fn(); return 1 },
    cancelAnimationFrame: () => {},
    Event: class { constructor(t) { this.type = t } },
    AbortSignal: undefined,
    console: consoleMock,
    Date,
    Intl,
    URL: win.URL,
    Blob: class {},
  })

  await flushMicrotasks()

  assert.equal(htmlEl.dataset.twtHideExtras, 'true')
  assert.ok(controls.querySelector('[data-twitch-player-tweaks="screenshot"]'))
  const clockEl = seekbarGroup.querySelector('[data-twitch-player-tweaks="vod-clock"]')
  assert.ok(clockEl)
  assert.match(clockEl.textContent, /^\(2026\/12\/13 10:00:10\)$/)

  // Trigger wheel to enable gain (2 * 0.55 or 3 * 0.55)
  player.dispatchEvent({
    type: 'wheel',
    deltaY: -100,
    ctrlKey: false,
    preventDefault: () => {},
    stopPropagation: () => {},
  })
  assert.ok(gainNodeRef)
  assert.ok(Math.abs(gainNodeRef.gain.value - 1.65) < 1e-9)

  // Live update: change vodClockFormat to 4, maxVolumeGain to 2, hideClipAndExtensions to false
  extCfg = { ...extCfg, vodClockFormat: 4, maxVolumeGain: 2, hideClipAndExtensions: false }
  for (const fn of cfgListeners) fn(extCfg)
  assert.equal(htmlEl.dataset.twtHideExtras, 'false')
  assert.match(clockEl.textContent, /^\(Sun 13\/12\/2026 10:00:10\)$/)
  assert.ok(Math.abs(gainNodeRef.gain.value - 1.1) < 1e-9)

  // Disable wheelVolumeEnabled resets gain to 1 without disconnecting audio and hides volume bar
  const volumeBarEl = player.querySelector('.twitch-player-tweaks-volume-bar')
  assert.equal(volumeBarEl.dataset.visible, 'true')
  extCfg = { ...extCfg, wheelVolumeEnabled: false }
  for (const fn of cfgListeners) fn(extCfg)
  assert.equal(gainNodeRef.gain.value, 1)
  assert.equal(volumeBarEl.dataset.visible, 'false')

  // Disable screenshotEnabled removes screenshot slot, re-enable restores it
  extCfg = { ...extCfg, screenshotEnabled: false }
  for (const fn of cfgListeners) fn(extCfg)
  assert.equal(controls.querySelector('[data-twitch-player-tweaks="screenshot"]'), null)

  extCfg = { ...extCfg, screenshotEnabled: true }
  for (const fn of cfgListeners) fn(extCfg)
  const shotBtn = controls.querySelector('[data-twitch-player-tweaks="screenshot"]')
  assert.ok(shotBtn)

  // Screenshot click calls prepareScreenshotDownload before clicking <a download>
  win.document.createElement = (t) => {
    const e = new El(t)
    if (t === 'canvas') {
      e.getContext = () => ({ drawImage: () => {} })
      e.toBlob = (cb) => cb(new Blob())
    }
    return e
  }
  shotBtn.dispatchEvent({ type: 'click' })
  await flushMicrotasks()
  assert.equal(prepCalls.length, 1)
  assert.equal(prepCalls[0].subfolder, 'ScreenShot')
  assert.equal(downloadClicks.length, 1)

  // Turning off wheelVolumeEnabled while live catchup is active preserves '追直播中' bar
  win.location.href = 'https://www.twitch.tv/shroud'
  win.location.pathname = '/shroud'
  video.duration = Infinity
  video.currentTime = 0
  video.buffered = { length: 1, start: () => 0, end: () => 5 }
  video.paused = false
  video.ended = false
  extCfg = { ...extCfg, wheelVolumeEnabled: true, liveCatchupEnabled: true }
  for (const fn of cfgListeners) fn(extCfg)
  const liveBtn = controls.querySelector('[data-twitch-player-tweaks="live-catchup"]')
  assert.ok(liveBtn)
  liveBtn.dispatchEvent({ type: 'click' })
  assert.equal(volumeBarEl.dataset.visible, 'true')
  assert.equal(volumeBarEl.textContent, '追直播中')
  extCfg = { ...extCfg, wheelVolumeEnabled: false }
  for (const fn of cfgListeners) fn(extCfg)
  assert.equal(volumeBarEl.dataset.visible, 'true')
  assert.equal(volumeBarEl.textContent, '追直播中')

  // Late-mounted settings button repositions existing live-catchup slot right after settingsSlot
  const settingsSlot = controls.insertBefore(new El('div'), controls.children[0])
  const settingsBtn = settingsSlot.appendChild(new El('div')).appendChild(new El('button'))
  settingsBtn.setAttribute('data-a-target', 'player-settings-button')
  for (const fn of cfgListeners) fn(extCfg)
  const liveSlotEl = controls.children.find((c) => c.dataset?.twitchPlayerTweaksSlot === 'live-catchup')
  assert.equal(liveSlotEl?.previousElementSibling, settingsSlot)

  // VOD clock updates immediately when vodClockFormat changes even at the same second
  win.location.href = 'https://www.twitch.tv/videos/123456'
  win.location.pathname = '/videos/123456'
  video.duration = 3600
  extCfg = { ...extCfg, vodClockEnabled: true, vodClockFormat: 2 }
  for (const fn of cfgListeners) fn(extCfg)
  const vodClockEl = seekbarGroup.querySelector('[data-twitch-player-tweaks="vod-clock"]')
  assert.ok(vodClockEl)
  assert.match(vodClockEl.textContent, /^\(12\/13\/2026 10:00:10\)$/)
  extCfg = { ...extCfg, vodClockFormat: 1 }
  for (const fn of cfgListeners) fn(extCfg)
  assert.match(vodClockEl.textContent, /^\(2026\/12\/13 10:00:10\)$/)

  extCfg = { ...extCfg, playerEnabled: false }
  for (const fn of cfgListeners) fn(extCfg)
  assert.equal(volumeBarEl.dataset.visible, 'false')
})

test('player-tweaks skips DOM injection and wheel listeners when playerEnabled is false at cold start', async () => {
  let extCfg = { ...configApi.DEFAULT_EXT_CONFIG, playerEnabled: false }
  const cfgListeners = new Set()

  class El {
    constructor(tag = 'div') {
      this.tagName = tag
      this.nodeType = 1
      this.children = []
      this.attrs = new Map()
      this.dataset = {}
      this.style = { setProperty: () => {}, removeProperty: () => {} }
      this.listeners = new Map()
      this._hidden = false
      this.textContent = ''
    }
    get hidden() { return this._hidden }
    set hidden(v) { this._hidden = Boolean(v) }
    get isConnected() { return true }
    get parentElement() { return this._parent || null }
    set parentElement(p) { this._parent = p }
    get previousElementSibling() {
      const sibs = this.parentElement?.children
      if (!sibs) return null
      const idx = sibs.indexOf(this)
      return idx > 0 ? sibs[idx - 1] : null
    }
    appendChild(c) { c.remove?.(); c._parent = this; this.children.push(c); return c }
    insertBefore(c, ref) {
      c.remove?.(); c._parent = this
      const i = ref ? this.children.indexOf(ref) : -1
      if (i === -1) this.children.push(c); else this.children.splice(i, 0, c)
      return c
    }
    remove() {
      if (!this._parent) return
      const i = this._parent.children.indexOf(this)
      if (i !== -1) this._parent.children.splice(i, 1)
      this._parent = null
    }
    cloneNode() {
      const c = new El(this.tagName)
      c.className = this.className
      c.attrs = new Map(this.attrs)
      return c
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v))
      if (k === 'class') this.className = String(v)
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
        this.dataset[camel] = String(v)
      }
      if (k === 'hidden') this._hidden = true
    }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null }
    removeAttribute(k) { this.attrs.delete(k); if (k === 'hidden') this._hidden = false }
    hasAttribute(k) { return this.attrs.has(k) }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, [])
      this.listeners.get(type).push(fn)
    }
    removeEventListener() {}
    closest(sel) {
      if (sel.split(',').some((s) => this.matches(s.trim()))) return this
      return this.parentElement?.closest?.(sel) || null
    }
    contains(node) { return node === this || this.children.some((c) => c.contains(node)) }
    matches(sel) {
      return sel.split(',').some((p) => {
        p = p.trim()
        if (p.includes('player-theatre-mode-button')) return this.getAttribute('data-a-target') === 'player-theatre-mode-button'
        if (p.includes('player-settings-button')) return this.getAttribute('data-a-target') === 'player-settings-button'
        if (p.includes('video-player')) return this.getAttribute('data-a-target') === 'video-player'
        if (p.includes('twitch-player-tweaks-slot')) {
          const m = p.match(/\[data-twitch-player-tweaks-slot="([^"]+)"\]/)
          if (m) return this.getAttribute('data-twitch-player-tweaks-slot') === m[1] || this.dataset.twitchPlayerTweaksSlot === m[1]
        }
        if (p.includes('twitch-player-tweaks')) {
          const m = p.match(/\[data-twitch-player-tweaks="([^"]+)"\]/)
          if (m) return this.getAttribute('data-twitch-player-tweaks') === m[1] || this.dataset.twitchPlayerTweaks === m[1]
        }
        if (p.startsWith('.')) return (this.className || '').split(/\s+/).includes(p.slice(1))
        return p.toLowerCase() === this.tagName.toLowerCase()
      })
    }
    querySelectorAll(sel) {
      return this.children
        .filter((c) => c.nodeType === 1)
        .flatMap((c) => [...(c.matches(sel) ? [c] : []), ...c.querySelectorAll(sel)])
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null }
  }

  const htmlEl = new El('html')
  const head = htmlEl.appendChild(new El('head'))
  const body = htmlEl.appendChild(new El('body'))
  const player = body.appendChild(new El('div'))
  player.setAttribute('data-a-target', 'video-player')
  const controls = player.appendChild(new El('div'))
  controls.className = 'player-controls__right-control-group'
  const theaterBtn = controls.appendChild(new El('div')).appendChild(new El('div')).appendChild(new El('button'))
  theaterBtn.setAttribute('data-a-target', 'player-theatre-mode-button')
  const video = player.appendChild(new El('video'))
  video.videoWidth = 1920
  video.videoHeight = 1080
  video.volume = 0.5

  const doc = {
    head,
    body,
    documentElement: htmlEl,
    createElement: (t) => new El(t),
    createElementNS: (_ns, t) => new El(t),
    querySelectorAll: (sel) => htmlEl.querySelectorAll(sel),
    querySelector: (sel) => htmlEl.querySelector(sel),
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  const sideNavNode = body.appendChild(new El('div'))
  sideNavNode.className = 'side-nav'
  const sideNavChild = sideNavNode.appendChild(new El('div'))
  let playerBodyObserver = null
  const win = {
    document: doc,
    location: { href: 'https://www.twitch.tv/shroud', origin: 'https://www.twitch.tv', pathname: '/shroud' },
    history: { pushState: () => {}, replaceState: () => {} },
    HTMLInputElement: class {},
    MutationObserver: class {
      constructor(cb) { this.cb = cb }
      observe(target) { if (target === body) playerBodyObserver = this.cb }
      disconnect() {}
    },
    URL,
    navigator: {},
    __twitchTweaksExt: {
      getConfig: () => ({ ...extCfg }),
      onConfigChange: (fn) => { cfgListeners.add(fn); return () => cfgListeners.delete(fn) },
    },
  }
  win.window = win
  win.globalThis = win
  const fakeTimers = createFakeTimers()
  runScript('content/player-tweaks.js', {
    ...win,
    setTimeout: fakeTimers.setTimeout,
    clearTimeout: fakeTimers.clearTimeout,
    setInterval: fakeTimers.setInterval,
    clearInterval: fakeTimers.clearInterval,
    requestAnimationFrame: (fn) => { fn(); return 1 },
    cancelAnimationFrame: () => {},
    console,
    Date,
    Intl,
  })
  await flushMicrotasks()

  assert.equal(htmlEl.dataset.twtHideExtras, 'false')
  assert.equal(player.querySelector('.twitch-player-tweaks-volume-bar'), null)
  assert.equal(player.querySelector('.twitch-player-tweaks-tooltip'), null)
  assert.equal(controls.querySelector('[data-twitch-player-tweaks="screenshot"]'), null)
  assert.equal(Boolean(player.listeners.get('wheel')?.length), false)

  extCfg = { ...extCfg, playerEnabled: true }
  for (const fn of cfgListeners) fn(extCfg)
  assert.ok(controls.querySelector('[data-twitch-player-tweaks="screenshot"]'))
  assert.ok(player.querySelector('.twitch-player-tweaks-volume-bar'))
  assert.ok((player.listeners.get('wheel')?.length || 0) >= 1)

  const timersBeforeSideNavMutation = fakeTimers.count()
  playerBodyObserver([{ addedNodes: [sideNavChild], removedNodes: [], target: sideNavNode }])
  assert.equal(fakeTimers.count(), timersBeforeSideNavMutation)
})

// =========================================================================
// 6. content/chat-tweaks.js
// =========================================================================
test('chat-tweaks gates hooks on chatEnabled, syncs storage, and updates watch status', async () => {
  let extCfg = { ...configApi.DEFAULT_EXT_CONFIG }
  const cfgListeners = new Set()
  const syncListeners = new Set()
  const savedCalls = { chatSettings: [], favoriteEmotes: [], pinnedStreamers: [] }
  const statusCalls = []
  let nowPerf = 1000

  class El {
    constructor(tag = 'div') {
      this.tagName = tag
      this.nodeType = 1
      this.children = []
      this.attrs = new Map()
      this.listeners = new Map()
      this.style = {
        _props: new Map(),
        setProperty(k, v) { this._props.set(k, String(v)); this[k] = String(v) },
        getPropertyValue(k) { return this._props.get(k) || '' },
        removeProperty(k) { this._props.delete(k); delete this[k] },
      }
      this.disabled = false
      this.hidden = false
      this.checked = false
      this.value = ''
      this._textContent = ''
      this.className = ''
      this.scrollHeight = 100
      this.clientHeight = 100
      this.scrollTop = 0
    }
    get attributes() {
      const attrs = new Map(this.attrs)
      if (this.className) attrs.set('class', this.className)
      return [...attrs].map(([name, value]) => ({ name, value }))
    }
    get innerHTML() {
      return this._textContent || this.children.map((c) => `<${c.tagName}>${c.innerHTML}</${c.tagName}>`).join('')
    }
    get textContent() {
      return (this._textContent || '') + this.children.map((c) => c.textContent).join('')
    }
    set textContent(v) {
      this._textContent = String(v)
      this.replaceChildren()
    }
    get firstChild() { return this.children[0] || null }
    get childNodes() {
      return [...(this._textContent ? [{ nodeType: 3, textContent: this._textContent }] : []), ...this.children]
    }
    get lastElementChild() { return this.children.at(-1) || null }
    get nextElementSibling() {
      const sibs = this.parentElement?.children
      if (!sibs) return null
      const idx = sibs.indexOf(this)
      return idx !== -1 ? (sibs[idx + 1] || null) : null
    }
    get isConnected() {
      let cur = this
      while (cur) {
        if (cur === doc || cur === htmlEl) return true
        cur = cur.parentElement
      }
      return false
    }
    get classList() {
      const self = this
      const list = () => new Set((self.className || '').split(/\s+/).filter(Boolean))
      const commit = (set) => { self.className = [...set].join(' ') }
      return {
        contains: (name) => list().has(name),
        add: (...names) => { const s = list(); for (const n of names) s.add(n); commit(s) },
        remove: (...names) => { const s = list(); for (const n of names) s.delete(n); commit(s) },
        toggle: (name, force) => {
          const s = list()
          const next = force === undefined ? !s.has(name) : !!force
          if (next) s.add(name); else s.delete(name)
          commit(s)
          return next
        },
      }
    }
    appendChild(c) { c.remove?.(); c.parentElement = this; this.children.push(c); return c }
    insertBefore(c, ref) {
      if (!ref) return this.appendChild(c)
      c.remove?.()
      const i = this.children.indexOf(ref)
      if (i === -1) this.children.push(c)
      else this.children.splice(i, 0, c)
      c.parentElement = this
      return c
    }
    remove() {
      if (this.parentElement) {
        this.parentElement.children = this.parentElement.children.filter((c) => c !== this)
        this.parentElement = null
      }
    }
    replaceChildren(...nodes) {
      for (const c of [...this.children]) c.remove?.()
      this.children.length = 0
      for (const node of nodes) {
        if (typeof node === 'string') this._textContent += node
        else if (node) this.appendChild(node)
      }
    }
    replaceWith(node) {
      const parent = this.parentElement
      if (!parent || !node) return
      const idx = parent.children.indexOf(this)
      node.remove?.()
      node.parentElement = parent
      if (idx === -1) parent.children.push(node)
      else parent.children.splice(idx, 1, node)
      this.parentElement = null
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v))
      if (k === 'class') this.className = String(v)
      if (k === 'id') this.id = String(v)
    }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null }
    hasAttribute(k) { return this.attrs.has(k) }
    removeAttribute(k) { this.attrs.delete(k) }
    contains(t) { return Boolean(t && (t === this || this.children.some((c) => c === t || c.contains?.(t)))) }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, [])
      this.listeners.get(type).push(fn)
    }
    dispatchEvent(evt) {
      for (const fn of this.listeners.get(evt.type) || []) fn(evt)
    }
    cloneNode(deep = false) {
      const copy = new El(this.tagName)
      for (const [k, v] of this.attrs.entries()) copy.setAttribute(k, v)
      copy._textContent = this._textContent
      if (deep) {
        for (const c of this.children) copy.appendChild(c.cloneNode(true))
      }
      return copy
    }
    getBoundingClientRect() { return this._rect || { left: 0, top: 0, right: 340, bottom: 500, width: 340, height: 500 } }
    matches(sel) {
      const matchAtom = (el, p) => {
        if (!el || el.nodeType !== 1) return false
        if (!p || p === '*') return true
        if (p.startsWith('#')) return el.id === p.slice(1) || el.getAttribute('id') === p.slice(1)
        if (p.startsWith('.')) return (el.className || '').split(/\s+/).includes(p.slice(1))
        const attr = p.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/)
        if (attr) return attr[2] === undefined ? el.attrs.has(attr[1]) : el.getAttribute(attr[1]) === attr[2]
        const tagAttr = p.match(/^([a-z0-9-]+)\[([^=\]]+)(?:="([^"]*)")?\]$/i)
        if (tagAttr) return el.tagName === tagAttr[1].toLowerCase() && (tagAttr[3] === undefined ? el.attrs.has(tagAttr[2]) : el.getAttribute(tagAttr[2]) === tagAttr[3])
        const tagClass = p.match(/^([a-z0-9-]+)\.([a-z0-9_-]+)$/i)
        if (tagClass) return el.tagName === tagClass[1].toLowerCase() && (el.className || '').split(/\s+/).includes(tagClass[2])
        return p.toLowerCase() === el.tagName.toLowerCase()
      }
      return sel.split(',').some((branch) => {
        const parts = branch.trim().split(/\s+/).filter(Boolean)
        if (!parts.length) return false
        if (!matchAtom(this, parts[parts.length - 1])) return false
        let cur = this.parentElement
        for (let i = parts.length - 2; i >= 0; i--) {
          while (cur && !matchAtom(cur, parts[i])) cur = cur.parentElement
          if (!cur) return false
          cur = cur.parentElement
        }
        return true
      })
    }
    closest(sel) { return this.matches(sel) ? this : (this.parentElement?.closest?.(sel) || null) }
    querySelectorAll(sel) {
      return this.children
        .filter((c) => c.nodeType === 1)
        .flatMap((c) => [...(c.matches(sel) ? [c] : []), ...c.querySelectorAll(sel)])
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null }
  }

  const htmlEl = new El('html')
  const head = htmlEl.appendChild(new El('head'))
  const body = htmlEl.appendChild(new El('body'))

  const streamChat = body.appendChild(new El('div'))
  streamChat.className = 'stream-chat'
  const header = streamChat.appendChild(new El('div'))
  header.className = 'stream-chat-header'
  const scroller = streamChat.appendChild(new El('div'))
  scroller.setAttribute('data-a-target', 'chat-scroller')

  const doc = {
    readyState: 'complete',
    hidden: false,
    title: 'shroud - Twitch',
    head,
    body,
    documentElement: htmlEl,
    cookie: '',
    createElement: (t) => new El(t),
    createElementNS: (_ns, t) => new El(t),
    createTextNode: (t) => ({ nodeType: 3, textContent: t, remove: () => {} }),
    querySelector: (sel) => htmlEl.querySelector(sel),
    querySelectorAll: (sel) => htmlEl.querySelectorAll(sel),
    addEventListener: () => {},
  }

  class MessageEventMock {
    constructor(data, target) {
      this._data = data
      this.target = target
    }
  }
  Object.defineProperty(MessageEventMock.prototype, 'data', {
    configurable: true,
    enumerable: true,
    get() { return this._data },
  })

  let currentPath = '/shroud'
  const localMap = new Map()
  const vodPayload = () => ({
    data: {
      video: {
        comments: {
          edges: [
            {
              node: {
                message: {
                  fragments: [
                    { text: '中文 ' },
                    {
                      text: 'Kappa',
                      emote: { __typename: 'EmbeddedEmote', emoteID: '25', from: 99, id: '25;99;103' },
                    },
                  ],
                },
              },
            },
          ],
        },
      },
    },
  })
  const baseFetch = async (_url, init = {}) => {
    const bodyText = typeof init?.body === 'string' ? init.body : ''
    if (bodyText.includes('users(logins:')) {
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({
          data: {
            users: [
              {
                login: 'old_live_pin',
                displayName: '老實況主',
                profileImageURL: 'https://static-cdn.jtvnw.net/jtv_user_pictures/live-70x70.png',
                stream: { id: 's1', viewersCount: 12345, game: { displayName: 'Just Chatting' } },
              },
              {
                login: 'old_offline_pin',
                displayName: '老離線台',
                profileImageURL: 'https://static-cdn.jtvnw.net/jtv_user_pictures/off-70x70.png',
                stream: null,
              },
            ],
          },
        }),
      }
    }
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: { delete: () => {} },
      clone: () => ({ text: async () => JSON.stringify(vodPayload()) }),
    }
  }

  class ResponseMock {
    constructor(body, init = {}) {
      this._body = body
      this.status = init.status || 200
      this.statusText = init.statusText || 'OK'
      this.headers = init.headers || {}
    }
    async json() { return JSON.parse(this._body) }
    async text() { return this._body }
  }

  let chatBodyObserver = null
  const winListeners = new Map()
  const win = {
    document: doc,
    location: {
      get href() { return `https://www.twitch.tv${currentPath}` },
      get pathname() { return currentPath },
    },
    history: { pushState: () => {}, replaceState: () => {} },
    localStorage: {
      getItem: (k) => (localMap.has(k) ? localMap.get(k) : null),
      setItem: (k, v) => localMap.set(k, String(v)),
    },
    MessageEvent: MessageEventMock,
    Response: ResponseMock,
    MutationObserver: class {
      constructor(cb) { this.cb = cb }
      observe(target) { if (target === body) chatBodyObserver = this.cb }
      disconnect() {}
    },
    fetch: baseFetch,
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, [])
      winListeners.get(type).push(fn)
    },
    dispatchEvent: (evt) => {
      for (const fn of winListeners.get(evt.type) || []) fn(evt)
    },
    getComputedStyle: (el) => {
      if (el?.matches?.('[data-a-target="side-nav-title"]')) {
        return { fontFamily: 'Inter, sans-serif', fontSize: '14px', fontWeight: '600', lineHeight: '15.4px', color: 'rgb(239, 239, 241)' }
      }
      if (el?.tagName === 'span' && el.parentElement?.matches?.('[data-a-target="side-nav-live-status"]')) {
        return { fontFamily: 'Inter, sans-serif', fontSize: '14px', fontWeight: '400', lineHeight: '19.6px', color: 'rgb(239, 239, 241)' }
      }
      if (el?.tagName === 'p' && el.parentElement?.matches?.('.side-nav-card__metadata')) {
        return { fontFamily: 'Inter, sans-serif', fontSize: '14px', fontWeight: '400', lineHeight: '19.6px', color: 'rgb(211, 211, 217)' }
      }
      if (el?.matches?.('.side-nav-card__title, .side-nav-card__live-status, [data-a-target="side-nav-live-status"]')) {
        return { fontFamily: 'Inter, sans-serif', fontSize: '14px', fontWeight: '400', lineHeight: '19.6px', color: 'rgb(191, 148, 255)' }
      }
      return { fontFamily: 'Inter, sans-serif', fontSize: '14px', fontWeight: '400', lineHeight: '19.6px', color: 'rgb(239, 239, 241)' }
    },
    __twitchTweaksExt: {
      getConfig: () => ({ ...extCfg }),
      getSyncedData: () => ({
        chatSettings: { ...configApi.DEFAULT_CHAT_SETTINGS, watchUsers: ['mod_friend'] },
        pinnedStreamers: ['shroud'],
        favoriteEmotes: [{ code: 'Kappa', id: '25', src: 'https://static-cdn.jtvnw.net/emoticons/v2/25/default/dark/1.0', srcset: '' }],
        hydrated: true,
      }),
      onConfigChange: (fn) => { cfgListeners.add(fn); return () => cfgListeners.delete(fn) },
      onStorageSync: (fn) => { syncListeners.add(fn); return () => syncListeners.delete(fn) },
      saveChatSettings: (v) => savedCalls.chatSettings.push(v),
      saveFavoriteEmotes: (v) => savedCalls.favoriteEmotes.push(v),
      savePinnedStreamers: (v) => savedCalls.pinnedStreamers.push(v),
      updateWatchStatus: (channel, count) => statusCalls.push({ channel, count }),
    },
  }
  win.window = win
  win.globalThis = win

  const fakeTimers = createFakeTimers()
  runScript('content/chat-tweaks.js', {
    ...win,
    performance: { now: () => nowPerf },
    setTimeout: fakeTimers.setTimeout,
    clearTimeout: fakeTimers.clearTimeout,
    setInterval: fakeTimers.setInterval,
    clearInterval: fakeTimers.clearInterval,
    console,
    Date,
    URL,
  })

  // Trigger storage sync hydration so globalSettings picks up watchUsers & watchDesktopNotify
  for (const fn of syncListeners) fn({ changedKeys: ['chatSettings', 'favoriteEmotes', 'pinnedStreamers'] })

  const styleEl = head.children.find((el) => el.id === 'twt-chat-tweaks-style')
  assert.ok(styleEl)
  assert.equal(styleEl.disabled, false)

  // IRC CLEARMSG hook strips deleted message event while enabled
  const ircTarget = { url: 'wss://irc-ws.chat.twitch.tv', readyState: 1, send: () => {} }
  const clearEvt1 = new MessageEventMock('@target-msg-id=m1;login=someone :tmi.twitch.tv CLEARMSG #shroud :bad msg', ircTarget)
  assert.equal(clearEvt1.data, '')

  // IRC JOIN for watched user updates watch status badge
  const watchJoinEvt = new MessageEventMock(':mod_friend!mod_friend@mod_friend.tmi.twitch.tv JOIN #shroud', ircTarget)
  assert.equal(watchJoinEvt.data, '')
  assert.ok(statusCalls.some((s) => s.channel === 'shroud' && s.count === 1))

  // Watch tab keeps only last-check time and compact refresh button; desktop notify/note/controls removed
  assert.equal(doc.querySelector('.ttc-watch-note'), null)
  assert.equal(doc.querySelector('.ttc-watch-controls'), null)
  assert.equal(doc.querySelector('[name="watch-sound"]'), null)
  assert.equal(doc.querySelector('[name="watch-desktop-notify"]'), null)
  assert.equal(doc.querySelector('.ttc-watch-sound-test'), null)
  assert.ok(doc.querySelector('.ttc-watch-meta-row'))
  assert.ok(doc.querySelector('.ttc-watch-refresh'))
  assert.match(styleEl.textContent, /\.ttc-roles\s*\{[^}]*flex-wrap:\s*nowrap;/)
  assert.match(styleEl.textContent, /\.ttc-panel \.ttc-watch-refresh\s*\{[^}]*min-block-size:\s*22px;/)
  assert.match(styleEl.textContent, /\.ttc-pin-streamer-btn\s*\{/)
  assert.match(styleEl.textContent, /\.ttc-self-mention-line\s*\{[^}]*#f43f5e/)
  assert.ok(styleEl.textContent.includes('.ttc-self-mention-line .mention-fragment:not(.mention-fragment--recipient):not(.mention-fragment--sender)'))
  assert.ok(styleEl.textContent.includes('.ttc-vod-mention-line .mention-fragment:not(.mention-fragment--recipient):not(.mention-fragment--sender)'))
  assert.match(styleEl.textContent, /\.tw-root--theme-light[^{]*\.ttc-self-mention-line\s+\.mention-fragment:not\(\.mention-fragment--recipient\):not\(\.mention-fragment--sender\)\s*\{[^}]*#be123c/)
  assert.equal(styleEl.textContent.includes('.ttc-virtual-pin-'), false)
  assert.equal(styleEl.textContent.includes('.ttc-toggle[data-watch-online="true"]'), false)
  assert.equal(styleEl.textContent.includes('ttc-watch-pulse'), false)

  // Style A message panel + segmented view switcher + inline search clear button
  const viewSwitch = doc.querySelector('.ttc-view-switch')
  const viewMsgsBtn = doc.querySelector('.ttc-view-messages')
  const viewTargetsBtn = doc.querySelector('.ttc-target-summary')
  const targetSettingsEl = doc.querySelector('.ttc-targets')
  const msgSearchWrap = doc.querySelector('.ttc-message-search')
  const msgSearchInput = doc.querySelector('[name="search-messages"]')
  const msgSearchClear = doc.querySelector('.ttc-search-clear')
  assert.ok(viewSwitch && viewMsgsBtn && viewTargetsBtn && msgSearchClear)
  assert.equal(viewMsgsBtn.textContent, '篩選訊息')
  assert.equal(viewTargetsBtn.textContent, '目標設定')
  assert.equal(viewMsgsBtn.getAttribute('aria-pressed'), 'true')
  assert.equal(viewTargetsBtn.getAttribute('aria-pressed'), 'false')
  assert.equal(targetSettingsEl.hidden, true)
  assert.equal(msgSearchClear.hidden, true)

  viewTargetsBtn.dispatchEvent({ type: 'click' })
  assert.equal(targetSettingsEl.hidden, false)
  assert.equal(msgSearchWrap.hidden, true)
  assert.equal(viewTargetsBtn.getAttribute('aria-pressed'), 'true')
  assert.equal(viewTargetsBtn.getAttribute('aria-expanded'), 'true')
  assert.equal(viewMsgsBtn.getAttribute('aria-pressed'), 'false')

  viewMsgsBtn.dispatchEvent({ type: 'click' })
  assert.equal(targetSettingsEl.hidden, true)
  assert.equal(msgSearchWrap.hidden, false)
  assert.equal(viewMsgsBtn.getAttribute('aria-pressed'), 'true')

  msgSearchInput.value = 'raiki'
  msgSearchInput.dispatchEvent({ type: 'input' })
  assert.equal(msgSearchClear.hidden, false)
  msgSearchClear.dispatchEvent({ type: 'click' })
  assert.equal(msgSearchInput.value, '')
  assert.equal(msgSearchClear.hidden, true)

  assert.match(styleEl.textContent, /\.ttc-view-switch\s*\{/)
  assert.match(styleEl.textContent, /\.ttc-panel \.ttc-latest\s*\{[^}]*border-radius:\s*999px;/)
  assert.match(styleEl.textContent, /\.ttc-replies-toggle\s*\{[^}]*border-radius:\s*999px;/)
  assert.equal(styleEl.textContent.includes('.ttc-toolbar button, .ttc-latest'), false)
  assert.match(styleEl.textContent, /\.ttc-panel \.ttc-watch-chip\s*\{/)

  // Toggling chat role checkboxes (Style B + Verified) persists settings, and replies checkbox is removed
  assert.equal(doc.querySelector('[name="replies"]'), null)
  assert.ok(doc.querySelector('[name="broadcaster"]'))
  assert.ok(doc.querySelector('[name="moderators"]'))
  assert.equal(doc.querySelectorAll('.ttc-roles .ttc-role-dot').length, 4)
  assert.equal(doc.querySelector('.ttc-mode-include').textContent, '包含 0')
  assert.equal(doc.querySelector('.ttc-mode-exclude').textContent, '排除 0')
  assert.equal(doc.querySelector('.ttc-mode-watch').textContent, '監控 1')

  // Style B high-density target list uses compact '×' remove button
  doc.querySelector('.ttc-mode-watch').dispatchEvent({ type: 'click' })
  const removeWatchBtn = doc.querySelector('.ttc-target-list .ttc-target-remove')
  assert.ok(removeWatchBtn)
  assert.equal(removeWatchBtn.textContent, '×')
  assert.equal(removeWatchBtn.getAttribute('aria-label'), '移除 mod_friend')
  assert.equal(removeWatchBtn.getAttribute('title'), '移除 mod_friend')
  doc.querySelector('.ttc-mode-include').dispatchEvent({ type: 'click' })

  const verifiedToggle = doc.querySelector('[name="verified"]')
  assert.ok(verifiedToggle)
  assert.equal(verifiedToggle.checked, true)
  verifiedToggle.checked = false
  verifiedToggle.dispatchEvent({ type: 'change' })
  assert.ok(savedCalls.chatSettings.length >= 1)
  assert.equal(savedCalls.chatSettings.at(-1).verified, false)
  assert.equal(savedCalls.chatSettings.at(-1).replies, true)

  const vipToggle = doc.querySelector('[name="vip"]')
  assert.ok(vipToggle)
  vipToggle.checked = false
  vipToggle.dispatchEvent({ type: 'change' })
  assert.equal(savedCalls.chatSettings.at(-1).vip, false)
  assert.equal(savedCalls.chatSettings.at(-1).verified, false)
  assert.equal(savedCalls.chatSettings.at(-1).replies, true)

  // Twitch Verified badge detection (UUID in src / srcset, localized alt) filters & highlights native lines
  const makeChatLine = ({ user, badgeSrc = '', badgeSrcset = '', badgeAlt = '', text = 'hi' }) => {
    const line = doc.createElement('div')
    line.className = 'chat-line__message'
    const header = line.appendChild(doc.createElement('div'))
    header.className = 'chat-line__username-container'
    if (badgeSrc || badgeSrcset || badgeAlt) {
      const badgeWrap = header.appendChild(doc.createElement('span'))
      badgeWrap.setAttribute('data-a-target', 'chat-badge')
      const badgeImg = badgeWrap.appendChild(doc.createElement('img'))
      if (badgeSrc) badgeImg.setAttribute('src', badgeSrc)
      if (badgeSrcset) badgeImg.setAttribute('srcset', badgeSrcset)
      if (badgeAlt) badgeImg.setAttribute('alt', badgeAlt)
    }
    const author = header.appendChild(doc.createElement('span'))
    author.setAttribute('data-a-target', 'chat-message-username')
    author.setAttribute('data-a-user', user)
    author.textContent = user
    const msgBody = line.appendChild(doc.createElement('span'))
    msgBody.setAttribute('data-a-target', 'chat-line-message-body')
    msgBody.textContent = text
    return line
  }

  const verifiedSrcLine = makeChatLine({
    user: 'partner_src',
    badgeSrc: 'https://static-cdn.jtvnw.net/badges/v1/d12a2e27-16f6-41d0-ab77-b780518f00a3/1',
    text: 'hello from partner src',
  })
  const verifiedSrcsetLine = makeChatLine({
    user: 'partner_srcset',
    badgeSrcset: 'https://static-cdn.jtvnw.net/badges/v1/d12a2e27-16f6-41d0-ab77-b780518f00a3/2 2x',
    text: 'hello from partner srcset',
  })
  const verifiedAltLine = makeChatLine({
    user: 'partner_alt',
    badgeSrc: 'https://example.com/custom-badge.png',
    badgeAlt: '已驗證',
    text: 'hello from partner alt',
  })
  const regularLine = makeChatLine({ user: 'regular_viewer', text: 'normal viewer message' })
  for (const el of [verifiedSrcLine, verifiedSrcsetLine, verifiedAltLine, regularLine]) scroller.appendChild(el)

  // Isolate to Verified-only filtering and enable filter view
  doc.querySelector('[name="broadcaster"]').checked = false
  doc.querySelector('[name="moderators"]').checked = false
  verifiedToggle.checked = true
  verifiedToggle.dispatchEvent({ type: 'change' })
  doc.querySelector('.ttc-toggle').dispatchEvent({ type: 'click' })

  const filteredItems = doc.querySelectorAll('.ttc-list .ttc-message')
  assert.equal(filteredItems.length, 3)
  assert.ok(filteredItems.some((item) => item.textContent.includes('partner_src')))
  assert.ok(filteredItems.some((item) => item.textContent.includes('partner_srcset')))
  assert.ok(filteredItems.some((item) => item.textContent.includes('partner_alt')))
  assert.equal(filteredItems.some((item) => item.textContent.includes('regular_viewer')), false)
  assert.equal(verifiedSrcLine.classList.contains('ttc-vod-target-line'), true)
  assert.equal(regularLine.classList.contains('ttc-vod-target-line'), false)

  // Unchecking Verified removes target highlight and clears Verified messages from active view
  verifiedToggle.checked = false
  verifiedToggle.dispatchEvent({ type: 'change' })
  assert.equal(verifiedSrcLine.classList.contains('ttc-vod-target-line'), false)
  assert.equal(doc.querySelectorAll('.ttc-list .ttc-message').length, 0)

  // Moderator badge detection supports UUID inside srcset regardless of alt localization
  const modSrcsetLine = makeChatLine({
    user: 'mod_via_srcset',
    badgeSrcset: 'https://static-cdn.jtvnw.net/badges/v1/3267646d-33f0-4b17-b3df-f923a41db1d0/2 2x',
    badgeAlt: 'ModRole',
    text: 'hello from mod srcset',
  })
  scroller.appendChild(modSrcsetLine)
  const modToggle = doc.querySelector('[name="moderators"]')
  modToggle.checked = true
  modToggle.dispatchEvent({ type: 'change' })
  assert.ok(doc.querySelectorAll('.ttc-list .ttc-message').some((item) => item.textContent.includes('mod_via_srcset')))
  modToggle.checked = false
  modToggle.dispatchEvent({ type: 'change' })

  // Close filter view and restore verified=true for subsequent checks
  doc.querySelector('.ttc-toggle').dispatchEvent({ type: 'click' })

  // Live DOM clone sanitizes unsafe link hrefs, badge attributes, and body image URLs
  const unsafeLine = doc.createElement('div')
  unsafeLine.className = 'chat-line__message'
  const unsafeHdr = unsafeLine.appendChild(doc.createElement('div'))
  unsafeHdr.className = 'chat-line__username-container'
  const badBadgeWrap = unsafeHdr.appendChild(doc.createElement('span'))
  badBadgeWrap.setAttribute('data-a-target', 'chat-badge')
  const badBadgeImg = badBadgeWrap.appendChild(doc.createElement('img'))
  badBadgeImg.setAttribute('src', 'javascript:evil()')
  badBadgeImg.setAttribute('alt', 'Verified')
  badBadgeImg.setAttribute('onclick', 'evil()')
  const unsafeAuthor = unsafeHdr.appendChild(doc.createElement('span'))
  unsafeAuthor.setAttribute('data-a-target', 'chat-message-username')
  unsafeAuthor.setAttribute('data-a-user', 'safe_verified')
  unsafeAuthor.textContent = 'safe_verified'
  const unsafeBody = unsafeLine.appendChild(doc.createElement('span'))
  unsafeBody.setAttribute('data-a-target', 'chat-line-message-body')
  const badLink = unsafeBody.appendChild(doc.createElement('a'))
  badLink.setAttribute('href', 'javascript:alert(1)')
  badLink.textContent = 'badlink'
  const goodLink = unsafeBody.appendChild(doc.createElement('a'))
  goodLink.setAttribute('href', 'https://example.com/ok')
  goodLink.textContent = 'goodlink'
  const badBodyImg = unsafeBody.appendChild(doc.createElement('img'))
  badBodyImg.setAttribute('src', 'javascript:alert(1)')
  badBodyImg.setAttribute('srcset', 'javascript:alert(2) 1x')
  badBodyImg.setAttribute('onclick', 'evil()')
  const goodBodyImg = unsafeBody.appendChild(doc.createElement('img'))
  goodBodyImg.setAttribute('src', 'https://static-cdn.jtvnw.net/emoticons/v2/425618/default/dark/1.0')
  scroller.appendChild(unsafeLine)
  verifiedToggle.checked = true
  verifiedToggle.dispatchEvent({ type: 'change' })
  doc.querySelector('.ttc-toggle').dispatchEvent({ type: 'click' })
  const clonedMsgs = doc.querySelectorAll('.ttc-list .ttc-message')
  const verifiedRow = clonedMsgs.find((m) => m.textContent.includes('safe_verified'))
  assert.ok(verifiedRow)
  const clonedImgs = verifiedRow.querySelectorAll('img')
  assert.equal(clonedImgs[0].getAttribute('src'), null)
  assert.equal(clonedImgs[0].getAttribute('onclick'), null)
  assert.equal(clonedImgs[1].getAttribute('src'), null)
  assert.equal(clonedImgs[1].getAttribute('srcset'), null)
  assert.equal(clonedImgs[1].getAttribute('onclick'), null)
  assert.equal(clonedImgs[2].getAttribute('src'), 'https://static-cdn.jtvnw.net/emoticons/v2/425618/default/dark/1.0')
  const clonedLinks = verifiedRow.querySelectorAll('a')
  assert.equal(clonedLinks[0].getAttribute('href'), null)
  assert.equal(clonedLinks[1].getAttribute('href'), 'https://example.com/ok')
  assert.equal(clonedLinks[1].target, '_blank')
  assert.equal(clonedLinks[1].rel, 'noopener noreferrer')
  doc.querySelector('.ttc-toggle').dispatchEvent({ type: 'click' })

  // Hydrated synced chatSettings overrides stale localStorage cache
  localMap.set('twitch-live-chat-tweaks-settings-v1', JSON.stringify({
    ...configApi.DEFAULT_CHAT_SETTINGS,
    users: ['stale_local_user'],
  }))
  win.__twitchTweaksExt.getSyncedData = () => ({
    chatSettings: { ...configApi.DEFAULT_CHAT_SETTINGS, users: ['synced_cloud_user'], watchUsers: ['mod_friend'] },
    pinnedStreamers: ['shroud'],
    favoriteEmotes: [],
    hydrated: true,
  })
  for (const fn of syncListeners) fn({ changedKeys: ['chatSettings'] })
  assert.equal(doc.querySelector('.ttc-mode-include').textContent, '包含 1')

  // VOD emote fetch offset fix works while enabled, bypasses when disabled
  currentPath = '/videos/987654'
  const patchedResp = await win.fetch('https://gql.twitch.tv/gql', {
    method: 'POST',
    body: JSON.stringify({ operationName: 'VideoCommentsByOffsetOrCursor' }),
  })
  const patchedData = await patchedResp.json()
  assert.equal(patchedData.data.video.comments.edges[0].node.message.fragments[1].emote.from, 3)

  // Older/unloaded pinned streamers render via virtual sidebar cards, promote when live, and deduplicate when native loads
  const sideNav = body.appendChild(doc.createElement('nav'))
  sideNav.className = 'side-nav'
  sideNav._rect = { left: 0, top: 50, right: 240, bottom: 765, width: 240, height: 715 }
  const followedSection = sideNav.appendChild(doc.createElement('div'))
  followedSection.setAttribute('data-test-selector', 'followed-section')
  const followedList = followedSection.appendChild(doc.createElement('div'))
  const makeSideNavRow = (login, live, hrefOverride = '') => {
    const row = followedList.appendChild(doc.createElement('div'))
    const card = row.appendChild(doc.createElement('div'))
    card.className = 'side-nav-card'
    const link = card.appendChild(doc.createElement('a'))
    link.setAttribute('href', hrefOverride || `/${login}`)
    link._rect = { left: 4, top: 300, right: 222, bottom: 340, width: 218, height: 40 }
    const av = link.appendChild(doc.createElement('div'))
    av.className = live ? 'side-nav-card__avatar' : 'side-nav-card__avatar side-nav-card__avatar--offline'
    av._rect = { left: 12, top: 305, right: 42, bottom: 335, width: 30, height: 30 }
    const titleWrap = link.appendChild(doc.createElement('div'))
    titleWrap.className = 'side-nav-card__title'
    const title = titleWrap.appendChild(doc.createElement('p'))
    title.setAttribute('data-a-target', 'side-nav-title')
    title.textContent = login
    title._rect = { left: 50, top: 310, right: 170, bottom: 328, width: 120, height: 18 }
    if (live) {
      const metaWrap = link.appendChild(doc.createElement('div'))
      metaWrap.className = 'side-nav-card__metadata'
      const gameP = metaWrap.appendChild(doc.createElement('p'))
      gameP.textContent = 'Just Chatting'
    }
    const statusBox = card.appendChild(doc.createElement('div'))
    statusBox.className = 'side-nav-card__live-status'
    statusBox.setAttribute('data-a-target', 'side-nav-live-status')
    statusBox._rect = { left: 174, top: 310, right: 214, bottom: 330, width: 40, height: 20 }
    const statusText = statusBox.appendChild(doc.createElement('span'))
    statusText.textContent = live ? '500' : '離線'
    return row
  }
  const liveOtherRow = makeSideNavRow('live_other', true)
  const recentOfflineRow = makeSideNavRow('recent_offline', false)
  const vodHrefOfflineRow = makeSideNavRow('snowwolf0627', false, '/snowwolf0627/videos?filter=all')

  const sortCalls = []
  let reactRenderCalls = 0
  const personalSectionInst = {
    props: {
      initialDisplayAmount: 5,
      sort: {
        type: 'viewers_desc',
        setSortType(next) {
          sortCalls.push(next)
          this.type = next
        },
      },
      section: {
        streams: [{ user: { login: 'live_other' } }, { user: { login: 'old_live_pin' } }],
        offlineChannels: [
          { user: { login: 'recent_offline' } },
          { user: { login: 'old_offline_pin' } },
          { user: { login: 'extra_off_1' } },
          { user: { login: 'extra_off_2' } },
          { user: { login: 'snowwolf0627' } },
        ],
      },
    },
    render() {
      reactRenderCalls++
      return this.props.section
    },
    forceUpdate() {
      return this.render()
    },
  }
  const origPersonalRender = personalSectionInst.render
  followedSection.__reactFiber$test = { return: { stateNode: personalSectionInst } }

  let dynamicPins = ['snowwolf0627', 'old_live_pin', 'old_offline_pin', 'extra_off_1', 'extra_off_2']
  win.__twitchTweaksExt.getSyncedData = () => ({
    chatSettings: { ...configApi.DEFAULT_CHAT_SETTINGS, users: ['synced_cloud_user'], watchUsers: ['mod_friend'] },
    pinnedStreamers: [...dynamicPins],
    favoriteEmotes: [{ code: 'Kappa', id: '25', src: 'https://static-cdn.jtvnw.net/emoticons/v2/25/default/dark/1.0', srcset: '' }],
    hydrated: true,
  })
  for (const fn of syncListeners) fn({ changedKeys: ['pinnedStreamers'] })
  await flushMicrotasks()

  // React PersonalSections render() is hooked to reorder arrays natively and expand initialDisplayAmount
  assert.equal(personalSectionInst._ttcRenderHooked, true)
  assert.ok(reactRenderCalls >= 1)
  assert.deepEqual(
    [...personalSectionInst.props.section.streams.map((item) => item.user.login)],
    ['old_live_pin', 'live_other'],
  )
  assert.deepEqual(
    [...personalSectionInst.props.section.offlineChannels.map((item) => item.user.login)],
    ['snowwolf0627', 'old_offline_pin', 'extra_off_1', 'extra_off_2', 'recent_offline'],
  )
  assert.equal(personalSectionInst.props.initialDisplayAmount, 6, 'expands 5 -> 2 streams + 4 pinned offline')
  assert.equal(followedList.classList.contains('ttc-followed-list'), false, 'React hook mode avoids CSS flex/order override')
  assert.equal(doc.querySelector('.ttc-virtual-pin-item'), null)
  assert.equal(doc.querySelector('.ttc-virtual-pin-tooltip'), null)
  assert.equal(liveOtherRow.style.order, '')
  assert.equal(recentOfflineRow.style.order, '')

  // Repeated render with unchanged inputs keeps exact array references without allocating
  const streamsRefBeforeRender = personalSectionInst.props.section.streams
  const offlineRefBeforeRender = personalSectionInst.props.section.offlineChannels
  personalSectionInst.render()
  assert.equal(personalSectionInst.props.section.streams, streamsRefBeforeRender)
  assert.equal(personalSectionInst.props.section.offlineChannels, offlineRefBeforeRender)

  // Expanded "Show more" state (displayAmount 17 > desired 7) is preserved when new live streams arrive
  personalSectionInst._reactInternals = {
    child: {
      memoizedProps: { initialDisplayAmount: 6, section: personalSectionInst.props.section },
      memoizedState: { memoizedState: 17 },
    },
  }
  personalSectionInst.props.section.streams = [...personalSectionInst.props.section.streams, { user: { login: 'live_new' } }]
  personalSectionInst.render()
  assert.equal(personalSectionInst.props.initialDisplayAmount, 6, 'does not change initialDisplayAmount and collapse expanded list')
  personalSectionInst.props.section.streams = personalSectionInst.props.section.streams.slice(0, 2)
  delete personalSectionInst._reactInternals

  // Viewer count mutation inside an already-pinned card does not rescan the sidebar
  const liveStatusSpan = liveOtherRow.querySelector('[data-a-target="side-nav-live-status"] span')
  liveStatusSpan.textContent = '501'
  const origSectionQsa = followedSection.querySelectorAll.bind(followedSection)
  let sidebarScanCount = 0
  followedSection.querySelectorAll = (sel) => { sidebarScanCount++; return origSectionQsa(sel) }
  chatBodyObserver([{ target: liveStatusSpan, addedNodes: [], removedNodes: [] }])
  assert.equal(sidebarScanCount, 0)
  followedSection.querySelectorAll = origSectionQsa

  // Clicking star on native card unpins immediately, triggers React forceUpdate + sort nudge, and shrinks initialDisplayAmount
  const snowBtn = vodHrefOfflineRow.querySelector('.ttc-pin-streamer-btn')
  assert.ok(snowBtn)
  assert.equal(snowBtn.getAttribute('aria-pressed'), 'true')
  const rendersBeforeUnpin = reactRenderCalls
  sortCalls.length = 0
  snowBtn.dispatchEvent({ type: 'click' })
  fakeTimers.runTimeouts((entry) => entry.delay === 10)
  assert.equal(savedCalls.pinnedStreamers.at(-1).includes('snowwolf0627'), false)
  assert.equal(snowBtn.getAttribute('aria-pressed'), 'false')
  assert.ok(reactRenderCalls > rendersBeforeUnpin)
  assert.deepEqual(sortCalls, ['recommended', 'viewers_desc'])
  assert.equal(personalSectionInst.props.initialDisplayAmount, 5)
  assert.deepEqual(
    [...personalSectionInst.props.section.offlineChannels.map((item) => item.user.login)],
    ['old_offline_pin', 'extra_off_1', 'extra_off_2', 'snowwolf0627', 'recent_offline'],
  )

  // Body observer ignores mutations inside live chat scroller without scheduling refresh
  const scrollerMsg = scroller.appendChild(doc.createElement('div'))
  const timersBeforeChatMutation = fakeTimers.count()
  chatBodyObserver([{ target: scrollerMsg, addedNodes: [scrollerMsg], removedNodes: [] }])
  assert.equal(fakeTimers.count(), timersBeforeChatMutation)

  // Re-pin 5 offline streamers (leave sort-nudge timer mid-flight) and verify disabling preserves original sort
  dynamicPins = ['snowwolf0627', 'old_live_pin', 'old_offline_pin', 'extra_off_1', 'extra_off_2', 'extra_off_3']
  personalSectionInst.props.section.offlineChannels.push({ user: { login: 'extra_off_3' } })
  for (const fn of syncListeners) fn({ changedKeys: ['pinnedStreamers'] })
  assert.equal(personalSectionInst.props.initialDisplayAmount, 7)
  assert.equal(personalSectionInst.props.sort.type, 'recommended', 'sort nudge temporarily toggled before 10ms restore')

  // Mount favorite emotes picker, verify native picker favorite marking skips non-matching buttons
  const picker = body.appendChild(doc.createElement('div'))
  picker.setAttribute('data-a-target', 'emote-picker')
  const pickerSearchInput = picker.appendChild(doc.createElement('input'))
  const pickerScroll = picker.appendChild(doc.createElement('div'))
  pickerScroll.className = 'emote-picker__scrollable-area'
  const emoteBtnFav = pickerScroll.appendChild(doc.createElement('button'))
  emoteBtnFav.setAttribute('data-a-target', 'emote-picker-emote')
  emoteBtnFav.setAttribute('data-a-emote-name', 'Kappa')
  const emoteBtnFavImg = emoteBtnFav.appendChild(doc.createElement('img'))
  emoteBtnFavImg.setAttribute('src', 'https://static-cdn.jtvnw.net/emoticons/v2/25/default/dark/1.0')
  const emoteBtnOther = pickerScroll.appendChild(doc.createElement('button'))
  emoteBtnOther.setAttribute('data-a-target', 'emote-picker-emote')
  emoteBtnOther.setAttribute('data-a-emote-name', 'PogChamp')
  const emoteBtnOtherImg = emoteBtnOther.appendChild(doc.createElement('img'))
  emoteBtnOtherImg.setAttribute('src', 'https://static-cdn.jtvnw.net/emoticons/v2/88/default/dark/1.0')
  for (const fn of syncListeners) fn({ changedKeys: ['favoriteEmotes'] })
  assert.ok(doc.querySelector('.ttc-fav-emotes'))
  assert.equal(emoteBtnFav.getAttribute('data-ttc-fav'), 'true')
  assert.equal(emoteBtnOther.getAttribute('data-ttc-fav'), null)

  // readMessage skips readDomReply when React fiber explicitly confirms reply: null, while keeping DOM reply when fiber is absent
  const fiberNoReplyLine = makeChatLine({ user: 'fiber_no_reply', text: 'no reply' })
  fiberNoReplyLine.__reactFiber$test = { memoizedProps: { message: { id: 'f1', user: { userLogin: 'fiber_no_reply' }, reply: null } } }
  const fakeReplyP = fiberNoReplyLine.appendChild(doc.createElement('p'))
  fakeReplyP.textContent = 'Replying to @synced_cloud_user: hello'
  scroller.appendChild(fiberNoReplyLine)

  const domReplyLine = makeChatLine({ user: 'dom_only_reply', text: 'hi back' })
  const domReplyP = domReplyLine.appendChild(doc.createElement('p'))
  domReplyP.setAttribute('title', 'target ping')
  const domReplyAuthorSpan = domReplyP.appendChild(doc.createElement('span'))
  domReplyAuthorSpan.setAttribute('dir', 'auto')
  domReplyAuthorSpan.textContent = '@synced_cloud_user'
  domReplyLine.setAttribute('data-reply-parent-user', 'synced_cloud_user')
  scroller.appendChild(domReplyLine)

  for (const fn of syncListeners) fn({ changedKeys: ['chatSettings'] })
  assert.equal(fiberNoReplyLine.classList.contains('ttc-vod-mention-line'), false)
  assert.equal(domReplyLine.classList.contains('ttc-vod-mention-line'), true)

  // Self-mention highlight matches logged-in user @login, @displayName, reply-to-self, and takes priority over target highlight
  let rawDocCookie = doc.cookie || ''
  let cookieReads = 0
  Object.defineProperty(doc, 'cookie', {
    configurable: true,
    get() { cookieReads++; return rawDocCookie },
    set(val) { rawDocCookie = String(val || '') },
  })
  doc.cookie = 'twilight-user=' + encodeURIComponent(JSON.stringify({ login: 'derek3710', displayName: '大顆洋蔥' }))
  const selfMentionDomLine = makeChatLine({ user: 'viewer_a', text: '' })
  const selfMentionFrag = selfMentionDomLine.querySelector('[data-a-target="chat-line-message-body"]').appendChild(doc.createElement('span'))
  selfMentionFrag.className = 'mention-fragment'
  selfMentionFrag.textContent = '@derek3710'
  const selfDisplayLine = makeChatLine({ user: 'viewer_b', text: '哈囉 @大顆洋蔥，早安' })
  const falsePrefixLine = makeChatLine({ user: 'viewer_c', text: '我要喝 @大顆洋蔥湯' })
  const selfTargetPriorityLine = makeChatLine({ user: 'synced_cloud_user', text: 'yo @derek3710' })
  const selfReplyLine = makeChatLine({ user: 'viewer_d', text: '收到' })
  selfReplyLine.__reactFiber$test = {
    memoizedProps: {
      message: {
        id: 'r-self-1',
        user: { userLogin: 'viewer_d' },
        reply: { parentMsgId: 'p-self', parentUserLogin: 'derek3710', parentDisplayName: '大顆洋蔥', parentMessageBody: 'hi' },
      },
    },
  }
  const selfFiberPartsLine = makeChatLine({ user: 'viewer_e', text: '' })
  const selfFiberPartsBody = selfFiberPartsLine.querySelector('[data-a-target="chat-line-message-body"]')
  const selfFiberPartsSpan = selfFiberPartsBody.appendChild(doc.createElement('span'))
  selfFiberPartsSpan.className = 'mention-fragment mention-fragment--recipient'
  selfFiberPartsSpan.textContent = '@derek3710'
  const fiberPartsSelectors = []
  const origFiberBodyQsa = selfFiberPartsBody.querySelectorAll.bind(selfFiberPartsBody)
  selfFiberPartsBody.querySelectorAll = (sel, ...rest) => {
    fiberPartsSelectors.push(sel)
    return origFiberBodyQsa(sel, ...rest)
  }
  selfFiberPartsLine.__reactFiber$test = {
    memoizedProps: {
      message: {
        id: 'm-parts-1',
        user: { userLogin: 'viewer_e' },
        messageParts: [{ type: 4, content: { recipient: 'derek3710', currentUserMentionRelation: 1 } }],
      },
    },
  }
  const selfOwnLine = makeChatLine({ user: 'derek3710', text: 'self ping @derek3710' })
  for (const el of [selfMentionDomLine, selfDisplayLine, falsePrefixLine, selfTargetPriorityLine, selfReplyLine, selfFiberPartsLine, selfOwnLine]) {
    scroller.appendChild(el)
  }
  cookieReads = 0
  for (const fn of syncListeners) fn({ changedKeys: ['chatSettings'] })
  assert.equal(cookieReads, 1)
  assert.equal(fiberPartsSelectors.some((sel) => sel.includes('mention-fragment') || sel.includes('chat-message-mention')), false)
  assert.equal(selfFiberPartsLine.classList.contains('ttc-self-mention-line'), true)
  assert.equal(selfMentionDomLine.classList.contains('ttc-self-mention-line'), true)
  assert.equal(selfMentionDomLine.classList.contains('ttc-vod-mention-line'), false)
  assert.equal(selfDisplayLine.classList.contains('ttc-self-mention-line'), true)
  assert.equal(falsePrefixLine.classList.contains('ttc-self-mention-line'), false)
  assert.equal(selfTargetPriorityLine.classList.contains('ttc-self-mention-line'), true)
  assert.equal(selfTargetPriorityLine.classList.contains('ttc-vod-target-line'), false)
  assert.equal(selfReplyLine.classList.contains('ttc-self-mention-line'), true)
  assert.equal(selfOwnLine.classList.contains('ttc-self-mention-line'), false)

  // Second sync invalidates cookie cache TTL and reads document.cookie once again
  for (const fn of syncListeners) fn({ changedKeys: ['chatSettings'] })
  assert.equal(cookieReads, 2)

  // Switching or clearing React fiber currentUserLogin updates/clears fiberSelfUserLogin
  doc.cookie = ''
  const switchedUserLine = makeChatLine({ user: 'viewer_f', text: 'hi @second_user' })
  switchedUserLine.__reactFiber$test = {
    memoizedProps: {
      currentUserLogin: 'second_user',
      currentUserDisplayName: 'Second User',
      message: { id: 'm-switch-1', user: { userLogin: 'viewer_f' } },
    },
  }
  scroller.appendChild(switchedUserLine)
  for (const fn of syncListeners) fn({ changedKeys: ['chatSettings'] })
  assert.equal(switchedUserLine.classList.contains('ttc-self-mention-line'), true)

  switchedUserLine.__reactFiber$test.memoizedProps.currentUserLogin = ''
  switchedUserLine.__reactFiber$test.memoizedProps.currentUserDisplayName = ''
  for (const fn of syncListeners) fn({ changedKeys: ['chatSettings'] })
  assert.equal(switchedUserLine.classList.contains('ttc-self-mention-line'), false)

  doc.cookie = 'twilight-user=' + encodeURIComponent(JSON.stringify({ login: 'derek3710', displayName: '大顆洋蔥' }))
  for (const fn of syncListeners) fn({ changedKeys: ['chatSettings'] })

  sortCalls.length = 0
  extCfg = { ...extCfg, chatEnabled: false }
  for (const fn of cfgListeners) fn(extCfg)
  fakeTimers.runTimeouts((entry) => entry.delay === 10)
  assert.equal(styleEl.disabled, true)
  assert.equal(doc.querySelector('.ttc-fav-emotes'), null)
  assert.equal(doc.querySelector('.ttc-pin-streamer-btn'), null)
  assert.equal(selfMentionDomLine.classList.contains('ttc-self-mention-line'), false)
  assert.equal(selfDisplayLine.classList.contains('ttc-self-mention-line'), false)
  assert.equal(personalSectionInst.props.initialDisplayAmount, 5)
  assert.equal(personalSectionInst.render, origPersonalRender)
  assert.equal(personalSectionInst.props.sort.type, 'viewers_desc')
  assert.deepEqual(sortCalls, ['recommended', 'viewers_desc'])
  pickerSearchInput.value = 'Kappa'
  pickerSearchInput.dispatchEvent({ type: 'input' })
  assert.equal(doc.querySelector('.ttc-fav-emotes'), null)
  assert.deepEqual(plain(statusCalls.at(-1)), { channel: '', count: 0 })

  const clearEvt2 = new MessageEventMock('@target-msg-id=m2;login=someone :tmi.twitch.tv CLEARMSG #shroud :bad msg', ircTarget)
  assert.equal(clearEvt2.data, '@target-msg-id=m2;login=someone :tmi.twitch.tv CLEARMSG #shroud :bad msg')

  const unpatchedResp = await win.fetch('https://gql.twitch.tv/gql', {
    method: 'POST',
    body: JSON.stringify({ operationName: 'VideoCommentsByOffsetOrCursor' }),
  })
  const rawPayload = await unpatchedResp.clone().text().then((t) => JSON.parse(t))
  assert.equal(rawPayload.data.video.comments.edges[0].node.message.fragments[1].emote.from, 99)

  // Re-enable forces React refresh and re-expands initialDisplayAmount
  currentPath = '/shroud'
  const rendersBeforeReenable = reactRenderCalls
  extCfg = { ...extCfg, chatEnabled: true }
  for (const fn of cfgListeners) fn(extCfg)
  fakeTimers.runTimeouts((entry) => entry.delay === 10)
  assert.equal(styleEl.disabled, false)
  assert.ok(reactRenderCalls > rendersBeforeReenable)
  assert.equal(personalSectionInst._ttcRenderHooked, true)
  assert.equal(personalSectionInst.props.initialDisplayAmount, 7)
})

test('chat-tweaks pinned fallback uses DOM order without GQL fetch and limits React display expansion', async () => {
  const extCfg = { ...configApi.DEFAULT_EXT_CONFIG }
  const syncListeners = new Set()
  let nowPerf = 1000
  const gqlRequests = []

  class El {
    constructor(tag = 'div') {
      this.tagName = tag
      this.nodeType = 1
      this.children = []
      this.attrs = new Map()
      this.listeners = new Map()
      this.style = {}
      this.disabled = false
      this.hidden = false
      this._textContent = ''
      this.className = ''
    }
    get attributes() {
      const attrs = new Map(this.attrs)
      if (this.className) attrs.set('class', this.className)
      return [...attrs].map(([name, value]) => ({ name, value }))
    }
    get textContent() { return (this._textContent || '') + this.children.map((c) => c.textContent).join('') }
    set textContent(v) { this._textContent = String(v); this.replaceChildren() }
    get firstChild() { return this.children[0] || null }
    get lastElementChild() { return this.children.at(-1) || null }
    get isConnected() {
      let cur = this
      while (cur) { if (cur === doc || cur === htmlEl) return true; cur = cur.parentElement }
      return false
    }
    get classList() {
      const self = this
      const list = () => new Set((self.className || '').split(/\s+/).filter(Boolean))
      const commit = (set) => { self.className = [...set].join(' ') }
      return {
        contains: (name) => list().has(name),
        add: (...names) => { const s = list(); for (const n of names) s.add(n); commit(s) },
        remove: (...names) => { const s = list(); for (const n of names) s.delete(n); commit(s) },
        toggle: (name, force) => {
          const s = list(); const next = force === undefined ? !s.has(name) : !!force
          if (next) s.add(name); else s.delete(name); commit(s); return next
        },
      }
    }
    appendChild(c) { c.remove?.(); c.parentElement = this; this.children.push(c); return c }
    insertBefore(c, ref) {
      if (!ref) return this.appendChild(c)
      c.remove?.(); const i = this.children.indexOf(ref)
      if (i === -1) this.children.push(c); else this.children.splice(i, 0, c)
      c.parentElement = this; return c
    }
    remove() {
      if (this.parentElement) {
        this.parentElement.children = this.parentElement.children.filter((c) => c !== this)
        this.parentElement = null
      }
    }
    replaceChildren(...nodes) {
      for (const c of [...this.children]) c.remove?.()
      this.children.length = 0
      for (const n of nodes) { if (typeof n === 'string') this._textContent += n; else if (n) this.appendChild(n) }
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'class') this.className = String(v); if (k === 'id') this.id = String(v) }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null }
    hasAttribute(k) { return this.attrs.has(k) }
    removeAttribute(k) { this.attrs.delete(k) }
    contains(t) { return Boolean(t && (t === this || this.children.some((c) => c === t || c.contains?.(t)))) }
    addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn) }
    matches(sel) {
      const matchAtom = (el, p) => {
        if (!el || el.nodeType !== 1) return false
        if (p.startsWith('.')) return (el.className || '').split(/\s+/).includes(p.slice(1))
        const attr = p.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/)
        if (attr) return attr[2] === undefined ? el.attrs.has(attr[1]) : el.getAttribute(attr[1]) === attr[2]
        return p.toLowerCase() === el.tagName.toLowerCase()
      }
      return sel.split(',').some((b) => matchAtom(this, b.trim()))
    }
    closest(sel) { return this.matches(sel) ? this : (this.parentElement?.closest?.(sel) || null) }
    querySelectorAll(sel) {
      return this.children.filter((c) => c.nodeType === 1).flatMap((c) => [...(c.matches(sel) ? [c] : []), ...c.querySelectorAll(sel)])
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null }
  }

  const htmlEl = new El('html')
  const head = htmlEl.appendChild(new El('head'))
  const body = htmlEl.appendChild(new El('body'))
  const sideNav = body.appendChild(new El('nav'))
  sideNav.className = 'side-nav'
  const followedSection = sideNav.appendChild(new El('div'))
  followedSection.setAttribute('data-test-selector', 'followed-section')
  const outerGroup = followedSection.appendChild(new El('div'))
  outerGroup.className = 'tw-transition-group'
  const addRow = (login, live) => {
    const wrap = outerGroup.appendChild(new El('div'))
    wrap.className = 'tw-transition'
    const card = wrap.appendChild(new El('div'))
    card.className = 'side-nav-card'
    const link = card.appendChild(new El('a'))
    link.setAttribute('href', `/${login}`)
    const status = card.appendChild(new El('span'))
    status.setAttribute('data-a-target', 'side-nav-live-status')
    status.textContent = live ? '100' : '離線'
    return wrap
  }
  const singleTransition = addRow('only_native', false)
  const unpinnedLiveWrap = addRow('unpinned_live', true)
  const pinnedLiveWrap = addRow('pinned_live', true)
  const pinnedOfflineWrap = addRow('pinned_offline', false)

  const doc = {
    readyState: 'complete',
    hidden: false,
    title: 'Twitch',
    head,
    body,
    documentElement: htmlEl,
    cookie: '',
    createElement: (t) => new El(t),
    createElementNS: (_ns, t) => new El(t),
    createTextNode: (t) => ({ nodeType: 3, textContent: t, remove: () => {} }),
    querySelector: (sel) => htmlEl.querySelector(sel),
    querySelectorAll: (sel) => htmlEl.querySelectorAll(sel),
    addEventListener: () => {},
  }
  let currentPins = ['pinned_live', 'pinned_offline', 'unloaded_pin']
  const localMap = new Map()
  const win = {
    document: doc,
    location: { href: 'https://www.twitch.tv/', pathname: '/' },
    history: { pushState: () => {}, replaceState: () => {} },
    localStorage: { getItem: (k) => (localMap.has(k) ? localMap.get(k) : null), setItem: (k, v) => localMap.set(k, String(v)) },
    MutationObserver: class { observe() {} disconnect() {} },
    addEventListener: () => {},
    fetch: async (_url, init = {}) => {
      gqlRequests.push(String(init?.body || ''))
      return { ok: true, status: 200, json: async () => ({ data: {} }) }
    },
    __twitchTweaksExt: {
      getConfig: () => ({ ...extCfg }),
      getSyncedData: () => ({ chatSettings: { ...configApi.DEFAULT_CHAT_SETTINGS }, pinnedStreamers: currentPins, favoriteEmotes: [], hydrated: true }),
      onConfigChange: () => () => {},
      onStorageSync: (fn) => { syncListeners.add(fn); return () => syncListeners.delete(fn) },
      savePinnedStreamers: () => {},
    },
  }
  win.window = win
  win.globalThis = win
  const fakeTimers = createFakeTimers()
  runScript('content/chat-tweaks.js', {
    ...win,
    performance: { now: () => nowPerf },
    requestAnimationFrame: (fn) => { const id = nextRafId++; rafQueue.set(id, fn); return id },
    cancelAnimationFrame: (id) => { rafQueue.delete(id) },
    setTimeout: fakeTimers.setTimeout,
    clearTimeout: fakeTimers.clearTimeout,
    setInterval: fakeTimers.setInterval,
    clearInterval: fakeTimers.clearInterval,
    console,
    Date,
    URL,
  })
  await flushMicrotasks()

  // Fallback without React Fiber applies DOM flex/order and makes zero GQL user queries
  assert.equal(outerGroup.classList.contains('ttc-followed-list'), true)
  assert.equal(singleTransition.classList.contains('ttc-followed-list'), false)
  assert.equal(gqlRequests.length, 0)
  assert.equal(doc.querySelector('.ttc-virtual-pin-item'), null)
  assert.ok(Number(pinnedLiveWrap.style.order) < Number(unpinnedLiveWrap.style.order))
  assert.ok(Number(unpinnedLiveWrap.style.order) < Number(pinnedOfflineWrap.style.order))
  assert.ok(Number(pinnedOfflineWrap.style.order) < Number(singleTransition.style.order))

  // initialDisplayAmount non-bloat rule when React PersonalSections hook attaches later:
  // 2 pinned live + 0 pinned offline keeps base initialDisplayAmount = 5
  const live10 = Array.from({ length: 10 }, (_, i) => ({ user: { login: `live_${i}` } }))
  const inst = {
    props: {
      initialDisplayAmount: 5,
      maxDisplayCount: 12,
      section: { streams: live10, offlineChannels: [{ user: { login: 'only_native' } }] },
    },
    render() { return this.props.section },
    forceUpdate() { return this.render() },
  }
  followedSection.__reactFiber$test = { return: { stateNode: inst } }
  currentPins = ['live_8', 'live_9']
  for (const fn of syncListeners) fn({ changedKeys: ['pinnedStreamers'] })
  assert.equal(inst.props.initialDisplayAmount, 5)

  // 7 pinned live streams grows initialDisplayAmount to 7 without exceeding maxDisplayCount
  currentPins = ['live_0', 'live_1', 'live_2', 'live_3', 'live_4', 'live_5', 'live_6']
  for (const fn of syncListeners) fn({ changedKeys: ['pinnedStreamers'] })
  assert.equal(inst.props.initialDisplayAmount, 7)
})

test('chat-tweaks deduplicates provisional self-sent replies across MessageIdUpdate and restoreHistory', async () => {
  const extCfg = { ...configApi.DEFAULT_EXT_CONFIG }
  const database = fakeIndexedDB()
  const now = Date.now()
  const parentReplyMeta = {
    parentId: 'parent-old-1',
    parentUser: 'mea_07311',
    parentDisplayName: '小碗泡咪',
    parentText: 'hi there',
    parentDeleted: false,
    parentModerator: false,
    parentBroadcaster: false,
    parentVip: true,
    parentVerified: true,
  }
  const makeSavedTree = (replyText) => ({
    tag: 'div',
    attributes: [['class', 'ttc-message ttc-has-reply']],
    children: [
      { tag: 'div', attributes: [['class', 'ttc-reply']], children: [{ text: '回覆 @小碗泡咪 (mea_07311)：hi there' }] },
      { tag: 'time', attributes: [['class', 'ttc-time']], children: [{ text: '22:00:00' }] },
      { tag: 'strong', children: [{ text: '大顆洋蔥 (derek3710)' }] },
      { text: `: ${replyText}` },
    ],
  })
  database.records.set(JSON.stringify(['shroud', 'parent-old-1']), {
    scope: 'shroud',
    storageId: 'parent-old-1',
    id: 'parent-old-1',
    user: 'mea_07311',
    createdAt: now - 30000,
    order: 1,
    expiresAt: now + 86400000,
    vodOffset: null,
    broadcastAt: null,
    moderator: false,
    broadcaster: false,
    vip: true,
    verified: true,
    reply: null,
    deletedReason: '',
    deletedDuration: null,
    fingerprint: 'fp-parent-1',
    tree: {
      tag: 'div',
      attributes: [['class', 'ttc-message']],
      children: [
        { tag: 'time', attributes: [['class', 'ttc-time']], children: [{ text: '21:59:30' }] },
        { tag: 'strong', children: [{ text: '小碗泡咪 (mea_07311)' }] },
        { text: ': hi there' },
      ],
    },
  })
  database.records.set(JSON.stringify(['shroud', '1797604479108']), {
    scope: 'shroud',
    storageId: '1797604479108',
    id: '1797604479108',
    user: 'derek3710',
    createdAt: now - 5000,
    order: 2,
    expiresAt: now + 86400000,
    vodOffset: null,
    broadcastAt: null,
    moderator: false,
    broadcaster: false,
    vip: false,
    verified: false,
    reply: parentReplyMeta,
    deletedReason: '',
    deletedDuration: null,
    fingerprint: 'fp-old-dup',
    tree: makeSavedTree('saved dup'),
  })
  database.records.set(JSON.stringify(['shroud', 'c997a1f5-577a-4ab4-b346-6f23bc493752']), {
    scope: 'shroud',
    storageId: 'c997a1f5-577a-4ab4-b346-6f23bc493752',
    id: 'c997a1f5-577a-4ab4-b346-6f23bc493752',
    user: 'derek3710',
    createdAt: now - 3000,
    order: 3,
    expiresAt: now + 86400000,
    vodOffset: null,
    broadcastAt: null,
    moderator: false,
    broadcaster: false,
    vip: false,
    verified: false,
    reply: parentReplyMeta,
    deletedReason: '',
    deletedDuration: null,
    fingerprint: 'fp-old-dup',
    tree: makeSavedTree('saved dup'),
  })
  // Unmatched provisional record without UUID pair must stay intact
  database.records.set(JSON.stringify(['shroud', '1797604400000']), {
    scope: 'shroud',
    storageId: '1797604400000',
    id: '1797604400000',
    user: 'derek3710',
    createdAt: now - 20000,
    order: 4,
    expiresAt: now + 86400000,
    vodOffset: null,
    broadcaster: false,
    moderator: false,
    vip: false,
    verified: false,
    reply: parentReplyMeta,
    deletedReason: '',
    deletedDuration: null,
    fingerprint: 'fp-lonely-prov',
    tree: makeSavedTree('lonely provisional'),
  })

  class El {
    constructor(tag = 'div') {
      this.tagName = tag
      this.nodeType = 1
      this.children = []
      this.attrs = new Map()
      this.listeners = new Map()
      this.style = {
        _props: new Map(),
        setProperty(k, v) { this._props.set(k, String(v)); this[k] = String(v) },
        getPropertyValue(k) { return this._props.get(k) || '' },
        removeProperty(k) { this._props.delete(k); delete this[k] },
      }
      this.disabled = false
      this.hidden = false
      this.checked = false
      this.value = ''
      this._textContent = ''
      this.className = ''
      this.scrollHeight = 100
      this.clientHeight = 100
      this.scrollTop = 0
    }
    get attributes() {
      const attrs = new Map(this.attrs)
      if (this.className) attrs.set('class', this.className)
      return [...attrs].map(([name, value]) => ({ name, value }))
    }
    get innerHTML() {
      return this._textContent || this.children.map((c) => `<${c.tagName}>${c.innerHTML}</${c.tagName}>`).join('')
    }
    get textContent() {
      return (this._textContent || '') + this.children.map((c) => c.textContent).join('')
    }
    set textContent(v) {
      this._textContent = String(v)
      this.replaceChildren()
    }
    get firstChild() { return this.children[0] || null }
    get childNodes() {
      return [...(this._textContent ? [{ nodeType: 3, textContent: this._textContent }] : []), ...this.children]
    }
    get lastElementChild() { return this.children.at(-1) || null }
    get nextElementSibling() {
      const sibs = this.parentElement?.children
      if (!sibs) return null
      const idx = sibs.indexOf(this)
      return idx !== -1 ? (sibs[idx + 1] || null) : null
    }
    get isConnected() {
      let cur = this
      while (cur) { if (cur === doc || cur === htmlEl) return true; cur = cur.parentElement }
      return false
    }
    get classList() {
      const self = this
      const list = () => new Set((self.className || '').split(/\s+/).filter(Boolean))
      const commit = (set) => { self.className = [...set].join(' ') }
      return {
        contains: (name) => list().has(name),
        add: (...names) => { const s = list(); for (const n of names) s.add(n); commit(s) },
        remove: (...names) => { const s = list(); for (const n of names) s.delete(n); commit(s) },
        toggle: (name, force) => {
          const s = list()
          const next = force === undefined ? !s.has(name) : !!force
          if (next) s.add(name); else s.delete(name)
          commit(s)
          return next
        },
      }
    }
    appendChild(c) { c.remove?.(); c.parentElement = this; this.children.push(c); return c }
    insertBefore(c, ref) {
      if (!ref) return this.appendChild(c)
      c.remove?.()
      const i = this.children.indexOf(ref)
      if (i === -1) this.children.push(c)
      else this.children.splice(i, 0, c)
      c.parentElement = this
      return c
    }
    remove() {
      if (this.parentElement) {
        this.parentElement.children = this.parentElement.children.filter((c) => c !== this)
        this.parentElement = null
      }
    }
    replaceChildren(...nodes) {
      for (const c of [...this.children]) c.remove?.()
      this.children.length = 0
      for (const node of nodes) {
        if (typeof node === 'string') this._textContent += node
        else if (node) this.appendChild(node)
      }
    }
    replaceWith(node) {
      const parent = this.parentElement
      if (!parent || !node) return
      const idx = parent.children.indexOf(this)
      node.remove?.()
      node.parentElement = parent
      if (idx === -1) parent.children.push(node)
      else parent.children.splice(idx, 1, node)
      this.parentElement = null
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v))
      if (k === 'class') this.className = String(v)
      if (k === 'id') this.id = String(v)
    }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null }
    hasAttribute(k) { return this.attrs.has(k) }
    removeAttribute(k) { this.attrs.delete(k) }
    contains(t) { return Boolean(t && (t === this || this.children.some((c) => c === t || c.contains?.(t)))) }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, [])
      this.listeners.get(type).push(fn)
    }
    dispatchEvent(evt) {
      for (const fn of this.listeners.get(evt.type) || []) fn(evt)
    }
    cloneNode(deep = false) {
      const copy = new El(this.tagName)
      for (const [k, v] of this.attrs.entries()) copy.setAttribute(k, v)
      copy._textContent = this._textContent
      if (deep) for (const c of this.children) copy.appendChild(c.cloneNode(true))
      return copy
    }
    getBoundingClientRect() { return { left: 0, top: 0, right: 340, bottom: 500, width: 340, height: 500 } }
    matches(sel) {
      const matchAtom = (el, p) => {
        if (!el || el.nodeType !== 1) return false
        if (!p || p === '*') return true
        if (p.startsWith('#')) return el.id === p.slice(1) || el.getAttribute('id') === p.slice(1)
        if (p.startsWith('.')) return (el.className || '').split(/\s+/).includes(p.slice(1))
        const attr = p.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/)
        if (attr) return attr[2] === undefined ? el.attrs.has(attr[1]) : el.getAttribute(attr[1]) === attr[2]
        return p.toLowerCase() === el.tagName.toLowerCase()
      }
      return sel.split(',').some((branch) => {
        const parts = branch.trim().split(/\s+/).filter(Boolean)
        if (!parts.length) return false
        if (!matchAtom(this, parts[parts.length - 1])) return false
        let cur = this.parentElement
        for (let i = parts.length - 2; i >= 0; i--) {
          while (cur && !matchAtom(cur, parts[i])) cur = cur.parentElement
          if (!cur) return false
          cur = cur.parentElement
        }
        return true
      })
    }
    closest(sel) { return this.matches(sel) ? this : (this.parentElement?.closest?.(sel) || null) }
    querySelectorAll(sel) {
      return this.children.filter((c) => c.nodeType === 1).flatMap((c) => [...(c.matches(sel) ? [c] : []), ...c.querySelectorAll(sel)])
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null }
  }

  const htmlEl = new El('html')
  const head = htmlEl.appendChild(new El('head'))
  const body = htmlEl.appendChild(new El('body'))
  const streamChat = body.appendChild(new El('div'))
  streamChat.className = 'stream-chat'
  const header = streamChat.appendChild(new El('div'))
  header.className = 'stream-chat-header'
  const scroller = streamChat.appendChild(new El('div'))
  scroller.setAttribute('data-a-target', 'chat-scroller')

  const doc = {
    readyState: 'complete',
    hidden: false,
    title: 'shroud - Twitch',
    head,
    body,
    documentElement: htmlEl,
    cookie: '',
    createElement: (t) => new El(t),
    createElementNS: (_ns, t) => new El(t),
    createTextNode: (t) => ({ nodeType: 3, textContent: t, remove: () => {} }),
    querySelector: (sel) => htmlEl.querySelector(sel),
    querySelectorAll: (sel) => htmlEl.querySelectorAll(sel),
    addEventListener: () => {},
  }

  class MessageEventMock {
    constructor(data, target) {
      this._data = data
      this.target = target
    }
  }
  Object.defineProperty(MessageEventMock.prototype, 'data', {
    configurable: true,
    enumerable: true,
    get() { return this._data },
  })

  const syncListeners = new Set()
  const observers = []
  let nextRafId = 1
  const rafQueue = new Map()
  const flushRaf = () => {
    for (const [id, fn] of [...rafQueue.entries()]) {
      rafQueue.delete(id)
      fn()
    }
  }
  let nowPerf = 1000
  const localMap = new Map()
  const win = {
    document: doc,
    indexedDB: database,
    location: { href: 'https://www.twitch.tv/shroud', pathname: '/shroud' },
    history: { pushState: () => {}, replaceState: () => {} },
    localStorage: { getItem: (k) => (localMap.has(k) ? localMap.get(k) : null), setItem: (k, v) => localMap.set(k, String(v)) },
    MessageEvent: MessageEventMock,
    MutationObserver: class {
      constructor(cb) { this.cb = cb; this.target = null; observers.push(this) }
      observe(target) { this.target = target }
      disconnect() {}
    },
    addEventListener: () => {},
    getComputedStyle: () => ({ fontFamily: 'Inter', fontSize: '14px', fontWeight: '400', lineHeight: '19.6px', color: 'rgb(239,239,241)' }),
    __twitchTweaksExt: {
      getConfig: () => ({ ...extCfg }),
      getSyncedData: () => ({
        chatSettings: { ...configApi.DEFAULT_CHAT_SETTINGS, vip: true },
        pinnedStreamers: [],
        favoriteEmotes: [],
        hydrated: true,
      }),
      onConfigChange: () => () => {},
      onStorageSync: (fn) => { syncListeners.add(fn); return () => syncListeners.delete(fn) },
      saveChatSettings: () => {},
      saveFavoriteEmotes: () => {},
      savePinnedStreamers: () => {},
      updateWatchStatus: () => {},
    },
  }
  win.window = win
  win.globalThis = win
  const fakeTimers = createFakeTimers()
  runScript('content/chat-tweaks.js', {
    ...win,
    performance: { now: () => nowPerf },
    requestAnimationFrame: (fn) => { const id = nextRafId++; rafQueue.set(id, fn); return id },
    cancelAnimationFrame: (id) => { rafQueue.delete(id) },
    setTimeout: fakeTimers.setTimeout,
    clearTimeout: fakeTimers.clearTimeout,
    setInterval: fakeTimers.setInterval,
    clearInterval: fakeTimers.clearInterval,
    console,
    Date,
    URL,
  })

  // Wait for restoreHistory() + flushHistory() to finish
  for (let i = 0; i < 20; i++) await flushMicrotasks()

  // Existing provisional duplicate was auto-deleted from IndexedDB while confirmed & unmatched provisional remain
  assert.equal(database.records.has(JSON.stringify(['shroud', '1797604479108'])), false)
  assert.equal(database.records.has(JSON.stringify(['shroud', 'c997a1f5-577a-4ab4-b346-6f23bc493752'])), true)
  assert.equal(database.records.has(JSON.stringify(['shroud', '1797604400000'])), true)

  doc.querySelector('.ttc-toggle').dispatchEvent({ type: 'click' })
  assert.equal(doc.querySelector('.ttc-replies-toggle').textContent, '2 則回覆')

  const makeReplyLine = ({ user, id, nonce = '', text }) => {
    const line = new El('div')
    line.className = 'chat-line__message'
    const hdr = line.appendChild(new El('div'))
    hdr.className = 'chat-line__username-container'
    const author = hdr.appendChild(new El('span'))
    author.setAttribute('data-a-target', 'chat-message-username')
    author.setAttribute('data-a-user', user)
    author.textContent = user === 'derek3710' ? '大顆洋蔥' : user
    const msgBody = line.appendChild(new El('span'))
    msgBody.setAttribute('data-a-target', 'chat-line-message-body')
    msgBody.textContent = text
    line.__reactFiber$test = {
      memoizedProps: {
        message: {
          id,
          nonce,
          user: { userLogin: user },
          reply: {
            parentMsgId: 'parent-old-1',
            parentUserLogin: 'mea_07311',
            parentDisplayName: '小碗泡咪',
            parentMessageBody: 'hi there',
          },
        },
      },
    }
    return line
  }
  const emitMutation = (added = []) => {
    const scrollerObs = observers.find((o) => o.target === scroller)
    assert.ok(scrollerObs)
    scrollerObs.cb([{ addedNodes: added, removedNodes: [], target: scroller }])
    flushRaf()
  }

  // 1. Provisional self-sent reply followed by remounted server UUID with matching nonce deduplicates to 1 record
  const provWithNonce = makeReplyLine({ user: 'derek3710', id: '1797604500001', nonce: 'nonce-1', text: 'live reply 1' })
  scroller.appendChild(provWithNonce)
  emitMutation([provWithNonce])
  assert.equal(doc.querySelector('.ttc-replies-toggle').textContent, '3 則回覆')

  provWithNonce.remove()
  const confWithNonce = makeReplyLine({ user: 'derek3710', id: '11111111-1111-4111-8111-111111111111', nonce: 'nonce-1', text: 'live reply 1' })
  scroller.appendChild(confWithNonce)
  emitMutation([confWithNonce])
  assert.equal(doc.querySelector('.ttc-replies-toggle').textContent, '3 則回覆')

  fakeTimers.runTimeouts((entry) => entry.delay === 500)
  for (let i = 0; i < 15; i++) await flushMicrotasks()
  assert.equal(database.records.has(JSON.stringify(['shroud', '1797604500001'])), false)
  assert.equal(database.records.has(JSON.stringify(['shroud', '11111111-1111-4111-8111-111111111111'])), true)

  // Promoted server UUID works for IRC CLEARMSG deletion lookup
  const ircTarget = { url: 'wss://irc-ws.chat.twitch.tv', readyState: 1, send: () => {} }
  const clearEvt = new MessageEventMock('@target-msg-id=11111111-1111-4111-8111-111111111111;login=derek3710 :tmi.twitch.tv CLEARMSG #shroud :live reply 1', ircTarget)
  assert.equal(clearEvt.data, '')
  flushRaf()
  assert.equal(confWithNonce.classList.contains('ttc-deleted-line'), true)
  assert.ok(doc.querySelector('.ttc-deleted-message'))

  // 2. Provisional reply without nonce followed by remounted UUID reconciles via recent fingerprint
  const provNoNonce = makeReplyLine({ user: 'derek3710', id: '1797604510000', text: 'no nonce reply' })
  scroller.appendChild(provNoNonce)
  emitMutation([provNoNonce])
  assert.equal(doc.querySelector('.ttc-replies-toggle').textContent, '4 則回覆')

  provNoNonce.remove()
  const confNoNonce = makeReplyLine({ user: 'derek3710', id: '22222222-2222-4222-8222-222222222222', text: 'no nonce reply' })
  scroller.appendChild(confNoNonce)
  emitMutation([confNoNonce])
  assert.equal(doc.querySelector('.ttc-replies-toggle').textContent, '4 則回覆')

  // 3. Two genuine replies with identical text and distinct confirmed server UUIDs stay separate
  const genuine1 = makeReplyLine({ user: 'derek3710', id: '33333333-3333-4333-8333-333333333333', text: 'genuine repeat' })
  scroller.appendChild(genuine1)
  emitMutation([genuine1])
  assert.equal(doc.querySelector('.ttc-replies-toggle').textContent, '5 則回覆')

  const genuine2 = makeReplyLine({ user: 'derek3710', id: '44444444-4444-4444-8444-444444444444', text: 'genuine repeat' })
  scroller.appendChild(genuine2)
  emitMutation([genuine2])
  assert.equal(doc.querySelector('.ttc-replies-toggle').textContent, '6 則回覆')
})

// =========================================================================
// 7. popup/popup.js
// =========================================================================
test('popup hydrates settings, disables child fieldsets, persists changes, and preserves lists on reset', async () => {
  const chrome = createChromeMock({
    syncInitial: {
      [configApi.STORAGE_KEYS.extConfig]: {
        ...configApi.DEFAULT_EXT_CONFIG,
        maxVolumeGain: 2.5,
        vodClockFormat: 3,
      },
      [configApi.STORAGE_KEYS.chatSettings]: {
        ...configApi.DEFAULT_CHAT_SETTINGS,
        users: ['alice', 'bob'],
        excludedUsers: ['troll'],
        watchUsers: ['mod1'],
        vodTimeMode: 'broadcast',
      },
      [configApi.STORAGE_KEYS.pinnedStreamers]: ['streamer1'],
    },
    localInitial: {
      [configApi.STORAGE_KEYS.favoriteEmotes]: [
        { code: 'LUL', src: 'https://static-cdn.jtvnw.net/emoticons/v2/425618/default/dark/1.0' },
      ],
      [configApi.STORAGE_KEYS.migrationMeta]: {
        migratedFromLocalStorage: true,
        migratedAt: 1000,
        migratedKeys: ['chatSettings'],
      },
    },
  })

  // Lightweight popup DOM built directly from IDs in popup.html
  const elements = new Map()
  const makeEl = (tag, id, extra = {}) => {
    const listeners = new Map()
    const el = {
      tagName: tag,
      id,
      checked: false,
      disabled: false,
      hidden: false,
      value: '',
      textContent: '',
      options: extra.options || [],
      addEventListener: (type, fn) => {
        if (!listeners.has(type)) listeners.set(type, [])
        listeners.get(type).push(fn)
      },
      dispatchEvent: async (evt) => {
        for (const fn of listeners.get(evt.type) || []) await fn(evt)
      },
      ...extra,
    }
    elements.set(id, el)
    return el
  }

  makeEl('form', 'settings-form')
  makeEl('span', 'ext-version')
  makeEl('span', 'sync-badge', { hidden: true })
  makeEl('p', 'status')
  makeEl('p', 'synced-summary')
  const playerEnabled = makeEl('input', 'player-enabled')
  const playerOptions = makeEl('fieldset', 'player-options')
  makeEl('input', 'hide-clip-extensions')
  makeEl('input', 'wheel-volume-enabled')
  const maxVolumeGain = makeEl('input', 'max-volume-gain', { value: '3' })
  const maxVolumeGainOut = makeEl('output', 'max-volume-gain-output')
  makeEl('input', 'screenshot-enabled')
  makeEl('input', 'screenshot-use-subfolder')
  makeEl('input', 'screenshot-subfolder', { value: 'ScreenShot' })
  makeEl('input', 'live-catchup-enabled')
  makeEl('input', 'live-catchup-rate', { value: '1.5' })
  makeEl('output', 'live-catchup-rate-output')
  makeEl('input', 'live-catchup-target-buffer', { value: '1.0' })
  makeEl('output', 'live-catchup-target-buffer-output')
  makeEl('input', 'vod-clock-enabled')
  const vodClockFormat = makeEl('select', 'vod-clock-format', {
    options: [1, 2, 3, 4, 5, 6].map((v) => ({ value: String(v), textContent: '' })),
  })
  const chatEnabled = makeEl('input', 'chat-enabled')
  const chatOptions = makeEl('fieldset', 'chat-options')
  makeEl('input', 'watch-sound')
  const vodTimeOffset = makeEl('input', 'vod-time-offset', { value: 'offset' })
  const vodTimeBroadcast = makeEl('input', 'vod-time-broadcast', { value: 'broadcast' })
  const resetBtn = makeEl('button', 'reset-btn')

  const doc = {
    readyState: 'loading',
    activeElement: null,
    addEventListener: () => {},
    getElementById: (id) => elements.get(id) || null,
  }

  const fakeTimers = createFakeTimers()
  const ctx = runScript('popup/popup.js', {
    chrome,
    document: doc,
    __TWITCH_TWEAKS_CONFIG__: configApi,
    setTimeout: fakeTimers.setTimeout,
    clearTimeout: fakeTimers.clearTimeout,
    module: { exports: {} },
  })

  const ctrl1 = await ctx.module.exports.initPopup(doc)
  const ctrl2 = await ctx.module.exports.initPopup(doc)
  assert.equal(ctrl1, ctrl2)

  assert.equal(elements.get('ext-version').textContent, 'v1.0.0')
  assert.equal(elements.get('sync-badge').hidden, false)
  assert.equal(elements.get('sync-badge').textContent, '已自動遷移舊資料')
  assert.equal(maxVolumeGain.value, '2.5')
  assert.equal(maxVolumeGainOut.textContent, '2.5×（250%）')
  assert.equal(vodClockFormat.value, '3')
  assert.equal(vodTimeBroadcast.checked, true)
  assert.equal(vodTimeOffset.checked, false)
  assert.equal(
    elements.get('synced-summary').textContent,
    '已同步：包含 2 · 排除 1 · 監控 1 · 最愛貼圖 1 · 釘選 1'
  )

  // Master toggle disables child fieldset and persists
  playerEnabled.checked = false
  await playerEnabled.dispatchEvent({ type: 'change' })
  await flushMicrotasks()
  assert.equal(playerOptions.disabled, true)
  assert.equal(chrome.storage.sync._store.get('extConfig').playerEnabled, false)

  chatEnabled.checked = false
  await chatEnabled.dispatchEvent({ type: 'change' })
  await flushMicrotasks()
  assert.equal(chatOptions.disabled, true)

  // Reset restores extConfig and chat display/sound defaults while preserving lists/favorites/pins
  const watchSoundEl = elements.get('watch-sound')
  watchSoundEl.checked = false
  await watchSoundEl.dispatchEvent({ type: 'change' })
  await flushMicrotasks()
  assert.equal(chrome.storage.sync._store.get('chatSettings').watchSound, false)
  assert.equal(chrome.storage.sync._store.get('chatSettings').vodTimeMode, 'broadcast')

  await resetBtn.dispatchEvent({ type: 'click' })
  await flushMicrotasks()
  assert.equal(chrome.storage.sync._store.get('extConfig').playerEnabled, true)
  assert.equal(chrome.storage.sync._store.get('extConfig').vodClockFormat, 1)
  assert.equal(chrome.storage.sync._store.get('chatSettings').watchSound, true)
  assert.equal(chrome.storage.sync._store.get('chatSettings').vodTimeMode, 'offset')
  assert.deepEqual(chrome.storage.sync._store.get('chatSettings').users, ['alice', 'bob'])
  assert.deepEqual(chrome.storage.sync._store.get('pinnedStreamers'), ['streamer1'])
  assert.equal(chrome.storage.local._store.get('favoriteEmotes').length, 1)
})

test('popup disables controls while loading and ignores pre-load actions', async () => {
  const chrome = createChromeMock({
    syncInitial: {
      [configApi.STORAGE_KEYS.extConfig]: { ...configApi.DEFAULT_EXT_CONFIG },
      [configApi.STORAGE_KEYS.chatSettings]: {
        ...configApi.DEFAULT_CHAT_SETTINGS,
        users: ['alice', 'bob'],
        watchSound: true,
      },
    },
  })

  let releaseSyncGet
  const origSyncGet = chrome.storage.sync.get
  chrome.storage.sync.get = (keys) => new Promise((resolve) => {
    releaseSyncGet = () => resolve(origSyncGet(keys))
  })

  const elements = new Map()
  const makeEl = (tag, id, extra = {}) => {
    const listeners = new Map()
    const el = {
      tagName: tag,
      id,
      checked: false,
      disabled: false,
      hidden: false,
      value: '',
      textContent: '',
      options: extra.options || [],
      addEventListener: (type, fn) => {
        if (!listeners.has(type)) listeners.set(type, [])
        listeners.get(type).push(fn)
      },
      dispatchEvent: async (evt) => {
        if (el.disabled) return
        for (const fn of listeners.get(evt.type) || []) await fn(evt)
      },
      ...extra,
    }
    elements.set(id, el)
    return el
  }

  makeEl('form', 'settings-form')
  makeEl('span', 'ext-version')
  makeEl('span', 'sync-badge', { hidden: true })
  makeEl('p', 'status')
  makeEl('p', 'synced-summary')
  const playerEnabled = makeEl('input', 'player-enabled')
  const playerOptions = makeEl('fieldset', 'player-options')
  makeEl('input', 'hide-clip-extensions')
  makeEl('input', 'wheel-volume-enabled')
  makeEl('input', 'max-volume-gain', { value: '3' })
  makeEl('output', 'max-volume-gain-output')
  makeEl('input', 'screenshot-enabled')
  makeEl('input', 'screenshot-use-subfolder')
  makeEl('input', 'screenshot-subfolder', { value: 'ScreenShot' })
  makeEl('input', 'live-catchup-enabled')
  makeEl('input', 'live-catchup-rate', { value: '1.5' })
  makeEl('output', 'live-catchup-rate-output')
  makeEl('input', 'live-catchup-target-buffer', { value: '1.0' })
  makeEl('output', 'live-catchup-target-buffer-output')
  makeEl('input', 'vod-clock-enabled')
  makeEl('select', 'vod-clock-format', {
    options: [1, 2, 3, 4, 5, 6].map((v) => ({ value: String(v), textContent: '' })),
  })
  const chatEnabled = makeEl('input', 'chat-enabled')
  const chatOptions = makeEl('fieldset', 'chat-options')
  const watchSound = makeEl('input', 'watch-sound')
  makeEl('input', 'vod-time-offset', { value: 'offset' })
  makeEl('input', 'vod-time-broadcast', { value: 'broadcast' })
  const resetBtn = makeEl('button', 'reset-btn')

  const doc = {
    readyState: 'loading',
    activeElement: null,
    addEventListener: () => {},
    getElementById: (id) => elements.get(id) || null,
  }

  const fakeTimers = createFakeTimers()
  const ctx = runScript('popup/popup.js', {
    chrome,
    document: doc,
    __TWITCH_TWEAKS_CONFIG__: configApi,
    setTimeout: fakeTimers.setTimeout,
    clearTimeout: fakeTimers.clearTimeout,
    module: { exports: {} },
  })

  const initPromise1 = ctx.module.exports.initPopup(doc)
  const initPromise2 = ctx.module.exports.initPopup(doc)

  assert.equal(playerEnabled.disabled, true)
  assert.equal(chatEnabled.disabled, true)
  assert.equal(playerOptions.disabled, true)
  assert.equal(chatOptions.disabled, true)
  assert.equal(resetBtn.disabled, true)

  await resetBtn.dispatchEvent({ type: 'click' })
  watchSound.checked = false
  await watchSound.dispatchEvent({ type: 'change' })

  releaseSyncGet()
  const [ctrl1, ctrl2] = await Promise.all([initPromise1, initPromise2])
  assert.equal(ctrl1, ctrl2)
  assert.equal(playerEnabled.disabled, false)
  assert.equal(chatEnabled.disabled, false)
  assert.equal(resetBtn.disabled, false)
  assert.deepEqual(chrome.storage.sync._store.get('chatSettings').users, ['alice', 'bob'])
  assert.equal(chrome.storage.sync._store.get('chatSettings').watchSound, true)
})

test('extension chat-tweaks: watch chime suppresses brief flaps, 3m PART grace rebounds, and partial GQL errors while chiming after >=5m offline', async () => {
  class El {
    constructor(tag) {
      this.tagName = String(tag).toLowerCase()
      this.localName = this.tagName
      this.nodeType = 1
      this.children = []
      this.childNodes = this.children
      this.attributes = []
      this.attrs = new Map()
      this.parentElement = null
      this.style = {}
      this.listeners = new Map()
      this._textContent = ''
      this.value = ''
      this.checked = false
      this.isConnected = true
      const self = this
      this.classList = {
        add(...names) { const s = new Set((self.className || '').split(/\s+/).filter(Boolean)); names.forEach((n) => s.add(n)); self.className = [...s].join(' ') },
        remove(...names) { const s = new Set((self.className || '').split(/\s+/).filter(Boolean)); names.forEach((n) => s.delete(n)); self.className = [...s].join(' ') },
        toggle(n, f) { const h = this.contains(n); const next = f === undefined ? !h : Boolean(f); next ? this.add(n) : this.remove(n); return next },
        contains(n) { return (self.className || '').split(/\s+/).filter(Boolean).includes(n) },
      }
    }
    set className(v) { this.setAttribute('class', v) }
    get className() { return this.attrs.get('class') || '' }
    get textContent() { return this._textContent + this.children.map((c) => c.textContent).join('') }
    set textContent(v) { this._textContent = String(v); this.children.length = 0 }
    appendChild(child) {
      if (child.parentElement) child.parentElement.removeChild(child)
      child.parentElement = this
      this.children.push(child)
      return child
    }
    insertBefore(child, ref) {
      if (child.parentElement) child.parentElement.removeChild(child)
      child.parentElement = this
      const idx = ref ? this.children.indexOf(ref) : -1
      if (idx === -1) this.children.push(child)
      else this.children.splice(idx, 0, child)
      return child
    }
    removeChild(child) { const i = this.children.indexOf(child); if (i !== -1) this.children.splice(i, 1); child.parentElement = null; return child }
    remove() { this.parentElement?.removeChild(this) }
    replaceChildren(...nodes) { this.children.length = 0; this._textContent = ''; for (const n of nodes) this.appendChild(n) }
    setAttribute(name, value) {
      const s = String(value)
      this.attrs.set(name, s)
      const existing = this.attributes.find((a) => a.name === name)
      if (existing) existing.value = s
      else this.attributes.push({ name, value: s })
    }
    getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null }
    removeAttribute(name) { this.attrs.delete(name); const i = this.attributes.findIndex((a) => a.name === name); if (i !== -1) this.attributes.splice(i, 1) }
    addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn) }
    removeEventListener(type, fn) { const list = this.listeners.get(type); if (list) this.listeners.set(type, list.filter((f) => f !== fn)) }
    dispatchEvent(evt) { for (const fn of this.listeners.get(evt.type) || []) fn.call(this, evt) }
    contains(node) { let cur = node; while (cur) { if (cur === this) return true; cur = cur.parentElement } return false }
    matches(selector) {
      return selector.split(',').some((raw) => {
        const part = raw.trim()
        if (!part) return false
        if (part.startsWith('.')) return this.classList.contains(part.slice(1))
        const attr = part.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/)
        if (attr) return attr[2] === undefined ? this.attrs.has(attr[1]) : this.getAttribute(attr[1]) === attr[2]
        return part.toLowerCase() === this.tagName
      })
    }
    closest(selector) { let cur = this; while (cur) { if (cur.matches(selector)) return cur; cur = cur.parentElement } return null }
    querySelectorAll(selector) {
      const out = []
      const walk = (n) => {
        for (const c of n.children || []) {
          if (c.nodeType === 1 && c.matches(selector)) out.push(c)
          walk(c)
        }
      }
      walk(this)
      return out
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null }
    cloneNode(deep = false) {
      const copy = new El(this.tagName)
      for (const a of this.attributes) copy.setAttribute(a.name, a.value)
      copy._textContent = this._textContent
      copy.value = this.value
      copy.checked = this.checked
      Object.assign(copy.style, this.style)
      if (deep) {
        for (const c of this.children) copy.appendChild(c.nodeType === 3 ? new TextNode(c.textContent) : c.cloneNode(true))
      }
      return copy
    }
    getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 } }
  }

  class TextNode { constructor(t) { this.nodeType = 3; this.textContent = String(t) } }

  const htmlEl = new El('html')
  const head = htmlEl.appendChild(new El('head'))
  const body = htmlEl.appendChild(new El('body'))
  const stream = body.appendChild(new El('div'))
  stream.className = 'stream-chat'
  const header = stream.appendChild(new El('div'))
  header.className = 'stream-chat-header'
  const host = stream.appendChild(new El('div'))
  const scroller = host.appendChild(new El('div'))
  scroller.setAttribute('data-a-target', 'chat-scroller')

  const doc = {
    readyState: 'complete',
    hidden: false,
    title: 'shroud - Twitch',
    head,
    body,
    documentElement: htmlEl,
    createElement: (t) => new El(t),
    createElementNS: (_ns, t) => new El(t),
    createTextNode: (t) => new TextNode(t),
    querySelectorAll: (sel) => htmlEl.querySelectorAll(sel),
    querySelector: (sel) => htmlEl.querySelector(sel),
    addEventListener: () => {},
    removeEventListener: () => {},
  }

  class MessageEventMock {
    constructor(data, target) { this._data = data; this.target = target }
    get data() { return this._data }
  }

  let nowTime = 1_700_000_000_000
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [nowTime])) }
    static now() { return nowTime }
  }

  let chimeCount = 0
  class CountAudioContext {
    constructor() { this.state = 'running'; this.currentTime = 0; this.destination = {} }
    createOscillator() {
      let recorded = false
      return {
        type: '',
        frequency: { setValueAtTime() {} },
        connect() {},
        start(t) { if (!recorded && t === 0) { chimeCount++; recorded = true } },
        stop() {},
      }
    }
    createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} } }
    suspend() { this.state = 'suspended'; return Promise.resolve() }
  }

  let gqlResponse = { data: { channel: { chatters: { moderators: [{ login: 'alice' }], vips: [] } } } }
  const syncListeners = new Set()
  const localMap = new Map()
  const fakeTimers = createFakeTimers()
  const win = {
    document: doc,
    location: { href: 'https://www.twitch.tv/shroud', pathname: '/shroud' },
    history: { pushState: () => {}, replaceState: () => {} },
    localStorage: { getItem: (k) => (localMap.has(k) ? localMap.get(k) : null), setItem: (k, v) => localMap.set(k, String(v)) },
    MessageEvent: MessageEventMock,
    AudioContext: CountAudioContext,
    MutationObserver: class { observe() {} disconnect() {} },
    addEventListener: () => {},
    getComputedStyle: () => ({ fontFamily: 'Inter', fontSize: '14px', fontWeight: '400', lineHeight: '19.6px', color: 'rgb(239,239,241)' }),
    fetch: () => Promise.resolve({ ok: true, status: 200, async json() { return gqlResponse } }),
    __twitchTweaksExt: {
      getConfig: () => ({ ...configApi.DEFAULT_CONFIG }),
      getSyncedData: () => ({
        chatSettings: { ...configApi.DEFAULT_CHAT_SETTINGS, watchUsers: ['alice'], watchSound: true },
        pinnedStreamers: [],
        favoriteEmotes: [],
        hydrated: true,
      }),
      onConfigChange: () => () => {},
      onStorageSync: (fn) => { syncListeners.add(fn); return () => syncListeners.delete(fn) },
      saveChatSettings: () => {},
      saveFavoriteEmotes: () => {},
      savePinnedStreamers: () => {},
      updateWatchStatus: () => {},
    },
  }
  win.window = win
  win.globalThis = win

  runScript('content/chat-tweaks.js', {
    ...win,
    performance: { now: () => nowTime },
    setTimeout: fakeTimers.setTimeout,
    clearTimeout: fakeTimers.clearTimeout,
    setInterval: fakeTimers.setInterval,
    clearInterval: fakeTimers.clearInterval,
    console,
    Date: FakeDate,
    URL,
  })

  // Hydrate watchUsers and run initial poll
  for (const fn of syncListeners) fn({ changedKeys: ['chatSettings'] })
  for (let i = 0; i < 10; i++) await flushMicrotasks()
  assert.equal(chimeCount, 1, 'initial alice arrival chimes once')

  const ircTarget = { url: 'wss://irc-ws.chat.twitch.tv', readyState: 1, send: () => {}, addEventListener: () => {} }
  const runRefreshPoll = async () => {
    const refreshBtn = doc.querySelector('.ttc-watch-refresh')
    refreshBtn.dispatchEvent({ type: 'click', currentTarget: refreshBtn })
    for (let i = 0; i < 10; i++) await flushMicrotasks()
  }

  // Brief PART -> JOIN flap within 5m cooldown must not re-chime
  assert.equal(new MessageEventMock(':alice!alice@alice.tmi.twitch.tv PART #shroud', ircTarget).data, '')
  nowTime += 30 * 1000
  assert.equal(new MessageEventMock(':alice!alice@alice.tmi.twitch.tv JOIN #shroud', ircTarget).data, '')
  assert.equal(chimeCount, 1)

  // Spurious PART rebounding after 3m partedAt grace must not re-chime
  assert.equal(new MessageEventMock(':alice!alice@alice.tmi.twitch.tv PART #shroud', ircTarget).data, '')
  nowTime += 4 * 60 * 1000
  await runRefreshPoll()
  assert.equal(chimeCount, 1)

  // Non-integrity GQL error & partial null chatters must preserve state and not re-chime on recovery
  gqlResponse = { errors: [{ message: 'temporary error' }], data: { channel: { chatters: { moderators: [], vips: [] } } } }
  await runRefreshPoll()
  gqlResponse = { data: { channel: { chatters: { moderators: null, vips: null } } } }
  await runRefreshPoll()
  gqlResponse = { data: { channel: { chatters: { moderators: [{ login: 'alice' }], vips: [] } } } }
  await runRefreshPoll()
  assert.equal(chimeCount, 1)

  // Continuous >=5m offline absence followed by return DOES chime again
  gqlResponse = { data: { channel: { chatters: { moderators: [], vips: [] } } } }
  assert.equal(new MessageEventMock(':alice!alice@alice.tmi.twitch.tv PART #shroud', ircTarget).data, '')
  nowTime += 5 * 60 * 1000
  await runRefreshPoll()
  gqlResponse = { data: { channel: { chatters: { moderators: [{ login: 'alice' }], vips: [] } } } }
  await runRefreshPoll()
  assert.equal(chimeCount, 2, 'returning after >=5m continuous offline absence must chime again')
})

test('extension chat-tweaks: VOD source switcher displays saved live history via GQL owner and keeps VOD capture isolated', async () => {
  class El {
    constructor(tag) {
      this.tagName = String(tag).toLowerCase()
      this.localName = this.tagName
      this.nodeType = 1
      this.children = []
      this.childNodes = this.children
      this.attributes = []
      this.attrs = new Map()
      this.parentElement = null
      this.style = {}
      this.listeners = new Map()
      this._textContent = ''
      this.value = ''
      this.checked = false
      this.hidden = false
      this.isConnected = true
      const self = this
      this.classList = {
        add(...names) { const s = new Set((self.className || '').split(/\s+/).filter(Boolean)); names.forEach((n) => s.add(n)); self.className = [...s].join(' ') },
        remove(...names) { const s = new Set((self.className || '').split(/\s+/).filter(Boolean)); names.forEach((n) => s.delete(n)); self.className = [...s].join(' ') },
        toggle(n, f) { const h = this.contains(n); const next = f === undefined ? !h : Boolean(f); next ? this.add(n) : this.remove(n); return next },
        contains(n) { return (self.className || '').split(/\s+/).filter(Boolean).includes(n) },
      }
    }
    set className(v) { this.setAttribute('class', v) }
    get className() { return this.attrs.get('class') || '' }
    get innerHTML() { return this._textContent || this.children.map((c) => c.nodeType === 3 ? c.textContent : `<${c.tagName}>${c.innerHTML}</${c.tagName}>`).join('') }
    get textContent() { return this._textContent + this.children.map((c) => c.textContent).join('') }
    set textContent(v) { this._textContent = String(v); this.children.length = 0 }
    get firstChild() { return this.children[0] || null }
    get lastElementChild() { return this.children.at(-1) || null }
    get previousElementSibling() { const idx = this.parentElement?.children.indexOf(this) ?? -1; return idx > 0 ? this.parentElement.children[idx - 1] : null }
    get nextElementSibling() { const idx = this.parentElement?.children.indexOf(this) ?? -1; return idx >= 0 ? (this.parentElement.children[idx + 1] || null) : null }
    appendChild(child) {
      if (child.parentElement) child.parentElement.removeChild(child)
      child.parentElement = this
      this.children.push(child)
      return child
    }
    insertBefore(child, ref) {
      if (child.parentElement) child.parentElement.removeChild(child)
      child.parentElement = this
      const idx = ref ? this.children.indexOf(ref) : -1
      if (idx === -1) this.children.push(child)
      else this.children.splice(idx, 0, child)
      return child
    }
    removeChild(child) { const i = this.children.indexOf(child); if (i !== -1) this.children.splice(i, 1); child.parentElement = null; return child }
    replaceWith(node) { if (!this.parentElement) return; const idx = this.parentElement.children.indexOf(this); if (idx !== -1) { this.parentElement.children[idx] = node; node.parentElement = this.parentElement; this.parentElement = null } }
    remove() { this.parentElement?.removeChild(this) }
    replaceChildren(...nodes) { this.children.length = 0; this._textContent = ''; for (const n of nodes) this.appendChild(n) }
    setAttribute(name, value) {
      const s = String(value)
      this.attrs.set(name, s)
      if (name === 'hidden') this.hidden = s === 'until-found' ? 'until-found' : true
      const existing = this.attributes.find((a) => a.name === name)
      if (existing) existing.value = s
      else this.attributes.push({ name, value: s })
    }
    getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null }
    removeAttribute(name) { this.attrs.delete(name); if (name === 'hidden') this.hidden = false; const i = this.attributes.findIndex((a) => a.name === name); if (i !== -1) this.attributes.splice(i, 1) }
    addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn) }
    removeEventListener(type, fn) { const list = this.listeners.get(type); if (list) this.listeners.set(type, list.filter((f) => f !== fn)) }
    dispatchEvent(evt) { for (const fn of this.listeners.get(evt.type) || []) fn.call(this, evt) }
    contains(node) { let cur = node; while (cur) { if (cur === this) return true; cur = cur.parentElement } return false }
    matches(selector) {
      return selector.split(',').some((raw) => {
        const part = raw.trim()
        if (!part) return false
        if (part.startsWith('.')) return this.classList.contains(part.slice(1))
        const attr = part.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/)
        if (attr) return attr[2] === undefined ? this.attrs.has(attr[1]) : this.getAttribute(attr[1]) === attr[2]
        const tagClass = part.match(/^([a-z0-9-]+)\.([a-z0-9_-]+)$/i)
        if (tagClass) return this.tagName === tagClass[1].toLowerCase() && this.classList.contains(tagClass[2])
        return part.toLowerCase() === this.tagName
      })
    }
    closest(selector) { let cur = this; while (cur) { if (cur.matches(selector)) return cur; cur = cur.parentElement } return null }
    querySelectorAll(selector) {
      const out = []
      const walk = (n) => {
        for (const c of n.children || []) {
          if (c.nodeType === 1 && c.matches(selector)) out.push(c)
          walk(c)
        }
      }
      walk(this)
      return out
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null }
    cloneNode(deep = false) {
      const copy = new El(this.tagName)
      for (const a of this.attributes) copy.setAttribute(a.name, a.value)
      copy._textContent = this._textContent
      copy.value = this.value
      copy.checked = this.checked
      Object.assign(copy.style, this.style)
      if (deep) {
        for (const c of this.children) copy.appendChild(c.nodeType === 3 ? new TextNode(c.textContent) : c.cloneNode(true))
      }
      return copy
    }
    getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 } }
  }
  class TextNode { constructor(t) { this.nodeType = 3; this.textContent = String(t) } }

  const nowTime = new Date(2026, 11, 20, 12, 0, 0).getTime()
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [nowTime])) }
    static now() { return nowTime }
  }

  const database = fakeIndexedDB()
  database.records.set('shroud\0saved-live-1', {
    scope: 'shroud',
    storageId: 'saved-live-1',
    id: 'saved-live-1',
    user: 'mod_alpha',
    createdAt: nowTime - 60_000,
    order: 1,
    expiresAt: nowTime + 6 * 24 * 60 * 60 * 1000,
    vodOffset: null,
    broadcastAt: null,
    moderator: true,
    broadcaster: false,
    vip: false,
    verified: false,
    reply: null,
    deletedReason: '',
    deletedDuration: null,
    fingerprint: 'fp-live-1',
    tree: {
      tag: 'div',
      attributes: [['class', 'ttc-message']],
      children: [
        { tag: 'time', attributes: [['class', 'ttc-time']], children: [{ text: '11:59:00' }] },
        { tag: 'strong', children: [{ text: 'mod_alpha' }] },
        { tag: 'span', children: [{ text: ': saved live hello' }] },
      ],
    },
  })

  const htmlEl = new El('html')
  const head = htmlEl.appendChild(new El('head'))
  const body = htmlEl.appendChild(new El('body'))
  const vodWrap = body.appendChild(new El('div'))
  vodWrap.className = 'video-chat'
  const vodHeader = vodWrap.appendChild(new El('div'))
  vodHeader.className = 'video-chat__header'
  const vodListWrap = vodWrap.appendChild(new El('div'))
  vodListWrap.className = 'video-chat__message-list-wrapper'
  const vodScroller = vodListWrap.appendChild(new El('div'))
  vodScroller.className = 'scrollable-area'

  const vodMsg = vodScroller.appendChild(new El('div'))
  vodMsg.className = 'vod-message'
  vodMsg.setAttribute('data-a-target', 'chat-line-message')
  const vodAuthor = vodMsg.appendChild(new El('a'))
  vodAuthor.className = 'video-chat__message-author'
  vodAuthor.setAttribute('href', '/mod_vod')
  const vodName = vodAuthor.appendChild(new El('span'))
  vodName.setAttribute('data-a-target', 'chat-message-username')
  vodName.setAttribute('data-a-user', 'mod_vod')
  vodName.textContent = 'mod_vod'
  const vodBadge = vodAuthor.appendChild(new El('img'))
  vodBadge.className = 'chat-badge'
  vodBadge.setAttribute('alt', 'Moderator')
  vodBadge.setAttribute('src', 'https://static-cdn.jtvnw.net/badges/v1/3267646d-33f0-4b17-b3df-f923a41db1d0/1')
  const vodBody = vodMsg.appendChild(new El('span'))
  vodBody.setAttribute('data-a-target', 'chat-line-message-body')
  vodBody.textContent = 'vod clip message'
  vodMsg.__reactFiber$test = {
    memoizedProps: { timeStampOffset: 45, message: { id: 'vod-1', contentOffsetSeconds: 45, user: { login: 'mod_vod', displayName: 'mod_vod' } } },
  }

  const doc = {
    readyState: 'complete',
    hidden: false,
    title: 'VOD - Twitch',
    head,
    body,
    documentElement: htmlEl,
    createElement: (t) => new El(t),
    createElementNS: (_ns, t) => new El(t),
    createTextNode: (t) => new TextNode(t),
    querySelectorAll: (sel) => htmlEl.querySelectorAll(sel),
    querySelector: (sel) => htmlEl.querySelector(sel),
    addEventListener: () => {},
    removeEventListener: () => {},
  }

  let resolveGql = null
  const fakeTimers = createFakeTimers()
  const localMap = new Map()
  const win = {
    document: doc,
    indexedDB: database,
    location: { href: 'https://www.twitch.tv/videos/555666', pathname: '/videos/555666' },
    history: { pushState: () => {}, replaceState: () => {} },
    localStorage: { getItem: (k) => (localMap.has(k) ? localMap.get(k) : null), setItem: (k, v) => localMap.set(k, String(v)) },
    MutationObserver: class { observe() {} disconnect() {} },
    addEventListener: () => {},
    getComputedStyle: () => ({ fontFamily: 'Inter', fontSize: '14px', fontWeight: '400', lineHeight: '19.6px', color: 'rgb(239,239,241)' }),
    fetch: () => new Promise((resolve) => { resolveGql = resolve }),
    __twitchTweaksExt: {
      getConfig: () => ({ ...configApi.DEFAULT_CONFIG }),
      getSyncedData: () => ({
        chatSettings: { ...configApi.DEFAULT_CHAT_SETTINGS, moderators: true },
        pinnedStreamers: [],
        favoriteEmotes: [],
        hydrated: true,
      }),
      onConfigChange: () => () => {},
      onStorageSync: () => () => {},
      saveChatSettings: () => {},
      saveFavoriteEmotes: () => {},
      savePinnedStreamers: () => {},
      updateWatchStatus: () => {},
    },
  }
  win.window = win
  win.globalThis = win

  runScript('content/chat-tweaks.js', {
    ...win,
    performance: { now: () => nowTime },
    setTimeout: fakeTimers.setTimeout,
    clearTimeout: fakeTimers.clearTimeout,
    setInterval: fakeTimers.setInterval,
    clearInterval: fakeTimers.clearInterval,
    console,
    Date: FakeDate,
    URL,
  })
  for (let i = 0; i < 10; i++) await flushMicrotasks()

  const styleText = head.children.find((el) => el.id === 'twt-chat-tweaks-style')?.textContent || ''
  assert.match(styleText, /\.ttc-vod-bar\s*\{[^}]*block-size:\s*34px/)
  assert.match(styleText, /\.ttc-panel\s+\.ttc-vod-source-modes\s+button\[aria-pressed="true"\]\s*\{[^}]*border-bottom-color:\s*#9147ff/)
  assert.equal(/\.ttc-vod-time-modes\s+button\[aria-pressed="true"\]\s*\{[^}]*#9147ff/.test(styleText), false)
  assert.match(styleText, /\.ttc-panel\s+\.ttc-vod-time-modes\s+button\[aria-pressed="true"\]\s*\{[^}]*box-shadow:/)

  doc.querySelector('.ttc-toggle').dispatchEvent({ type: 'click' })
  const vodSourceBtn = doc.querySelector('.ttc-vod-source-vod')
  const liveSourceBtn = doc.querySelector('.ttc-vod-source-live')
  const timeModes = doc.querySelector('.ttc-vod-time-modes')
  assert.equal(liveSourceBtn.getAttribute('aria-disabled'), 'true')
  assert.equal(timeModes.hidden, false)
  assert.equal(doc.querySelector('.ttc-list').textContent.includes('vod clip message'), true)

  resolveGql({
    ok: true,
    async json() {
      return { data: { video: { id: '555666', createdAt: new Date(nowTime - 3600_000).toISOString(), broadcastType: 'ARCHIVE', owner: { login: 'shroud' } } } }
    },
  })
  for (let i = 0; i < 10; i++) await flushMicrotasks()
  assert.equal(liveSourceBtn.getAttribute('aria-disabled'), 'false')

  liveSourceBtn.dispatchEvent({ type: 'click', currentTarget: liveSourceBtn })
  for (let i = 0; i < 15; i++) await flushMicrotasks()
  assert.equal(liveSourceBtn.getAttribute('aria-pressed'), 'true')
  assert.equal(vodSourceBtn.getAttribute('aria-pressed'), 'false')
  assert.equal(timeModes.hidden, true)
  assert.equal(doc.querySelector('.ttc-list').textContent.includes('saved live hello'), true)
  assert.equal(doc.querySelector('.ttc-list').textContent.includes('vod clip message'), false)

  vodSourceBtn.dispatchEvent({ type: 'click', currentTarget: vodSourceBtn })
  assert.equal(vodSourceBtn.getAttribute('aria-pressed'), 'true')
  assert.equal(timeModes.hidden, false)
  assert.equal(doc.querySelector('.ttc-list').textContent.includes('vod clip message'), true)

  // Scroll position is preserved independently across VOD 重播 <-> 直播紀錄 and 篩選訊息 <-> 目標設定
  const listEl = doc.querySelector('.ttc-list')
  const viewTargetsBtn = doc.querySelector('.ttc-target-summary')
  const viewMsgsBtn = doc.querySelector('.ttc-view-messages')
  listEl.clientHeight = 120
  Object.defineProperty(listEl, 'scrollHeight', { get() { return 600 }, configurable: true })
  listEl.dispatchEvent({ type: 'wheel', deltaY: -120 })
  listEl.scrollTop = 90
  listEl.dispatchEvent({ type: 'scroll' })

  liveSourceBtn.dispatchEvent({ type: 'click', currentTarget: liveSourceBtn })
  listEl.dispatchEvent({ type: 'wheel', deltaY: -120 })
  listEl.scrollTop = 180
  listEl.dispatchEvent({ type: 'scroll' })

  vodSourceBtn.dispatchEvent({ type: 'click', currentTarget: vodSourceBtn })
  assert.equal(listEl.scrollTop, 90, 'switching back to VOD 重播 must restore its paused scrollTop')

  liveSourceBtn.dispatchEvent({ type: 'click', currentTarget: liveSourceBtn })
  assert.equal(listEl.scrollTop, 180, 'switching back to 直播紀錄 must restore its paused scrollTop')

  viewTargetsBtn.dispatchEvent({ type: 'click' })
  listEl.scrollTop = 0 // simulate browser resetting scrollTop when list is hidden
  viewMsgsBtn.dispatchEvent({ type: 'click' })
  assert.equal(listEl.scrollTop, 180, 'returning from 目標設定 must restore paused scrollTop')
})
