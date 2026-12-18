const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const ROOT = path.join(__dirname, '..')
const EXT_DIR = path.join(ROOT, 'youtube-extension')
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
    runAll: () => {
      for (const [id, entry] of [...timers.entries()]) {
        if (!entry.interval) timers.delete(id)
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
  manifestVersion = '1.0.10',
} = {}) {
  const storageListeners = new Set()
  const messageListeners = new Set()
  const installedListeners = new Set()
  const determiningListeners = new Set()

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

  let activeSender = {
    id: 'mock-id',
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    tab: { id: 42, windowId: 7, url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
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
    _setSender: (s) => { activeSender = s },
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
test('youtube-extension manifest, icons, and popup HTML satisfy MV3 and CSP rules', () => {
  const manifestPath = path.join(EXT_DIR, 'manifest.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))

  assert.equal(manifest.manifest_version, 3)
  assert.equal(manifest.version, '1.0.10')
  assert.deepEqual(manifest.permissions, ['storage', 'downloads'])
  assert.equal(manifest.host_permissions, undefined)

  // Verify no .js file appears in multiple content_scripts blocks
  const seenContentScripts = new Set()
  for (const cs of manifest.content_scripts) {
    for (const file of cs.js) {
      assert.equal(
        seenContentScripts.has(file),
        false,
        `Duplicate content script path across blocks: ${file}`
      )
      seenContentScripts.add(file)
      assert.ok(fs.existsSync(path.join(EXT_DIR, file)), `Missing content script ${file}`)
    }
    if (cs.world === 'MAIN') {
      assert.equal(cs.js.includes('shared/config.js'), false, 'shared/config.js must stay in ISOLATED world')
    }
  }

  // Verify exact block layout and all_frames flags
  assert.equal(manifest.content_scripts.length, 5)
  assert.equal(manifest.content_scripts[0].world, 'ISOLATED')
  assert.equal(manifest.content_scripts[0].all_frames, true)
  assert.equal(manifest.content_scripts[1].world, 'MAIN')
  assert.equal(manifest.content_scripts[1].all_frames, true)
  assert.equal(manifest.content_scripts[2].world, 'MAIN')
  assert.equal(manifest.content_scripts[2].all_frames, false)
  assert.equal(manifest.content_scripts[3].world, 'MAIN')
  assert.equal(manifest.content_scripts[3].all_frames, true)
  assert.deepEqual(manifest.content_scripts[3].matches, [
    'https://www.youtube.com/live_chat*',
    'https://www.youtube.com/live_chat_replay*',
  ])
  assert.equal(manifest.content_scripts[4].world, 'MAIN')
  assert.equal(manifest.content_scripts[4].all_frames, false)
  assert.equal(manifest.content_scripts[4].run_at, 'document_idle')

  // Verify service worker and popup exist
  assert.ok(fs.existsSync(path.join(EXT_DIR, manifest.background.service_worker)))
  assert.ok(fs.existsSync(path.join(EXT_DIR, manifest.action.default_popup)))

  // Verify no legacy CustomEvent bridge calls or innerHTML sinks in extension files
  for (const rel of [
    'shared/config.js',
    'content/bridge.js',
    'content/main-runtime.js',
  ]) {
    const src = fs.readFileSync(path.join(EXT_DIR, rel), 'utf8')
    assert.equal(src.includes('CustomEvent'), false, `${rel} should not use CustomEvent`)
  }
  for (const rel of [
    'shared/config.js',
    'background/service-worker.js',
    'content/bridge.js',
    'content/main-runtime.js',
    'content/player-tweaks.js',
    'content/chat-tweaks.js',
    'content/live-clock.js',
    'content/live-layout.js',
    'content/auto-disable-subtitles.js',
    'content/default-max-quality.js',
    'content/channel-auto-pause.js',
    'popup/popup.js',
  ]) {
    const src = fs.readFileSync(path.join(EXT_DIR, rel), 'utf8')
    assert.equal(/\.innerHTML\s*=/.test(src), false, `${rel} must not assign innerHTML`)
  }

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

  // Verify popup HTML invariants
  const popupHtml = fs.readFileSync(path.join(EXT_DIR, 'popup', 'popup.html'), 'utf8')
  assert.match(popupHtml, /<html[^>]+lang="zh-Hant"/i)
  assert.match(popupHtml, /<meta[^>]+name="color-scheme"[^>]+content="light dark"/i)
  assert.match(popupHtml, /<title>[^<]+<\/title>/i)
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(popupHtml), false)
  assert.equal(/\son[a-z]+\s*=/i.test(popupHtml), false)
})

// =========================================================================
// 2. shared/config.js normalization, sanitization & formatting
// =========================================================================
test('youtube-extension shared/config.js normalizes ranges, sanitizes filenames/paths, and migrates chat configs', () => {
  assert.equal(configApi.sanitizeSubfolder('..\\..\\ScreenShot\\YouTube:Clips*?'), 'ScreenShot/YouTubeClips')
  assert.equal(configApi.sanitizeSubfolder('', 'ScreenShot'), '')
  assert.equal(configApi.sanitizeSubfolder(undefined, 'ScreenShot'), 'ScreenShot')
  assert.equal(configApi.sanitizeSubfolder('   ...   '), '')

  assert.equal(configApi.sanitizeFilename('C:\\temp\\video - 01m23s.png'), 'video - 01m23s.png')
  assert.equal(configApi.sanitizeFilename('evil.exe'), '')
  assert.equal(configApi.sanitizeFilename('a<b>c.png'), 'abc.png')

  // Long CJK/emoji title preserves .png and avoids surrogate split
  const longEmoji = `${'😀'.repeat(180)}.png`
  const sanitizedLong = configApi.sanitizeFilename(longEmoji)
  assert.ok(sanitizedLong.endsWith('.png'))
  assert.equal([...sanitizedLong.slice(0, -4)].length, 150)
  assert.equal(/[\uD800-\uDBFF]$/.test(sanitizedLong.slice(0, -4)), false)

  const normalized = configApi.normalizeExtConfig({
    maxVolumeGain: 99,
    liveCatchupRate: 0.5,
    liveCatchupTargetBuffer: 10,
    liveClockFormat: 9,
    screenshotSubfolder: '..\\Caps',
    playerEnabled: false,
  })
  assert.equal(normalized.playerEnabled, false)
  assert.equal(normalized.maxVolumeGain, 5)
  assert.equal(normalized.liveCatchupRate, 1.1)
  assert.equal(normalized.liveCatchupTargetBuffer, 3)
  assert.equal(normalized.liveClockFormat, 1)
  assert.equal(normalized.screenshotSubfolder, 'Caps')
  assert.equal(normalized.rememberMusicVolume, true)
  assert.equal(configApi.normalizeExtConfig({ rememberMusicVolume: false }).rememberMusicVolume, false)

  assert.deepEqual(plain(configApi.normalizeMusicVolume(25.4)), { volume: 25, muted: false })
  assert.deepEqual(plain(configApi.normalizeMusicVolume({ volume: 150, muted: true })), { volume: 100, muted: true })
  assert.deepEqual(plain(configApi.normalizeMusicVolume({ volume: -5 })), { volume: 0, muted: false })
  assert.equal(configApi.normalizeMusicVolume({ volume: 'bad' }), null)
  assert.equal(configApi.normalizeMusicVolume(null), null)

  // Legacy per-channel + @global YouTube chat settings migration
  const chat = configApi.normalizeChatSettings({
    '@global': {
      moderators: false,
      verified: false,
      users: ['https://www.youtube.com/@AliceChan', 'UCaaaaaaaaaaaaaaaaaaaaaa'],
    },
    'channel:@bob': {
      users: ['Bob', 'https://www.youtube.com/channel/UCbbbbbbbbbbbbbbbbbbbbbb'],
      excludedUsers: ['@TrollOne'],
    },
  })
  assert.equal(chat.moderators, false)
  assert.equal(chat.broadcaster, true)
  assert.equal(chat.verified, false)
  assert.deepEqual(chat.users, [
    '@alicechan',
    'UCaaaaaaaaaaaaaaaaaaaaaa',
    '@bob',
    'UCbbbbbbbbbbbbbbbbbbbbbb',
  ])
  assert.deepEqual(chat.excludedUsers, ['@trollone'])

  const support = configApi.normalizeSupportFilter({
    membership: false,
    colors: { red: false },
  })
  assert.equal(support.membership, false)
  assert.equal(support.milestone, true)
  assert.equal(support.colors.red, false)
  assert.equal(support.colors.blue, true)

  // Target users list is capped at MAX_TARGET_USERS (500)
  assert.equal(configApi.MAX_TARGET_USERS, 500)
  const oversizedUsers = Array.from({ length: 520 }, (_, i) => `@user_${i}`)
  assert.equal(configApi.normalizeUsers(oversizedUsers).length, 500)

  // Target profiles cap keeps active targets first
  const manyProfiles = {}
  for (let i = 0; i < 205; i++) {
    manyProfiles[`@user_${i}`] = { channelId: '', handle: `@User_${i}`, name: `User ${i}` }
  }
  const capped = configApi.normalizeTargetProfiles(manyProfiles, ['@user_0'])
  assert.equal(Object.keys(capped).length, 200)
  assert.ok(capped['@user_0'])

  assert.equal(configApi.formatLiveClockPreview(1), '2022/10/31 06:37:10')
  assert.equal(configApi.formatLiveClockPreview(4), 'Mon 31/10/2022 06:37:10')
})

// =========================================================================
// 3. background/service-worker.js
// =========================================================================
test('youtube-extension service-worker handles install, sender checks, and blob PNG routing', async () => {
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
    __YOUTUBE_TWEAKS_CONFIG__: configApi,
  })

  await chrome._emitInstalled({ reason: 'install' })
  assert.deepEqual(chrome.storage.sync._store.get('extConfig'), configApi.DEFAULT_EXT_CONFIG)

  // Sync quota fallback on install
  const chromeFallback = createChromeMock({ failSyncSet: true })
  runScript('background/service-worker.js', {
    chrome: chromeFallback,
    console,
    Date: MockDate,
    __YOUTUBE_TWEAKS_CONFIG__: configApi,
  })
  await chromeFallback._emitInstalled({ reason: 'install' })
  assert.deepEqual(chromeFallback.storage.local._store.get('extConfigFallback'), configApi.DEFAULT_EXT_CONFIG)

  // Non-YouTube or non-png returns synchronously false
  const nonYt = await chrome._emitDeterminingFilename({
    url: 'https://example.com/file.png',
    filename: 'file.png',
    mime: 'image/png',
  })
  assert.equal(nonYt.async, false)

  // Prepare screenshot download and intercept www.youtube.com blob download
  const prepRes = await chrome.runtime.sendMessage({
    type: 'PREPARE_SCREENSHOT_DOWNLOAD',
    filename: 'stream - 01m10s.png',
    subfolder: '..\\ScreenShot\\YouTube',
  })
  assert.equal(prepRes.ok, true)

  const matchRes = await chrome._emitDeterminingFilename({
    url: 'blob:https://www.youtube.com/1234-5678',
    filename: 'stream - 01m10s.png',
    mime: 'image/png',
  })
  assert.equal(matchRes.async, true)
  assert.deepEqual(plain(matchRes.suggestion), {
    filename: 'ScreenShot/YouTube/stream - 01m10s.png',
    conflictAction: 'uniquify',
  })

  // Second download without pending entry calls suggest() with no filename override
  const unmatchedRes = await chrome._emitDeterminingFilename({
    url: 'blob:https://www.youtube.com/9999',
    filename: 'stream - 01m10s.png',
    mime: 'image/png',
  })
  assert.equal(unmatchedRes.async, true)
  assert.equal(unmatchedRes.suggestion, undefined)

  // music.youtube.com sender and blob URL allowed
  chrome._setSender({
    id: 'mock-id',
    url: 'https://music.youtube.com/watch?v=abc',
    tab: { id: 43, windowId: 7, url: 'https://music.youtube.com/watch?v=abc' },
  })
  const musicPrep = await chrome.runtime.sendMessage({
    type: 'PREPARE_SCREENSHOT_DOWNLOAD',
    filename: 'music.png',
    subfolder: 'MusicCaps',
  })
  assert.equal(musicPrep.ok, true)
  const musicMatch = await chrome._emitDeterminingFilename({
    url: 'blob:https://music.youtube.com/abcd',
    filename: 'music.png',
    mime: 'image/png',
  })
  assert.equal(musicMatch.async, true)
  assert.deepEqual(plain(musicMatch.suggestion), {
    filename: 'MusicCaps/music.png',
    conflictAction: 'uniquify',
  })

  // Expired entry should not rewrite
  await chrome.runtime.sendMessage({
    type: 'PREPARE_SCREENSHOT_DOWNLOAD',
    filename: 'expired.png',
    subfolder: 'ScreenShot',
  })
  now += 70_000
  const expiredRes = await chrome._emitDeterminingFilename({
    url: 'blob:https://www.youtube.com/expired',
    filename: 'expired.png',
    mime: 'image/png',
  })
  assert.equal(expiredRes.async, true)
  assert.equal(expiredRes.suggestion, undefined)

  // Insecure HTTP blob URL must not match
  const httpBlob = await chrome._emitDeterminingFilename({
    url: 'blob:http://www.youtube.com/1234',
    filename: 'http-shot.png',
    mime: 'image/png',
  })
  assert.equal(httpBlob.async, false)

  // Foreign origin or wrong extension ID rejected
  chrome._setSender({
    id: 'mock-id',
    url: 'https://evil.example/',
    tab: { id: 99, windowId: 1, url: 'https://evil.example/' },
  })
  assert.equal(
    await chrome.runtime.sendMessage({ type: 'PREPARE_SCREENSHOT_DOWNLOAD', filename: 'x.png', subfolder: 'S' }),
    undefined
  )
  chrome._setSender({
    id: 'other-ext',
    url: 'https://www.youtube.com/watch?v=x',
    tab: { id: 42, windowId: 7, url: 'https://www.youtube.com/watch?v=x' },
  })
  assert.equal(
    await chrome.runtime.sendMessage({ type: 'PREPARE_SCREENSHOT_DOWNLOAD', filename: 'x.png', subfolder: 'S' }),
    undefined
  )
})

// =========================================================================
// 4. content/bridge.js + content/main-runtime.js
// =========================================================================
function createDualWorldHarness({
  chrome,
  initialLocalStorage = {},
  url = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  isIframe = false,
  clock = { now: 1000 },
} = {}) {
  const fakeTimers = createFakeTimers()
  const localMap = new Map(Object.entries(initialLocalStorage))
  const localStorageMock = {
    getItem: (k) => (localMap.has(k) ? localMap.get(k) : null),
    setItem: (k, v) => localMap.set(k, String(v)),
    removeItem: (k) => localMap.delete(k),
  }

  const parsedUrl = new URL(url)
  const mainMessageListeners = new Set()
  const bridgeMessageListeners = new Set()

  const broadcastMessage = (data) => {
    const cloned = data === undefined ? undefined : JSON.parse(JSON.stringify(data))
    queueMicrotask(() => {
      for (const fn of [...mainMessageListeners]) {
        fn({ data: structuredClone(cloned), source: mainWin, origin: parsedUrl.origin })
      }
      for (const fn of [...bridgeMessageListeners]) {
        fn({ data: structuredClone(cloned), source: bridgeWin, origin: parsedUrl.origin })
      }
    })
  }

  const mainWin = {
    localStorage: localStorageMock,
    location: {
      href: parsedUrl.href,
      origin: parsedUrl.origin,
      hostname: parsedUrl.hostname,
      pathname: parsedUrl.pathname,
    },
    addEventListener: (type, fn) => {
      if (type === 'message') mainMessageListeners.add(fn)
    },
    postMessage: (data) => broadcastMessage(data),
  }
  mainWin.window = mainWin
  mainWin.globalThis = mainWin
  mainWin.top = isIframe ? {} : mainWin

  const bridgeWin = {
    localStorage: localStorageMock,
    location: {
      href: parsedUrl.href,
      origin: parsedUrl.origin,
      hostname: parsedUrl.hostname,
      pathname: parsedUrl.pathname,
    },
    addEventListener: (type, fn) => {
      if (type === 'message') bridgeMessageListeners.add(fn)
    },
    postMessage: (data) => broadcastMessage(data),
    chrome,
    __YOUTUBE_TWEAKS_CONFIG__: configApi,
  }
  bridgeWin.window = bridgeWin
  bridgeWin.globalThis = bridgeWin
  bridgeWin.top = isIframe ? {} : bridgeWin

  runScript('content/bridge.js', {
    ...bridgeWin,
    Date: class extends Date { static now() { return clock.now } },
    setTimeout: fakeTimers.setTimeout,
    clearTimeout: fakeTimers.clearTimeout,
  })

  runScript('content/main-runtime.js', {
    ...mainWin,
    Date,
    URL,
    setTimeout: fakeTimers.setTimeout,
    clearTimeout: fakeTimers.clearTimeout,
  })

  return { mainWin, bridgeWin, localMap, mainMessageListeners, bridgeMessageListeners, fakeTimers }
}

test('bridge migrates localStorage on www.youtube.com, skips unrelated iframes, and syncs live changes', async () => {
  const legacyChat = {
    moderators: true,
    broadcaster: true,
    verified: false,
    users: ['@TargetA'],
    excludedUsers: ['@TrollX'],
  }
  const legacySupport = {
    membership: false,
    milestone: true,
    membershipGift: true,
    gift: true,
    colors: { blue: true, cyan: true, green: true, yellow: false, orange: true, magenta: true, red: true },
  }
  const legacyProfiles = {
    '@targeta': { channelId: 'UCaaaaaaaaaaaaaaaaaaaaaa', handle: '@TargetA', name: 'Target A' },
  }

  const chrome = createChromeMock()
  const { mainWin, localMap } = createDualWorldHarness({
    chrome,
    initialLocalStorage: {
      [configApi.LOCAL_STORAGE_KEYS.chatSettings]: JSON.stringify(legacyChat),
      [configApi.LOCAL_STORAGE_KEYS.supportFilter]: JSON.stringify(legacySupport),
      [configApi.LOCAL_STORAGE_KEYS.targetProfiles]: JSON.stringify(legacyProfiles),
    },
  })

  await flushMicrotasks()

  assert.equal(mainWin.__YOUTUBE_TWEAKS_EXT_ACTIVE__, true)
  const synced = plain(mainWin.__youtubeTweaksExt.getSyncedData())
  assert.equal(synced.hydrated, true)
  assert.equal(synced.chatSettings.verified, false)
  assert.deepEqual(synced.chatSettings.users, ['@targeta'])
  assert.equal(synced.supportFilter.membership, false)
  assert.equal(synced.supportFilter.colors.yellow, false)
  assert.equal(synced.targetProfiles['@targeta'].name, 'Target A')

  const meta = plain(chrome.storage.local._store.get(configApi.STORAGE_KEYS.migrationMeta))
  assert.equal(meta.migratedFromLocalStorage, true)
  assert.deepEqual(meta.migratedKeys.sort(), ['chatSettings', 'supportFilter', 'targetProfiles'])

  // Cleared localStorage is restored from chrome.storage on next tab
  const harness2 = createDualWorldHarness({ chrome, initialLocalStorage: {} })
  await flushMicrotasks()
  assert.ok(harness2.localMap.get(configApi.LOCAL_STORAGE_KEYS.chatSettings))
  assert.ok(harness2.localMap.get(configApi.LOCAL_STORAGE_KEYS.supportFilter))
  assert.ok(harness2.localMap.get(configApi.LOCAL_STORAGE_KEYS.targetProfiles))

  // Unrelated /embed/ iframe bails out without initializing bridge or main-runtime
  const embedHarness = createDualWorldHarness({
    chrome,
    url: 'https://www.youtube.com/embed/dQw4w9WgXcQ',
    isIframe: true,
  })
  await flushMicrotasks()
  assert.equal(embedHarness.mainWin.__youtubeTweaksExt, undefined)

  // Embedded /live_chat iframe DOES initialize bridge and main-runtime
  const chatFrameHarness = createDualWorldHarness({
    chrome,
    url: 'https://www.youtube.com/live_chat?v=dQw4w9WgXcQ',
    isIframe: true,
  })
  await flushMicrotasks()
  assert.equal(chatFrameHarness.mainWin.__YOUTUBE_TWEAKS_EXT_ACTIVE__, true)
  assert.deepEqual(plain(chatFrameHarness.mainWin.__youtubeTweaksExt.getSyncedData().chatSettings.users), ['@targeta'])

  // music.youtube.com does NOT migrate chat localStorage keys
  const musicChrome = createChromeMock()
  const musicHarness = createDualWorldHarness({
    chrome: musicChrome,
    url: 'https://music.youtube.com/watch?v=abc',
    initialLocalStorage: {
      [configApi.LOCAL_STORAGE_KEYS.chatSettings]: JSON.stringify(legacyChat),
    },
  })
  await flushMicrotasks()
  assert.equal(musicChrome.storage.sync._store.get(configApi.STORAGE_KEYS.chatSettings), undefined)
  assert.ok(musicHarness.localMap.get(configApi.LOCAL_STORAGE_KEYS.extConfig))

  // Live storage.onChanged propagates extConfig to main-runtime without reload
  const observed = []
  chatFrameHarness.mainWin.__youtubeTweaksExt.onConfigChange((cfg) => {
    observed.push({ format: cfg.liveClockFormat, chat: cfg.chatEnabled })
  })
  await chrome.storage.sync.set({
    [configApi.STORAGE_KEYS.extConfig]: {
      ...configApi.DEFAULT_EXT_CONFIG,
      liveClockFormat: 4,
      chatEnabled: false,
    },
  })
  await flushMicrotasks()
  assert.deepEqual(observed, [{ format: 4, chat: false }])

  // Foreign message events must be ignored
  for (const fn of chatFrameHarness.mainMessageListeners) {
    fn({
      source: {},
      origin: 'https://www.youtube.com',
      data: {
        __youtubeTweaksBridge: configApi.BRIDGE_CHANNEL,
        direction: configApi.BRIDGE_DIR_TO_MAIN,
        payload: { type: 'SYNC_STATE', extConfig: { ...configApi.DEFAULT_EXT_CONFIG, liveClockFormat: 6 } },
      },
    })
    fn({
      source: chatFrameHarness.mainWin,
      origin: 'https://evil.example',
      data: {
        __youtubeTweaksBridge: configApi.BRIDGE_CHANNEL,
        direction: configApi.BRIDGE_DIR_TO_MAIN,
        payload: { type: 'SYNC_STATE', extConfig: { ...configApi.DEFAULT_EXT_CONFIG, liveClockFormat: 6 } },
      },
    })
  }
  await flushMicrotasks()
  assert.equal(chatFrameHarness.mainWin.__youtubeTweaksExt.getConfig().liveClockFormat, 4)

  // __youtubeTweaksExt API is frozen and non-enumerable
  assert.equal(Object.isFrozen(chatFrameHarness.mainWin.__youtubeTweaksExt), true)
  assert.equal(Object.prototype.propertyIsEnumerable.call(chatFrameHarness.mainWin, '__youtubeTweaksExt'), false)

  // Cold-start synchronous extConfig seed prevents disabled flash
  const coldStart = createDualWorldHarness({
    chrome,
    initialLocalStorage: {
      [configApi.LOCAL_STORAGE_KEYS.extConfig]: JSON.stringify({
        ...configApi.DEFAULT_EXT_CONFIG,
        playerEnabled: false,
        chatEnabled: false,
      }),
    },
  })
  assert.equal(coldStart.mainWin.__youtubeTweaksExt.getConfig().playerEnabled, false)
  assert.equal(coldStart.mainWin.__youtubeTweaksExt.getConfig().chatEnabled, false)

  // Sync quota fallback + screenshot round-trip
  chrome.storage.sync.setFailOnSet(true)
  chatFrameHarness.mainWin.__youtubeTweaksExt.saveSupportFilter({ membership: false })
  await flushMicrotasks()
  assert.equal(
    chrome.storage.local._store.get(configApi.STORAGE_KEYS.supportFilterFallback).membership,
    false
  )

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === 'PREPARE_SCREENSHOT_DOWNLOAD') sendResponse({ ok: true })
  })
  const prep = await chatFrameHarness.mainWin.__youtubeTweaksExt.prepareScreenshotDownload('shot.png', 'ScreenShot', 200)
  assert.equal(prep.ok, true)
  assert.equal(localMap.size, 4)

  // Music volume migrates, mirrors only on music.youtube.com, and syncs live
  const musicVolChrome = createChromeMock()
  const musicVolHarness = createDualWorldHarness({
    chrome: musicVolChrome,
    url: 'https://music.youtube.com/watch?v=abc',
    initialLocalStorage: {
      [configApi.LOCAL_STORAGE_KEYS.musicVolume]: JSON.stringify({ volume: 22, muted: false }),
    },
  })
  await flushMicrotasks()
  assert.deepEqual(plain(musicVolChrome.storage.sync._store.get(configApi.STORAGE_KEYS.musicVolume)), { volume: 22, muted: false })
  assert.deepEqual(plain(musicVolHarness.mainWin.__youtubeTweaksExt.getSyncedData().musicVolume), { volume: 22, muted: false })

  // Cleared localStorage is restored from chrome.storage.sync on next music tab
  const musicVolHarness2 = createDualWorldHarness({
    chrome: musicVolChrome,
    url: 'https://music.youtube.com/watch?v=def',
    initialLocalStorage: {},
  })
  await flushMicrotasks()
  assert.deepEqual(
    JSON.parse(musicVolHarness2.localMap.get(configApi.LOCAL_STORAGE_KEYS.musicVolume)),
    { volume: 22, muted: false }
  )
  musicVolHarness2.mainWin.__youtubeTweaksExt.saveMusicVolume({ volume: 35, muted: true })
  await flushMicrotasks()
  assert.deepEqual(plain(musicVolChrome.storage.sync._store.get(configApi.STORAGE_KEYS.musicVolume)), { volume: 35, muted: true })
  assert.deepEqual(
    plain(musicVolHarness.mainWin.__youtubeTweaksExt.getSyncedData().musicVolume),
    { volume: 35, muted: true }
  )
})

// =========================================================================
// 5. content/player-tweaks.js
// =========================================================================
test('player-tweaks gates DVR unlock, controls, wheel volume, catchup, screenshot, and music host', async () => {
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
    get isConnected() { return Boolean(this._parent || this.tagName === 'html') }
    get parentElement() { return this._parent || null }
    set parentElement(p) { this._parent = p }
    get nextElementSibling() {
      const sibs = this._parent?.children
      if (!sibs) return null
      const i = sibs.indexOf(this)
      return i >= 0 ? (sibs[i + 1] || null) : null
    }
    appendChild(c) {
      c.remove?.()
      c._parent = this
      this.children.push(c)
      return c
    }
    append(...nodes) {
      for (const n of nodes) this.appendChild(n)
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
    setAttribute(k, v) {
      this.attrs.set(k, String(v))
      if (k === 'class') this.className = String(v)
      if (k === 'id') this.id = String(v)
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
        this.dataset[camel] = String(v)
      }
      if (k === 'hidden') this._hidden = true
    }
    getAttribute(k) { return this.attrs.get(k) || null }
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
    closest(sel) { return this.matches(sel) ? this : (this._parent?.closest?.(sel) || null) }
    contains(node) {
      if (node === this) return true
      return this.children.some((c) => c.contains(node))
    }
    getBoundingClientRect() { return { left: 0, top: 0, width: 800, height: 450 } }
    matches(sel) {
      return sel.split(',').some((p) => {
        p = p.trim()
        if (!p) return false
        if (p.startsWith('#')) return this.id === p.slice(1) || this.getAttribute('id') === p.slice(1)
        if (p.startsWith('button.')) return this.tagName === 'button' && (this.className || '').split(/\s+/).includes(p.slice(7))
        if (p.startsWith('a.')) return this.tagName === 'a' && (this.className || '').split(/\s+/).includes(p.slice(2))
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

  const moviePlayer = body.appendChild(new El('div'))
  moviePlayer.id = 'movie_player'
  moviePlayer.className = 'html5-video-player'
  let currentVolume = 50
  let currentRate = 1
  let isLive = true
  moviePlayer.getVolume = () => currentVolume
  moviePlayer.setVolume = (v) => { currentVolume = v }
  moviePlayer.unMute = () => {}
  moviePlayer.getPlaybackRate = () => currentRate
  moviePlayer.setPlaybackRate = (r) => { currentRate = r }
  moviePlayer.getVideoData = () => ({ isLive })

  const videoContainer = moviePlayer.appendChild(new El('div'))
  videoContainer.className = 'html5-video-container'
  const video = videoContainer.appendChild(new El('video'))
  video.videoWidth = 1920
  video.videoHeight = 1080
  video.volume = 0.5
  video.playbackRate = 1
  video.paused = false
  video.ended = false
  video.currentSrc = 'blob:https://www.youtube.com/stream'
  video.buffered = { length: 1, start: () => 0, end: () => 4 }
  video.currentTime = 0

  const rightControls = moviePlayer.appendChild(new El('div'))
  rightControls.className = 'ytp-right-controls'
  const sizeBtn = rightControls.appendChild(new El('button'))
  sizeBtn.className = 'ytp-size-button ytp-button'

  const progressBar = moviePlayer.appendChild(new El('div'))
  progressBar.className = 'ytp-progress-bar'
  progressBar.setAttribute('aria-valuenow', '125')

  const titleLink = moviePlayer.appendChild(new El('a'))
  titleLink.className = 'ytp-title-link'
  titleLink.textContent = '😀'.repeat(150)

  let gainNodeRef = null
  class AudioContextMock {
    constructor() { this.state = 'running'; this.destination = {} }
    createGain() {
      gainNodeRef = { gain: { value: 1 }, connect: () => {}, disconnect: () => {} }
      return gainNodeRef
    }
    createMediaElementSource() { return { connect: () => {}, disconnect: () => {} } }
  }

  const docListeners = new Map()
  const doc = {
    readyState: 'complete',
    head,
    body,
    documentElement: htmlEl,
    title: 'Test - YouTube',
    createElement: (t) => {
      const e = new El(t)
      if (t === 'canvas') {
        e.getContext = () => ({ drawImage: () => {} })
        e.toBlob = (cb) => cb(new Blob())
      }
      return e
    },
    createElementNS: (_ns, t) => new El(t),
    querySelectorAll: (sel) => htmlEl.querySelectorAll(sel),
    querySelector: (sel) => htmlEl.querySelector(sel),
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, [])
      docListeners.get(type).push(fn)
    },
    removeEventListener: () => {},
  }

  class URLMock extends URL {
    static createObjectURL() { return 'blob:https://www.youtube.com/shot' }
    static revokeObjectURL() {}
  }

  const ytcfgStore = {
    WEB_PLAYER_CONTEXT_CONFIGS: {
      WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_WATCH: {
        serializedExperimentFlags: 'foo=1&html5_max_live_dvr_window_plus_margin_secs=43200&bar=2',
      },
    },
  }
  const ytcfgMock = {
    d: () => ytcfgStore,
    set: () => {},
  }

  const win = {
    document: doc,
    location: {
      href: 'https://www.youtube.com/watch?v=live123',
      hostname: 'www.youtube.com',
      origin: 'https://www.youtube.com',
      pathname: '/watch',
    },
    AudioContext: AudioContextMock,
    MutationObserver: class { observe() {} disconnect() {} },
    AbortController,
    Node: El,
    HTMLElement: El,
    URL: URLMock,
    navigator: {},
    JSON: { parse: JSON.parse },
    ytcfg: ytcfgMock,
    addEventListener: () => {},
    removeEventListener: () => {},
    __youtubeTweaksExt: {
      getConfig: () => ({ ...extCfg }),
      onConfigChange: (fn) => { cfgListeners.add(fn); return () => cfgListeners.delete(fn) },
      prepareScreenshotDownload: async (filename, subfolder) => {
        prepCalls.push({ filename, subfolder })
        return { ok: true }
      },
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
    Blob: class {},
    console,
    Date,
  })

  await flushMicrotasks()

  // Root attrs & DVR unlock active
  assert.equal(htmlEl.dataset.yttHideClutter, 'true')
  assert.equal(htmlEl.dataset.yttShortsTweaks, 'true')
  assert.match(
    ytcfgStore.WEB_PLAYER_CONTEXT_CONFIGS.WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_WATCH.serializedExperimentFlags,
    /html5_max_live_dvr_window_plus_margin_secs=604800/
  )

  const parsedWhenEnabled = win.JSON.parse(JSON.stringify({
    videoDetails: { isLive: true, isLiveDvrEnabled: false },
  }))
  assert.equal(parsedWhenEnabled.videoDetails.isLiveDvrEnabled, true)

  extCfg = { ...extCfg, dvrUnlockEnabled: false }
  for (const fn of cfgListeners) fn(extCfg)
  const parsedWhenDisabled = win.JSON.parse(JSON.stringify({
    videoDetails: { isLive: true, isLiveDvrEnabled: false },
  }))
  assert.equal(parsedWhenDisabled.videoDetails.isLiveDvrEnabled, false)

  // Control buttons order: [live, speed, photo, size]
  assert.deepEqual(
    rightControls.children.map((c) => c.className),
    [
      'ytp-live-catchup-button ytp-button',
      'ytp-speed-button ytp-button',
      'ytp-photo-button ytp-button',
      'ytp-size-button ytp-button',
    ]
  )

  // Wheel volume + live maxVolumeGain updates
  for (const fn of docListeners.get('wheel') || []) {
    fn({
      target: video,
      deltaY: -100,
      ctrlKey: false,
      preventDefault: () => {},
      stopImmediatePropagation: () => {},
    })
  }
  assert.equal(currentVolume, 55)
  assert.ok(gainNodeRef)
  assert.ok(Math.abs(gainNodeRef.gain.value - 1.65) < 1e-9)

  extCfg = { ...extCfg, maxVolumeGain: 2, hidePlayerClutter: false }
  for (const fn of cfgListeners) fn(extCfg)
  assert.equal(htmlEl.dataset.yttHideClutter, 'false')
  assert.ok(Math.abs(gainNodeRef.gain.value - 1.1) < 1e-9)

  // Disabling wheelVolumeEnabled resets gain to 1
  extCfg = { ...extCfg, wheelVolumeEnabled: false }
  for (const fn of cfgListeners) fn(extCfg)
  assert.equal(gainNodeRef.gain.value, 1)

  // Live catchup uses custom rate and stops when liveCatchupEnabled becomes false
  extCfg = { ...extCfg, liveCatchupRate: 1.75, liveCatchupTargetBuffer: 0.5 }
  for (const fn of cfgListeners) fn(extCfg)
  const liveBtn = rightControls.querySelector('button.ytp-live-catchup-button')
  liveBtn.dispatchEvent({ type: 'click' })
  assert.equal(currentRate, 1.75)

  extCfg = { ...extCfg, liveCatchupEnabled: false }
  for (const fn of cfgListeners) fn(extCfg)
  assert.equal(rightControls.querySelector('button.ytp-live-catchup-button'), null)
  assert.equal(currentRate, 1)

  // Screenshot preserves .png even on 150-emoji title and calls prepareScreenshotDownload
  const photoBtn = rightControls.querySelector('button.ytp-photo-button')
  photoBtn.dispatchEvent({ type: 'click' })
  await flushMicrotasks()
  assert.equal(prepCalls.length, 1)
  assert.equal(prepCalls[0].subfolder, 'ScreenShot')
  assert.ok(prepCalls[0].filename.endsWith(' - 2m05s.png'))
  assert.equal(downloadClicks.length, 1)
  assert.equal(downloadClicks[0], prepCalls[0].filename)

  // Master disable tears down injected buttons & floating bar
  extCfg = { ...extCfg, playerEnabled: false }
  for (const fn of cfgListeners) fn(extCfg)
  assert.equal(rightControls.children.length, 1)
  assert.equal(moviePlayer.querySelector('#yt-player-tweaks-float-bar'), null)
})

test('player-tweaks skips DOM injection at cold start when playerEnabled is false and gates YouTube Music', async () => {
  let extCfg = { ...configApi.DEFAULT_EXT_CONFIG, playerEnabled: false }
  const cfgListeners = new Set()

  class El {
    constructor(tag = 'div') {
      this.tagName = tag
      this.nodeType = 1
      this.children = []
      this.attrs = new Map()
      this.dataset = {}
      this.style = {}
      this.listeners = new Map()
      this.textContent = ''
    }
    get isConnected() { return Boolean(this._parent || this.tagName === 'html') }
    get parentElement() { return this._parent || null }
    set parentElement(p) { this._parent = p }
    get nextElementSibling() {
      const sibs = this._parent?.children
      if (!sibs) return null
      const i = sibs.indexOf(this)
      return i >= 0 ? (sibs[i + 1] || null) : null
    }
    appendChild(c) { c._parent = this; this.children.push(c); return c }
    append(...nodes) { for (const n of nodes) this.appendChild(n) }
    insertBefore(c) { c._parent = this; this.children.push(c); return c }
    remove() { if (this._parent) { this._parent.children = this._parent.children.filter((x) => x !== this); this._parent = null } }
    setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'class') this.className = String(v); if (k === 'id') this.id = String(v) }
    getAttribute(k) { return this.attrs.get(k) || null }
    removeAttribute(k) { this.attrs.delete(k) }
    click() {}
    addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn) }
    closest(sel) { return this.matches(sel) ? this : (this._parent?.closest?.(sel) || null) }
    matches(sel) {
      const matchAtom = (el, p) => {
        if (!el || el.nodeType !== 1) return false
        if (!p || p === '*') return true
        if (p.startsWith('#')) return el.id === p.slice(1) || el.getAttribute('id') === p.slice(1)
        if (p.startsWith('button.')) return el.tagName === 'button' && (el.className || '').split(/\s+/).includes(p.slice(7))
        if (p.startsWith('a.')) return el.tagName === 'a' && (el.className || '').split(/\s+/).includes(p.slice(2))
        if (p.startsWith('.')) return (el.className || '').split(/\s+/).includes(p.slice(1))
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
    querySelectorAll(sel) {
      return this.children.filter((c) => c.nodeType === 1).flatMap((c) => [...(c.matches(sel) ? [c] : []), ...c.querySelectorAll(sel)])
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null }
  }

  const htmlEl = new El('html')
  const head = htmlEl.appendChild(new El('head'))
  const body = htmlEl.appendChild(new El('body'))
  const player = body.appendChild(new El('div'))
  player.id = 'movie_player'
  player.appendChild(new El('div')).className = 'html5-video-container'
  const rightControls = player.appendChild(new El('div'))
  rightControls.className = 'ytp-right-controls'
  rightControls.appendChild(new El('button')).className = 'ytp-size-button'
  player.appendChild(new El('div')).className = 'ytp-progress-bar'
  player.appendChild(new El('video'))

  const doc = {
    readyState: 'complete',
    head,
    body,
    documentElement: htmlEl,
    createElement: (t) => new El(t),
    createElementNS: (_ns, t) => new El(t),
    querySelector: (s) => htmlEl.querySelector(s),
    querySelectorAll: (s) => htmlEl.querySelectorAll(s),
    addEventListener: () => {},
  }
  const win = {
    document: doc,
    location: { href: 'https://www.youtube.com/watch?v=x', hostname: 'www.youtube.com', origin: 'https://www.youtube.com', pathname: '/watch' },
    MutationObserver: class { observe() {} disconnect() {} },
    AbortController,
    Node: El,
    HTMLElement: El,
    JSON: { parse: JSON.parse },
    addEventListener: () => {},
    removeEventListener: () => {},
    __youtubeTweaksExt: {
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
  })
  await flushMicrotasks()

  assert.equal(rightControls.children.length, 1)
  assert.equal(head.querySelector('#ytt-player-tweaks-style').disabled, true)

  extCfg = { ...extCfg, playerEnabled: true }
  for (const fn of cfgListeners) fn(extCfg)
  await flushMicrotasks()
  assert.equal(head.querySelector('#ytt-player-tweaks-style').disabled, false)
  assert.equal(rightControls.children.length, 4)

  // YouTube Music wheel volume gating
  const mHtml = new El('html')
  const mHead = mHtml.appendChild(new El('head'))
  const mBody = mHtml.appendChild(new El('body'))
  const volWrap = mBody.appendChild(new El('div'))
  volWrap.className = 'ytMusicMiniPlayerVolumeWrapper'
  const volTarget = volWrap.appendChild(new El('div'))
  let musicVol = 40
  const mPlayer = mBody.appendChild(new El('div'))
  mPlayer.id = 'movie_player'
  mPlayer.getVolume = () => musicVol
  mPlayer.setVolume = (v) => { musicVol = v }
  mPlayer.unMute = () => {}
  mPlayer.appendChild(new El('video'))

  const mDocListeners = new Map()
  let mCfg = { ...configApi.DEFAULT_EXT_CONFIG, wheelVolumeEnabled: false }
  const mWin = {
    document: {
      readyState: 'complete',
      head: mHead,
      body: mBody,
      documentElement: mHtml,
      createElement: (t) => new El(t),
      querySelector: (s) => mHtml.querySelector(s),
      querySelectorAll: (s) => mHtml.querySelectorAll(s),
      addEventListener: (t, fn) => {
        if (!mDocListeners.has(t)) mDocListeners.set(t, [])
        mDocListeners.get(t).push(fn)
      },
    },
    location: { href: 'https://music.youtube.com/', hostname: 'music.youtube.com', origin: 'https://music.youtube.com', pathname: '/' },
    innerWidth: 1280,
    innerHeight: 720,
    MutationObserver: class { observe() {} disconnect() {} },
    AbortController,
    Node: El,
    HTMLElement: El,
    addEventListener: () => {},
    removeEventListener: () => {},
    __youtubeTweaksExt: {
      getConfig: () => ({ ...mCfg }),
      onConfigChange: () => () => {},
    },
  }
  mWin.window = mWin
  mWin.globalThis = mWin
  runScript('content/player-tweaks.js', {
    ...mWin,
    setTimeout: fakeTimers.setTimeout,
    clearTimeout: fakeTimers.clearTimeout,
    setInterval: fakeTimers.setInterval,
    clearInterval: fakeTimers.clearInterval,
    console,
    Date,
  })
  for (const fn of mDocListeners.get('wheel') || []) {
    fn({ target: volTarget, deltaY: -100, ctrlKey: false, preventDefault: () => {}, stopImmediatePropagation: () => {} })
  }
  assert.equal(musicVol, 40)
  mCfg = { ...mCfg, wheelVolumeEnabled: true }
  for (const fn of mDocListeners.get('wheel') || []) {
    fn({ target: volTarget, deltaY: -100, ctrlKey: false, preventDefault: () => {}, stopImmediatePropagation: () => {} })
  }
  assert.equal(musicVol, 45)
})

test('player-tweaks remembers and restores YouTube Music volume across cold starts and overrides initial 50 reset', async () => {
  class El {
    constructor(tag = 'div') {
      this.tagName = tag
      this.nodeType = 1
      this.children = []
      this.attrs = new Map()
      this.dataset = {}
      this.style = {}
      this.listeners = new Map()
      this.textContent = ''
      this.value = ''
      this.muted = false
      this.volume = 0.5
    }
    get isConnected() { return Boolean(this._parent || this.tagName === 'html') }
    get parentElement() { return this._parent || null }
    set parentElement(p) { this._parent = p }
    appendChild(c) { c._parent = this; this.children.push(c); return c }
    append(...nodes) { for (const n of nodes) this.appendChild(n) }
    remove() { if (this._parent) { this._parent.children = this._parent.children.filter((x) => x !== this); this._parent = null } }
    setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'class') this.className = String(v); if (k === 'id') this.id = String(v) }
    getAttribute(k) { return this.attrs.get(k) || null }
    removeAttribute(k) { this.attrs.delete(k) }
    click() {}
    addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn) }
    dispatchEvent(evt) {
      for (const fn of this.listeners.get(evt.type) || []) fn(evt)
    }
    closest(sel) { return this.matches(sel) ? this : (this._parent?.closest?.(sel) || null) }
    matches(sel) {
      const matchAtom = (el, p) => {
        if (!el || el.nodeType !== 1) return false
        if (!p || p === '*') return true
        const attrMatch = p.match(/^([a-z0-9-]+)?\[([a-z0-9-]+)="([^"]*)"\]$/i)
        if (attrMatch) {
          if (attrMatch[1] && attrMatch[1].toLowerCase() !== el.tagName.toLowerCase()) return false
          return el.getAttribute(attrMatch[2]) === attrMatch[3] || el[attrMatch[2]] === attrMatch[3]
        }
        if (p.startsWith('#')) return el.id === p.slice(1) || el.getAttribute('id') === p.slice(1)
        if (p.startsWith('button.')) return el.tagName === 'button' && (el.className || '').split(/\s+/).includes(p.slice(7))
        if (p.startsWith('a.')) return el.tagName === 'a' && (el.className || '').split(/\s+/).includes(p.slice(2))
        if (p.startsWith('.')) return (el.className || '').split(/\s+/).includes(p.slice(1))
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
    querySelectorAll(sel) {
      return this.children.filter((c) => c.nodeType === 1).flatMap((c) => [...(c.matches(sel) ? [c] : []), ...c.querySelectorAll(sel)])
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null }
  }

  const runMusicHarness = ({ savedVolume = null, rememberMusicVolume = true } = {}) => {
    const html = new El('html')
    const head = html.appendChild(new El('head'))
    const body = html.appendChild(new El('body'))
    const volWrap = body.appendChild(new El('div'))
    volWrap.className = 'ytMusicMiniPlayerVolumeWrapper'
    const wizSlider = volWrap.appendChild(new El('input'))
    wizSlider.type = 'range'
    wizSlider.setAttribute('type', 'range')
    wizSlider.value = '50'
    let sliderEvents = 0
    wizSlider.addEventListener('input', () => { sliderEvents++ })
    const muteBtn = volWrap.appendChild(new El('button'))
    muteBtn.className = 'ytMusicMiniPlayerMuteButton'

    let playerVol = 50
    let playerMuted = false
    const setVolumeHistory = []
    const player = body.appendChild(new El('div'))
    player.id = 'movie_player'
    player.getVolume = () => playerVol
    player.setVolume = (v) => {
      setVolumeHistory.push(Number(v))
      playerVol = Number(v)
      video.volume = Number(v) / 100
    }
    player.isMuted = () => playerMuted
    player.mute = () => { playerMuted = true; video.muted = true }
    player.unMute = () => { playerMuted = false; video.muted = false }
    const video = player.appendChild(new El('video'))
    video.volume = 0.5
    video.paused = false

    let gainNode = null
    let mediaSourcesCreated = 0
    const audioCtx = {
      state: 'running',
      destination: {},
      createGain: () => {
        gainNode = { gain: { value: 1 }, connect: () => {} }
        return gainNode
      },
      createMediaElementSource: () => {
        mediaSourcesCreated++
        return { connect: () => {}, disconnect: () => {} }
      },
      resume: async () => {},
    }

    const docListeners = new Map()
    const winListeners = new Map()
    const lsMap = new Map()
    const ssMap = new Map()
    const localStorage = {
      getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
      setItem: (k, v) => lsMap.set(k, String(v)),
    }
    const sessionStorage = {
      getItem: (k) => (ssMap.has(k) ? ssMap.get(k) : null),
      setItem: (k, v) => ssMap.set(k, String(v)),
    }

    let extCfg = { ...configApi.DEFAULT_EXT_CONFIG, rememberMusicVolume }
    let syncedState = savedVolume ? { ...savedVolume } : null
    const savedCalls = []
    const storageListeners = new Set()
    const cfgListeners = new Set()
    const fakeTimers = createFakeTimers()
    let now = 10_000
    const MockDate = class extends Date { static now() { return now } }

    const win = {
      document: {
        readyState: 'complete',
        head,
        body,
        documentElement: html,
        createElement: (t) => new El(t),
        querySelector: (s) => html.querySelector(s),
        querySelectorAll: (s) => html.querySelectorAll(s),
        addEventListener: (t, fn) => {
          if (!docListeners.has(t)) docListeners.set(t, [])
          docListeners.get(t).push(fn)
        },
        removeEventListener: (t, fn) => {
          if (docListeners.has(t)) docListeners.set(t, docListeners.get(t).filter((f) => f !== fn))
        },
      },
      localStorage,
      sessionStorage,
      location: { href: 'https://music.youtube.com/', hostname: 'music.youtube.com', origin: 'https://music.youtube.com', pathname: '/' },
      innerWidth: 1280,
      innerHeight: 720,
      MutationObserver: class { observe() {} disconnect() {} },
      AbortController,
      Node: El,
      HTMLElement: El,
      AudioContext: function () { return audioCtx },
      addEventListener: (t, fn) => {
        if (!winListeners.has(t)) winListeners.set(t, [])
        winListeners.get(t).push(fn)
      },
      removeEventListener: (t, fn) => {
        if (winListeners.has(t)) winListeners.set(t, winListeners.get(t).filter((f) => f !== fn))
      },
      __youtubeTweaksExt: {
        getConfig: () => ({ ...extCfg }),
        getSyncedData: () => ({ musicVolume: syncedState ? { ...syncedState } : null, hydrated: true }),
        saveMusicVolume: (next) => {
          syncedState = { ...next }
          savedCalls.push({ ...next })
        },
        onConfigChange: (fn) => { cfgListeners.add(fn); return () => cfgListeners.delete(fn) },
        onStorageSync: (fn) => { storageListeners.add(fn); return () => storageListeners.delete(fn) },
      },
    }
    win.window = win
    win.globalThis = win

    runScript('content/player-tweaks.js', {
      ...win,
      setTimeout: fakeTimers.setTimeout,
      clearTimeout: fakeTimers.clearTimeout,
      setInterval: fakeTimers.setInterval,
      clearInterval: fakeTimers.clearInterval,
      console,
      Date: MockDate,
    })

    const emitDoc = (type, evt) => {
      for (const fn of docListeners.get(type) || []) fn(evt)
    }

    return {
      getPlayerVol: () => playerVol,
      getVideoVol: () => video.volume,
      getGainValue: () => gainNode?.gain?.value,
      getMediaSourcesCreated: () => mediaSourcesCreated,
      getSetVolumeHistory: () => setVolumeHistory,
      setPlayerVolRaw: (v, vidV = v / 100) => { playerVol = v; video.volume = vidV },
      getWizVol: () => wizSlider.value,
      getSliderEvents: () => sliderEvents,
      getLsMap: () => lsMap,
      getSavedCalls: () => savedCalls,
      wizSlider,
      muteBtn,
      volWrap,
      video,
      fakeTimers,
      emitDoc,
      setNow: (t) => { now = t },
      setRemember: (v) => { extCfg = { ...extCfg, rememberMusicVolume: v }; for (const fn of cfgListeners) fn(extCfg) },
    }
  }

  // 1. Cold start sets 24% directly when player starts at 50%
  const h1 = runMusicHarness({ savedVolume: { volume: 24, muted: false } })
  assert.equal(h1.getPlayerVol(), 24)
  assert.equal(h1.getVideoVol(), 0.24)
  assert.equal(h1.getWizVol(), '24')
  assert.ok(h1.getSliderEvents() >= 1)
  assert.deepEqual(h1.getSetVolumeHistory(), [24])
  assert.equal(h1.getLsMap().get('yt-player-volume'), undefined)

  // Untrusted synthetic slider change event & global ArrowDown scroll do NOT count as user adjustment
  h1.wizSlider.value = '50'
  h1.emitDoc('change', { type: 'change', isTrusted: false, target: h1.wizSlider })
  h1.emitDoc('keydown', { key: 'ArrowDown', ctrlKey: false, altKey: false, metaKey: false, target: h1.video })
  assert.equal(h1.getSavedCalls().length, 0)

  // Simulate player.getVolume() returning 24 while actual video.volume stays stuck at 0.5 until playing force-nudges 23 -> 24
  h1.setPlayerVolRaw(24, 0.5)
  h1.emitDoc('playing', { target: h1.video })
  assert.deepEqual(h1.getSetVolumeHistory().slice(-2), [23, 24])
  assert.equal(h1.getVideoVol(), 0.24)
  assert.equal(h1.getMediaSourcesCreated(), 1)
  assert.ok(Math.abs(h1.getGainValue() - 0.72) < 1e-9)

  // Simulate late reset back to 50 on timeupdate (>2s after playback start); still restored to 24
  h1.setPlayerVolRaw(50, 0.5)
  h1.emitDoc('timeupdate', { target: h1.video })
  h1.emitDoc('timeupdate', { target: h1.video })
  h1.setPlayerVolRaw(50, 0.5)
  h1.emitDoc('timeupdate', { target: h1.video })
  assert.equal(h1.getPlayerVol(), 24)
  assert.equal(h1.getVideoVol(), 0.24)

  h1.setPlayerVolRaw(50, 0.5)
  h1.wizSlider.value = '50'
  h1.emitDoc('volumechange', { target: h1.video })
  assert.equal(h1.getPlayerVol(), 24)
  assert.equal(h1.getVideoVol(), 0.24)
  h1.fakeTimers.runAll()
  assert.equal(h1.getSavedCalls().length, 0)

  // 2. Real user wheel & trusted slider drag persist the new volume cleanly
  h1.emitDoc('wheel', {
    target: h1.volWrap,
    deltaY: -100,
    ctrlKey: false,
    preventDefault: () => {},
    stopImmediatePropagation: () => {},
  })
  assert.equal(h1.getPlayerVol(), 29)
  assert.deepEqual(JSON.parse(h1.getLsMap().get(configApi.LOCAL_STORAGE_KEYS.musicVolume)), { volume: 29, muted: false })
  h1.fakeTimers.runAll()
  assert.deepEqual(h1.getSavedCalls().at(-1), { volume: 29, muted: false })

  // User drags range slider to 65 and releases (trusted change triggers immediate sync)
  h1.emitDoc('pointerdown', { target: h1.wizSlider })
  h1.wizSlider.value = '65'
  h1.emitDoc('change', { type: 'change', isTrusted: true, target: h1.wizSlider })
  assert.deepEqual(h1.getSavedCalls().at(-1), { volume: 65, muted: false })

  // 3. Disabled rememberMusicVolume leaves 50 untouched and does not save
  const h2 = runMusicHarness({ savedVolume: { volume: 18, muted: false }, rememberMusicVolume: false })
  assert.equal(h2.getPlayerVol(), 50)
  h2.emitDoc('wheel', {
    target: h2.volWrap,
    deltaY: -100,
    ctrlKey: false,
    preventDefault: () => {},
    stopImmediatePropagation: () => {},
  })
  h2.fakeTimers.runAll()
  assert.equal(h2.getSavedCalls().length, 0)
})

// =========================================================================
// 6. Idle scripts: live-clock, live-layout, auto-disable-subtitles, default-max-quality, channel-auto-pause
// =========================================================================
test('idle scripts support live config toggles, instant liveClockFormat updates, and ignore unrelated changes', async () => {
  class El {
    constructor(tag = 'div') {
      this.tagName = tag
      this.nodeType = 1
      this.children = []
      this.attrs = new Map()
      this.style = { setProperty: () => {}, removeProperty: () => {} }
      this.listeners = new Map()
      this.textContent = ''
      this.paused = false
    }
    get isConnected() { return Boolean(this._parent || this.tagName === 'html') }
    get parentElement() { return this._parent || null }
    set parentElement(p) { this._parent = p }
    get classList() {
      const self = this
      return {
        contains: (name) => (self.className || '').split(/\s+/).includes(name),
      }
    }
    appendChild(c) { c._parent = this; this.children.push(c); return c }
    remove() { if (this._parent) { this._parent.children = this._parent.children.filter((x) => x !== this); this._parent = null } }
    setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'class') this.className = String(v); if (k === 'id') this.id = String(v) }
    getAttribute(k) { return this.attrs.get(k) || null }
    hasAttribute(k) { return this.attrs.has(k) }
    addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn) }
    removeEventListener(type, fn) { if (this.listeners.has(type)) this.listeners.set(type, this.listeners.get(type).filter((x) => x !== fn)) }
    closest() { return null }
    pause() { this.paused = true }
    click() {}
    matches(sel) {
      const matchAtom = (el, p) => {
        if (!el || el.nodeType !== 1) return false
        p = p.replace(/:not\([^)]+\)/g, '')
        if (!p || p === '*') return true
        if (p.startsWith('#')) return el.id === p.slice(1) || el.getAttribute('id') === p.slice(1)
        if (p.startsWith('button.')) return el.tagName === 'button' && (el.className || '').split(/\s+/).includes(p.slice(7))
        if (p.startsWith('a.')) return el.tagName === 'a' && (el.className || '').split(/\s+/).includes(p.slice(2))
        if (p.startsWith('.')) return (el.className || '').split(/\s+/).includes(p.slice(1))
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
    querySelectorAll(sel) {
      return this.children.filter((c) => c.nodeType === 1).flatMap((c) => [...(c.matches(sel) ? [c] : []), ...c.querySelectorAll(sel)])
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null }
  }

  // 6a. live-clock.js
  let clockCfg = { ...configApi.DEFAULT_EXT_CONFIG }
  const clockListeners = new Set()
  const cHtml = new El('html')
  const cHead = cHtml.appendChild(new El('head'))
  const cBody = cHtml.appendChild(new El('body'))
  const bottom = cBody.appendChild(new El('div'))
  bottom.className = 'ytp-chrome-bottom'
  const timeContents = bottom.appendChild(new El('div'))
  timeContents.className = 'ytp-time-contents'
  bottom.appendChild(new El('div')).className = 'ytp-time-wrapper'
  const pb = bottom.appendChild(new El('div'))
  pb.className = 'ytp-progress-bar'
  pb.setAttribute('aria-valuenow', '10')
  const mf = cBody.appendChild(new El('div'))
  mf.id = 'microformat'
  const mfScript = mf.appendChild(new El('script'))
  const startIso = new Date(2022, 9, 31, 6, 37, 0).toISOString()
  const endIso = new Date(2022, 9, 31, 7, 37, 0).toISOString()
  mfScript.textContent = JSON.stringify({
    embedUrl: 'https://www.youtube.com/embed/vid1',
    publication: { startDate: startIso, endDate: endIso },
  })

  const fakeTimers = createFakeTimers()
  const clockWin = {
    document: {
      head: cHead,
      body: cBody,
      documentElement: cHtml,
      createElement: (t) => new El(t),
      querySelector: (s) => cHtml.querySelector(s),
      querySelectorAll: (s) => cHtml.querySelectorAll(s),
      addEventListener: () => {},
    },
    location: { href: 'https://www.youtube.com/watch?v=vid1', origin: 'https://www.youtube.com', pathname: '/watch' },
    MutationObserver: class { observe() {} disconnect() {} },
    URL,
    Intl,
    Date,
    setTimeout: fakeTimers.setTimeout,
    clearTimeout: fakeTimers.clearTimeout,
    setInterval: fakeTimers.setInterval,
    clearInterval: fakeTimers.clearInterval,
    __youtubeTweaksExt: {
      getConfig: () => ({ ...clockCfg }),
      onConfigChange: (fn) => { clockListeners.add(fn); return () => clockListeners.delete(fn) },
    },
  }
  clockWin.window = clockWin
  runScript('content/live-clock.js', clockWin)
  await flushMicrotasks()
  const clockEl = cHtml.querySelector('#yt-live-clock-absolute')
  assert.ok(clockEl)
  assert.equal(clockEl.textContent, '(2022/10/31 06:37:10)')

  clockCfg = { ...clockCfg, liveClockFormat: 4 }
  for (const fn of clockListeners) fn(clockCfg)
  assert.equal(clockEl.textContent, '(Mon 31/10/2022 06:37:10)')

  clockCfg = { ...clockCfg, liveClockEnabled: false }
  for (const fn of clockListeners) fn(clockCfg)
  assert.equal(cHtml.querySelector('#yt-live-clock-absolute'), null)

  clockCfg = { ...clockCfg, liveClockEnabled: true }
  for (const fn of clockListeners) fn(clockCfg)
  await flushMicrotasks()
  assert.ok(cHtml.querySelector('#yt-live-clock-absolute'))

  // 6b. live-layout.js
  let layoutCfg = { ...configApi.DEFAULT_EXT_CONFIG }
  const layoutListeners = new Set()
  const lHtml = new El('html')
  const lHead = lHtml.appendChild(new El('head'))
  const lBody = lHtml.appendChild(new El('body'))
  const flexy = lBody.appendChild(new El('ytd-watch-flexy'))
  flexy.theater = true
  const mp = lBody.appendChild(new El('div'))
  mp.id = 'movie_player'
  mp.appendChild(new El('video'))
  let resizeEvents = 0
  const lWin = {
    document: {
      head: lHead,
      body: lBody,
      documentElement: lHtml,
      fullscreenElement: null,
      querySelector: (s) => lHtml.querySelector(s),
      createElement: (t) => new El(t),
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    location: { pathname: '/watch' },
    innerWidth: 1600,
    innerHeight: 900,
    scrollY: 0,
    scrollTo: () => {},
    screen: { availWidth: 1920 },
    getComputedStyle: () => ({ display: 'none', visibility: 'hidden' }),
    MutationObserver: class { observe() {} disconnect() {} },
    Event: class { constructor(t) { this.type = t } },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: (e) => { if (e.type === 'resize') resizeEvents++ },
    requestAnimationFrame: (fn) => { fn(); return 1 },
    cancelAnimationFrame: () => {},
    setTimeout: fakeTimers.setTimeout,
    clearTimeout: fakeTimers.clearTimeout,
    setInterval: fakeTimers.setInterval,
    clearInterval: fakeTimers.clearInterval,
    __youtubeTweaksExt: {
      getConfig: () => ({ ...layoutCfg }),
      onConfigChange: (fn) => { layoutListeners.add(fn); return () => layoutListeners.delete(fn) },
    },
  }
  lWin.window = lWin
  runScript('content/live-layout.js', lWin)
  await flushMicrotasks()
  assert.ok(lHead.querySelector('#yt-theater-fill'))

  layoutCfg = { ...layoutCfg, liveLayoutEnabled: false }
  for (const fn of layoutListeners) fn(layoutCfg)
  assert.equal(lHead.querySelector('#yt-theater-fill'), null)
  assert.ok(resizeEvents >= 1)

  // 6c. auto-disable-subtitles.js ignores unrelated changes after manual re-enable
  let subCfg = { ...configApi.DEFAULT_EXT_CONFIG }
  const subListeners = new Set()
  let subtitlesOn = true
  let toggleCount = 0
  const sHtml = new El('html')
  const sPlayer = sHtml.appendChild(new El('div'))
  sPlayer.id = 'movie_player'
  sPlayer.isSubtitlesOn = () => subtitlesOn
  sPlayer.toggleSubtitles = () => { subtitlesOn = !subtitlesOn; toggleCount++ }
  runScript('content/auto-disable-subtitles.js', {
    window: {},
    document: {
      documentElement: sHtml,
      querySelector: (s) => sHtml.querySelector(s),
      addEventListener: () => {},
    },
    location: { pathname: '/watch' },
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout: fakeTimers.setTimeout,
    clearTimeout: fakeTimers.clearTimeout,
    setInterval: fakeTimers.setInterval,
    clearInterval: fakeTimers.clearInterval,
    __youtubeTweaksExt: {
      getConfig: () => ({ ...subCfg }),
      onConfigChange: (fn) => { subListeners.add(fn); return () => subListeners.delete(fn) },
    },
  })
  await flushMicrotasks()
  assert.equal(subtitlesOn, false)
  assert.equal(toggleCount, 1)

  // User manually turns subtitles back on; unrelated config change does not re-disable
  subtitlesOn = true
  subCfg = { ...subCfg, maxVolumeGain: 4 }
  for (const fn of subListeners) fn(subCfg)
  await flushMicrotasks()
  assert.equal(subtitlesOn, true)
  assert.equal(toggleCount, 1)

  // 6d. default-max-quality.js
  let qCfg = { ...configApi.DEFAULT_EXT_CONFIG }
  const qListeners = new Set()
  let appliedQ = []
  const qHtml = new El('html')
  const qPlayer = qHtml.appendChild(new El('div'))
  qPlayer.id = 'movie_player'
  qPlayer.getAvailableQualityLevels = () => ['hd2160', 'hd1080']
  qPlayer.setPlaybackQualityRange = (q) => appliedQ.push(q)
  runScript('content/default-max-quality.js', {
    window: {},
    document: {
      documentElement: qHtml,
      querySelector: (s) => qHtml.querySelector(s),
      addEventListener: () => {},
    },
    location: { pathname: '/watch' },
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout: fakeTimers.setTimeout,
    clearTimeout: fakeTimers.clearTimeout,
    setInterval: fakeTimers.setInterval,
    clearInterval: fakeTimers.clearInterval,
    __youtubeTweaksExt: {
      getConfig: () => ({ ...qCfg }),
      onConfigChange: (fn) => { qListeners.add(fn); return () => qListeners.delete(fn) },
    },
  })
  await flushMicrotasks()
  assert.deepEqual(appliedQ, ['hd2160'])
  qCfg = { ...qCfg, maxVolumeGain: 2 }
  for (const fn of qListeners) fn(qCfg)
  await flushMicrotasks()
  assert.deepEqual(appliedQ, ['hd2160'])

  // 6e. channel-auto-pause.js
  let pCfg = { ...configApi.DEFAULT_EXT_CONFIG }
  const pListeners = new Set()
  const pHtml = new El('html')
  const browse = pHtml.appendChild(new El('ytd-browse'))
  const chVideo = browse.appendChild(new El('video'))
  chVideo.paused = false
  runScript('content/channel-auto-pause.js', {
    window: {},
    document: {
      documentElement: pHtml,
      querySelector: (s) => pHtml.querySelector(s),
      addEventListener: () => {},
    },
    location: { pathname: '/@testchannel' },
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout: fakeTimers.setTimeout,
    clearTimeout: fakeTimers.clearTimeout,
    setInterval: fakeTimers.setInterval,
    clearInterval: fakeTimers.clearInterval,
    __youtubeTweaksExt: {
      getConfig: () => ({ ...pCfg }),
      onConfigChange: (fn) => { pListeners.add(fn); return () => pListeners.delete(fn) },
    },
  })
  await flushMicrotasks()
  assert.equal(chVideo.paused, true)
})

// =========================================================================
// 7. content/chat-tweaks.js
// =========================================================================
test('chat-tweaks gates styles, UI mounts, and storage sync cleanly with deterministic clock', async () => {
  let extCfg = { ...configApi.DEFAULT_EXT_CONFIG }
  const cfgListeners = new Set()
  const syncListeners = new Set()
  const savedCalls = { chatSettings: [], supportFilter: [], targetProfiles: [] }
  let nowPerf = 1000

  class El {
    constructor(tag = 'div') {
      this.tagName = tag
      this.nodeType = 1
      this.children = []
      this.attrs = new Map()
      this.dataset = {}
      this.style = { setProperty: () => {}, removeProperty: () => {} }
      this.listeners = new Map()
      this.hidden = false
      this.disabled = false
      this.checked = false
      this.indeterminate = false
      this.value = ''
      this._textContent = ''
      this.className = ''
      this.scrollTop = 0
      this.scrollHeight = 100
      this.clientHeight = 100
      this.inert = false
    }
    get isConnected() {
      let cur = this
      while (cur) {
        if (cur === doc || cur === htmlEl) return true
        cur = cur.parentElement
      }
      return false
    }
    get textContent() { return (this._textContent || '') + this.children.map((c) => c.textContent).join('') }
    set textContent(v) { this._textContent = String(v); this.replaceChildren() }
    get firstChild() { return this.children[0] || null }
    get childNodes() {
      return [...(this._textContent ? [{ nodeType: 3, textContent: this._textContent }] : []), ...this.children]
    }
    get attributes() {
      const m = new Map(this.attrs)
      if (this.className) m.set('class', this.className)
      return [...m].map(([name, value]) => ({ name, value }))
    }
    get classList() {
      const self = this
      const set = () => new Set((self.className || '').split(/\s+/).filter(Boolean))
      const commit = (s) => { self.className = [...s].join(' ') }
      return {
        contains: (n) => set().has(n),
        add: (...names) => { const s = set(); for (const n of names) s.add(n); commit(s) },
        remove: (...names) => { const s = set(); for (const n of names) s.delete(n); commit(s) },
        toggle: (n, force) => {
          const s = set()
          const next = force === undefined ? !s.has(n) : !!force
          if (next) s.add(n); else s.delete(n)
          commit(s)
          return next
        },
      }
    }
    appendChild(c) { c.remove?.(); c.parentElement = this; this.children.push(c); return c }
    insertAdjacentElement(pos, el) {
      if (!this.parentElement) return el
      const sibs = this.parentElement.children
      const idx = sibs.indexOf(this)
      if (pos === 'afterend' && idx >= 0) {
        el.remove?.()
        el.parentElement = this.parentElement
        sibs.splice(idx + 1, 0, el)
      } else if (pos === 'beforebegin' && idx >= 0) {
        el.remove?.()
        el.parentElement = this.parentElement
        sibs.splice(idx, 0, el)
      }
      return el
    }
    remove() {
      if (this.parentElement) {
        this.parentElement.children = this.parentElement.children.filter((x) => x !== this)
        this.parentElement = null
      }
    }
    replaceChildren() { for (const c of [...this.children]) c.remove?.(); this.children.length = 0 }
    setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'class') this.className = String(v); if (k === 'id') this.id = String(v); if (k === 'hidden') this.hidden = true }
    getAttribute(k) { return this.attrs.get(k) || null }
    removeAttribute(k) { this.attrs.delete(k); if (k === 'hidden') this.hidden = false }
    hasAttribute(k) { return this.attrs.has(k) }
    addEventListener(t, fn) { if (!this.listeners.has(t)) this.listeners.set(t, []); this.listeners.get(t).push(fn) }
    removeEventListener() {}
    dispatchEvent(e) { for (const fn of this.listeners.get(e.type) || []) fn(e) }
    cloneNode(deep = false) {
      const c = new El(this.tagName)
      for (const [k, v] of this.attrs) c.setAttribute(k, v)
      c._textContent = this._textContent
      if (deep) for (const ch of this.children) c.appendChild(ch.cloneNode(true))
      return c
    }
    contains(t) { return Boolean(t && (t === this || this.children.some((c) => c === t || c.contains?.(t)))) }
    getBoundingClientRect() { return { left: 0, top: 0, width: 340, height: 500, bottom: 500 } }
    getClientRects() { return [this.getBoundingClientRect()] }
    matches(sel) {
      const matchAtom = (el, p) => {
        if (!el || el.nodeType !== 1) return false
        if (!p || p === '*') return true
        if (p.startsWith('#')) return el.id === p.slice(1) || el.getAttribute('id') === p.slice(1)
        if (p.startsWith('button.')) return el.tagName === 'button' && (el.className || '').split(/\s+/).includes(p.slice(7))
        if (p.startsWith('a.')) return el.tagName === 'a' && (el.className || '').split(/\s+/).includes(p.slice(2))
        if (p.startsWith('.')) return (el.className || '').split(/\s+/).includes(p.slice(1))
        const attr = p.match(/^\[([^=\]^]+)(\^?)=(?:"([^"]*)")?\]$/)
        if (attr) return attr[3] === undefined ? el.attrs.has(attr[1]) : (attr[2] === '^' ? String(el.getAttribute(attr[1]) || '').startsWith(attr[3]) : el.getAttribute(attr[1]) === attr[3])
        const tagAttr = p.match(/^([a-z0-9-]+)\[([^=\]^]+)(\^?)=(?:"([^"]*)")?\]$/i)
        if (tagAttr) return el.tagName === tagAttr[1].toLowerCase() && (tagAttr[4] === undefined ? el.attrs.has(tagAttr[2]) : (tagAttr[3] === '^' ? String(el.getAttribute(tagAttr[2]) || '').startsWith(tagAttr[4]) : el.getAttribute(tagAttr[2]) === tagAttr[4]))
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
      return this.children.filter((c) => c.nodeType === 1).flatMap((c) => [...(c.matches(sel) ? [c] : []), ...c.querySelectorAll(sel)])
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null }
  }

  const htmlEl = new El('html')
  const head = htmlEl.appendChild(new El('head'))
  const body = htmlEl.appendChild(new El('body'))
  const app = body.appendChild(new El('yt-live-chat-app'))
  const renderer = app.appendChild(new El('yt-live-chat-renderer'))
  const header = renderer.appendChild(new El('yt-live-chat-header-renderer'))
  const headerActions = header.appendChild(new El('div'))
  const contextMenu = headerActions.appendChild(new El('div'))
  contextMenu.id = 'live-chat-header-context-menu'
  const closeBtn = headerActions.appendChild(new El('div'))
  closeBtn.id = 'close-button'
  closeBtn.appendChild(new El('button'))
  const itemList = renderer.appendChild(new El('yt-live-chat-item-list-renderer'))
  const scroller = itemList.appendChild(new El('div'))
  scroller.id = 'item-scroller'
  const items = scroller.appendChild(new El('div'))
  items.id = 'items'
  const showMore = itemList.appendChild(new El('div'))
  showMore.id = 'show-more'

  const msgLine = items.appendChild(new El('yt-live-chat-text-message-renderer'))
  const authorName = msgLine.appendChild(new El('span'))
  authorName.id = 'author-name'
  authorName.textContent = '@alice'
  const msgBody = msgLine.appendChild(new El('span'))
  msgBody.id = 'message'
  msgBody.textContent = 'hi'

  const doc = {
    readyState: 'complete',
    hidden: false,
    head,
    body,
    documentElement: htmlEl,
    createElement: (t) => new El(t),
    createElementNS: (_ns, t) => new El(t),
    createTextNode: (t) => ({ nodeType: 3, textContent: t, remove: () => {} }),
    querySelector: (s) => htmlEl.querySelector(s),
    querySelectorAll: (s) => htmlEl.querySelectorAll(s),
    addEventListener: () => {},
  }

  const win = {
    document: doc,
    location: { href: 'https://www.youtube.com/live_chat?v=abc', origin: 'https://www.youtube.com', pathname: '/live_chat', search: '?v=abc' },
    localStorage: { getItem: () => null, setItem: () => {} },
    MutationObserver: class { observe() {} disconnect() {} },
    AbortController,
    HTMLElement: El,
    Node: El,
    URL,
    getComputedStyle: () => ({ color: '#ffffff', display: 'none', visibility: 'hidden' }),
    getSelection: () => null,
    addEventListener: () => {},
    __youtubeTweaksExt: {
      getConfig: () => ({ ...extCfg }),
      getSyncedData: () => ({
        chatSettings: { ...configApi.DEFAULT_CHAT_SETTINGS, users: ['@synced_user'] },
        supportFilter: { ...configApi.DEFAULT_SUPPORT_FILTER, colors: { ...configApi.DEFAULT_SUPPORT_FILTER.colors } },
        targetProfiles: {},
        hydrated: true,
      }),
      onConfigChange: (fn) => { cfgListeners.add(fn); return () => cfgListeners.delete(fn) },
      onStorageSync: (fn) => { syncListeners.add(fn); return () => syncListeners.delete(fn) },
      saveChatSettings: (v) => savedCalls.chatSettings.push(v),
      saveSupportFilter: (v) => savedCalls.supportFilter.push(v),
      saveTargetProfiles: (v) => savedCalls.targetProfiles.push(v),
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
    requestAnimationFrame: (fn) => { fn(); return 1 },
    cancelAnimationFrame: () => {},
    console,
    Date,
  })

  // Style elements mounted and active; buttons mounted in [contextMenu, filter, sc, reload, close] order
  const chatStyles = head.querySelectorAll('style')
  assert.equal(chatStyles.length, 3)
  assert.ok(chatStyles.every((s) => s.disabled === false))
  assert.deepEqual(
    headerActions.children.map((c) => c.id),
    [
      'live-chat-header-context-menu',
      'yt-chat-tweaks-filter-button',
      'yt-chat-tweaks-sc-button',
      'yt-chat-tweaks-reload-button',
      'close-button',
    ]
  )
  assert.equal(authorName.getAttribute('role'), 'button')
  assert.ok(doc.querySelector('.ytcf-view-messages'))
  assert.ok(doc.querySelector('.ytcf-target-summary'))
  assert.equal(doc.querySelector('.ytcf-mode-include').textContent, '包含 1')
  assert.equal(doc.querySelector('.ytcf-mode-exclude').textContent, '排除 0')

  // Switching to 目標設定 updates count pill to N 位, and enforces UC-only Channel ID addition
  doc.querySelector('.ytcf-target-summary').dispatchEvent({ type: 'click' })
  assert.equal(doc.querySelector('.ytcf-count').textContent, '1 位')
  const userInput = doc.querySelector('[name="users"]')
  const targetForm = doc.querySelector('.ytcf-users')
  const targetStatus = doc.querySelector('.ytcf-target-status')

  userInput.value = '@bob'
  targetForm.dispatchEvent({ type: 'submit', preventDefault: () => {} })
  assert.equal(savedCalls.chatSettings.length, 0)
  assert.equal(targetStatus.textContent, '請輸入有效的 UC 頻道 ID（UC 開頭共 24 碼）。')

  userInput.value = 'https://www.youtube.com/channel/UCbbbbbbbbbbbbbbbbbbbbbb'
  targetForm.dispatchEvent({ type: 'submit', preventDefault: () => {} })
  assert.equal(savedCalls.chatSettings.length, 0)
  assert.equal(targetStatus.textContent, '請輸入有效的 UC 頻道 ID（UC 開頭共 24 碼）。')

  userInput.value = 'UCbbbbbbbbbbbbbbbbbbbbbb'
  targetForm.dispatchEvent({ type: 'submit', preventDefault: () => {} })
  assert.equal(savedCalls.chatSettings.length, 1)
  assert.deepEqual(plain(savedCalls.chatSettings[0].users), ['@synced_user', 'UCbbbbbbbbbbbbbbbbbbbbbb'])
  assert.equal(doc.querySelector('.ytcf-mode-include').textContent, '包含 2')
  assert.equal(doc.querySelector('.ytcf-count').textContent, '2 位')

  // Style A SC master chip updates to partial (◐) when one color tier is unchecked
  const blueColorToggle = doc.querySelector('[data-sc-color="blue"]')
  blueColorToggle.checked = false
  blueColorToggle.dispatchEvent({ type: 'change' })
  assert.equal(doc.querySelector('.ytcf-sc-option--master').dataset.state, 'partial')
  assert.equal(doc.querySelector('.ytcf-sc-master-icon').textContent, '◐')

  // Switch back to 篩選訊息 and verify filtered message search + clear button
  doc.querySelector('.ytcf-view-messages').dispatchEvent({ type: 'click' })
  doc.querySelector('#yt-chat-tweaks-filter-button').dispatchEvent({ type: 'click' })
  const msgSearch = doc.querySelector('[name="search-messages"]')
  const msgClear = doc.querySelector('.ytcf-message-search-clear')
  assert.equal(msgClear.hidden, true)
  msgSearch.value = 'no_match_query'
  msgSearch.dispatchEvent({ type: 'input' })
  assert.equal(msgClear.hidden, false)
  assert.equal(doc.querySelector('.ytcf-count').textContent, '0 則符合')
  msgClear.dispatchEvent({ type: 'click' })
  assert.equal(msgSearch.value, '')
  assert.equal(msgClear.hidden, true)

  // Toggling verified role persists via __youtubeTweaksExt.saveChatSettings
  const verifiedToggle = doc.querySelector('[name="verified"]')
  verifiedToggle.checked = false
  verifiedToggle.dispatchEvent({ type: 'change' })
  assert.equal(savedCalls.chatSettings.length, 2)
  assert.equal(savedCalls.chatSettings[1].verified, false)

  // Unrelated config change does not unmount or disrupt header buttons
  extCfg = { ...extCfg, maxVolumeGain: 4 }
  for (const fn of cfgListeners) fn(extCfg)
  assert.ok(doc.querySelector('#yt-chat-tweaks-filter-button'))

  // Disabling chatEnabled removes injected buttons/panel, disables styles, and strips author role
  extCfg = { ...extCfg, chatEnabled: false }
  for (const fn of cfgListeners) fn(extCfg)
  assert.ok(chatStyles.every((s) => s.disabled === true))
  assert.equal(doc.querySelector('#yt-chat-tweaks-filter-button'), null)
  assert.equal(doc.querySelector('#yt-chat-tweaks-sc-button'), null)
  assert.equal(doc.querySelector('#yt-chat-tweaks-reload-button'), null)
  assert.equal(doc.querySelector('.ytcf-panel'), null)
  assert.equal(authorName.getAttribute('role'), null)

  // Re-enabling restores buttons cleanly in order
  extCfg = { ...extCfg, chatEnabled: true }
  for (const fn of cfgListeners) fn(extCfg)
  assert.ok(chatStyles.every((s) => s.disabled === false))
  assert.deepEqual(
    headerActions.children.map((c) => c.id),
    [
      'live-chat-header-context-menu',
      'yt-chat-tweaks-filter-button',
      'yt-chat-tweaks-sc-button',
      'yt-chat-tweaks-reload-button',
      'close-button',
    ]
  )
})

// =========================================================================
// 8. popup/popup.js
// =========================================================================
test('youtube-extension popup hydrates settings, disables dependencies, locks during load, and preserves lists on reset', async () => {
  const chrome = createChromeMock({
    syncInitial: {
      [configApi.STORAGE_KEYS.extConfig]: {
        ...configApi.DEFAULT_EXT_CONFIG,
        maxVolumeGain: 2.5,
        liveClockFormat: 3,
      },
      [configApi.STORAGE_KEYS.chatSettings]: {
        ...configApi.DEFAULT_CHAT_SETTINGS,
        users: ['@alice', '@bob'],
        excludedUsers: ['@troll'],
      },
    },
    localInitial: {
      [configApi.STORAGE_KEYS.targetProfiles]: {
        '@alice': { channelId: 'UCaaaaaaaaaaaaaaaaaaaaaa', handle: '@Alice', name: 'Alice' },
      },
      [configApi.STORAGE_KEYS.migrationMeta]: {
        migratedFromLocalStorage: true,
        migratedAt: 1000,
        migratedKeys: ['chatSettings'],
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

  const formEl = makeEl('form', 'settings-form')
  makeEl('span', 'ext-version')
  makeEl('span', 'sync-badge', { hidden: true })
  makeEl('p', 'status')
  makeEl('p', 'synced-summary')

  const playerEnabled = makeEl('input', 'player-enabled')
  const playerOptions = makeEl('fieldset', 'player-options')
  makeEl('input', 'dvr-unlock-enabled')
  makeEl('input', 'hide-player-clutter')
  makeEl('input', 'shorts-tweaks-enabled')
  const wheelVolume = makeEl('input', 'wheel-volume-enabled')
  const maxVolumeGain = makeEl('input', 'max-volume-gain', { value: '3' })
  const maxVolumeGainOut = makeEl('output', 'max-volume-gain-output')
  const rememberMusicVolume = makeEl('input', 'remember-music-volume')
  makeEl('input', 'speed-button-enabled')
  const screenshotEnabled = makeEl('input', 'screenshot-enabled')
  const screenshotUseSub = makeEl('input', 'screenshot-use-subfolder')
  const screenshotSubfolder = makeEl('input', 'screenshot-subfolder', { value: 'ScreenShot' })
  const liveCatchupEnabled = makeEl('input', 'live-catchup-enabled')
  const liveCatchupRate = makeEl('input', 'live-catchup-rate', { value: '1.5' })
  makeEl('output', 'live-catchup-rate-output')
  const liveCatchupBuffer = makeEl('input', 'live-catchup-target-buffer', { value: '0.5' })
  makeEl('output', 'live-catchup-target-buffer-output')

  makeEl('input', 'auto-disable-subtitles-enabled')
  makeEl('input', 'default-max-quality-enabled')
  makeEl('input', 'channel-auto-pause-enabled')
  makeEl('input', 'live-layout-enabled')
  const liveClockEnabled = makeEl('input', 'live-clock-enabled')
  const liveClockFormat = makeEl('select', 'live-clock-format', {
    options: [1, 2, 3, 4, 5, 6].map((v) => ({ value: String(v), textContent: '' })),
  })
  const chatEnabled = makeEl('input', 'chat-enabled')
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
    __YOUTUBE_TWEAKS_CONFIG__: configApi,
    setTimeout: fakeTimers.setTimeout,
    clearTimeout: fakeTimers.clearTimeout,
    module: { exports: {} },
  })

  const initPromise1 = ctx.module.exports.initPopup(doc)
  const initPromise2 = ctx.module.exports.initPopup(doc)

  // Locked before load completes
  assert.equal(playerEnabled.disabled, true)
  assert.equal(chatEnabled.disabled, true)
  assert.equal(playerOptions.disabled, true)
  assert.equal(resetBtn.disabled, true)
  await resetBtn.dispatchEvent({ type: 'click' })

  releaseSyncGet()
  const [ctrl1, ctrl2] = await Promise.all([initPromise1, initPromise2])
  assert.equal(ctrl1, ctrl2)
  assert.equal(playerEnabled.disabled, false)
  assert.equal(resetBtn.disabled, false)

  assert.equal(elements.get('ext-version').textContent, 'v1.0.10')
  assert.equal(rememberMusicVolume.checked, true)
  rememberMusicVolume.checked = false
  await rememberMusicVolume.dispatchEvent({ type: 'change' })
  assert.equal(chrome.storage.sync._store.get('extConfig').rememberMusicVolume, false)
  rememberMusicVolume.checked = true
  await rememberMusicVolume.dispatchEvent({ type: 'change' })
  assert.equal(chrome.storage.sync._store.get('extConfig').rememberMusicVolume, true)
  assert.equal(elements.get('sync-badge').hidden, false)
  assert.equal(elements.get('sync-badge').textContent, '已自動遷移舊資料')
  assert.equal(maxVolumeGain.value, '2.5')
  assert.equal(maxVolumeGainOut.textContent, '2.5×（250%）')
  assert.equal(liveClockFormat.value, '3')
  assert.equal(
    elements.get('synced-summary').textContent,
    '已同步：包含 2 · 排除 1 · 已快取頻道 1'
  )

  // Dependent disabled states
  wheelVolume.checked = false
  await wheelVolume.dispatchEvent({ type: 'change' })
  assert.equal(maxVolumeGain.disabled, true)

  screenshotEnabled.checked = false
  await screenshotEnabled.dispatchEvent({ type: 'change' })
  assert.equal(screenshotUseSub.disabled, true)
  assert.equal(screenshotSubfolder.disabled, true)

  liveCatchupEnabled.checked = false
  await liveCatchupEnabled.dispatchEvent({ type: 'change' })
  assert.equal(liveCatchupRate.disabled, true)
  assert.equal(liveCatchupBuffer.disabled, true)

  liveClockEnabled.checked = false
  await liveClockEnabled.dispatchEvent({ type: 'change' })
  assert.equal(liveClockFormat.disabled, true)

  playerEnabled.checked = false
  await playerEnabled.dispatchEvent({ type: 'change' })
  assert.equal(playerOptions.disabled, true)
  assert.equal(chrome.storage.sync._store.get('extConfig').playerEnabled, false)

  // Form submit prevents navigation
  let prevented = false
  await formEl.dispatchEvent({ type: 'submit', preventDefault: () => { prevented = true } })
  assert.equal(prevented, true)

  // Reset restores extConfig defaults while preserving chat lists and target profiles
  await resetBtn.dispatchEvent({ type: 'click' })
  await flushMicrotasks()
  assert.equal(chrome.storage.sync._store.get('extConfig').playerEnabled, true)
  assert.equal(chrome.storage.sync._store.get('extConfig').liveClockFormat, 1)
  assert.deepEqual(chrome.storage.sync._store.get('chatSettings').users, ['@alice', '@bob'])
  assert.ok(chrome.storage.local._store.get('targetProfiles')['@alice'])
})

// =========================================================================
// 9. Audit regression tests (v1.0.3)
// =========================================================================
test('v1.0.3 regression: bridge startup race, service-worker session lock, and player/music edge cases', async () => {
  // 9a. Bridge + main-runtime startup race: early MAIN save must not be overwritten by delayed stale sync.get
  const raceChrome = createChromeMock({
    syncInitial: {
      [configApi.STORAGE_KEYS.musicVolume]: { volume: 24, muted: false },
      [configApi.STORAGE_KEYS.chatSettings]: { ...configApi.DEFAULT_CHAT_SETTINGS, users: ['@stale'] },
    },
  })
  let releaseSyncGet
  const origSyncGet = raceChrome.storage.sync.get
  raceChrome.storage.sync.get = (keys) => new Promise((resolve) => {
    releaseSyncGet = () => resolve(origSyncGet(keys))
  })
  const raceHarness = createDualWorldHarness({
    chrome: raceChrome,
    url: 'https://music.youtube.com/watch?v=race1',
  })
  raceHarness.mainWin.__youtubeTweaksExt.saveMusicVolume({ volume: 40, muted: false })
  raceHarness.mainWin.__youtubeTweaksExt.saveMusicVolume({ volume: 45, muted: false })
  raceHarness.mainWin.__youtubeTweaksExt.saveChatSettings({ users: ['UCcccccccccccccccccccccc'] })
  await flushMicrotasks()
  releaseSyncGet()
  await flushMicrotasks()
  assert.deepEqual(plain(raceHarness.mainWin.__youtubeTweaksExt.getSyncedData().musicVolume), { volume: 45, muted: false })
  assert.deepEqual(plain(raceChrome.storage.sync._store.get(configApi.STORAGE_KEYS.musicVolume)), { volume: 45, muted: false })
  assert.deepEqual(plain(raceChrome.storage.sync._store.get(configApi.STORAGE_KEYS.chatSettings).users), ['UCcccccccccccccccccccccc'])

  // 9b. Service-worker concurrent PREPARE_SCREENSHOT_DOWNLOAD preserves both entries
  const swChrome = createChromeMock()
  const origSessionGet = swChrome.storage.session.get
  swChrome.storage.session.get = async (keys) => {
    await new Promise((r) => setImmediate(r))
    return origSessionGet(keys)
  }
  runScript('background/service-worker.js', {
    chrome: swChrome,
    console,
    Date,
    __YOUTUBE_TWEAKS_CONFIG__: configApi,
  })
  const [prepA, prepB] = await Promise.all([
    swChrome.runtime.sendMessage({ type: 'PREPARE_SCREENSHOT_DOWNLOAD', filename: 'a.png', subfolder: 'ScreenShot' }),
    swChrome.runtime.sendMessage({ type: 'PREPARE_SCREENSHOT_DOWNLOAD', filename: 'b.png', subfolder: 'ScreenShot' }),
  ])
  assert.equal(prepA.ok, true)
  assert.equal(prepB.ok, true)
  const [matchA, matchB] = await Promise.all([
    swChrome._emitDeterminingFilename({ url: 'blob:https://www.youtube.com/1', filename: 'a.png', mime: 'image/png' }),
    swChrome._emitDeterminingFilename({ url: 'blob:https://www.youtube.com/2', filename: 'b.png', mime: 'image/png' }),
  ])
  assert.equal(matchA.suggestion?.filename, 'ScreenShot/a.png')
  assert.equal(matchB.suggestion?.filename, 'ScreenShot/b.png')

  // 9c. Player-tweaks JSON.parse fast path, negative time clamping, and Music mute/0%/AudioContext/hover edge cases
  class El {
    constructor(tag = 'div') {
      this.tagName = tag
      this.nodeType = 1
      this.children = []
      this.attrs = new Map()
      this.dataset = {}
      this.style = { setProperty: () => {}, removeProperty: () => {} }
      this.listeners = new Map()
      this.textContent = ''
      this.value = ''
      this.muted = false
      this.volume = 0.5
    }
    get isConnected() { return Boolean(this._parent || this.tagName === 'html') }
    get parentElement() { return this._parent || null }
    set parentElement(p) { this._parent = p }
    appendChild(c) { c._parent = this; this.children.push(c); return c }
    append(...nodes) { for (const n of nodes) this.appendChild(n) }
    insertBefore(c, ref) {
      c._parent = this
      const i = ref ? this.children.indexOf(ref) : -1
      if (i === -1) this.children.push(c)
      else this.children.splice(i, 0, c)
      return c
    }
    remove() { if (this._parent) { this._parent.children = this._parent.children.filter((x) => x !== this); this._parent = null } }
    setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'class') this.className = String(v); if (k === 'id') this.id = String(v) }
    getAttribute(k) { return this.attrs.get(k) || null }
    removeAttribute(k) { this.attrs.delete(k) }
    click() {}
    addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn) }
    dispatchEvent(evt) { for (const fn of this.listeners.get(evt.type) || []) fn(evt) }
    closest(sel) { return this.matches(sel) ? this : (this._parent?.closest?.(sel) || null) }
    matches(sel) {
      const matchAtom = (el, p) => {
        if (!el || el.nodeType !== 1) return false
        if (!p || p === '*') return true
        const attrMatch = p.match(/^([a-z0-9-]+)?\[([a-z0-9-]+)="([^"]*)"\]$/i)
        if (attrMatch) {
          if (attrMatch[1] && attrMatch[1].toLowerCase() !== el.tagName.toLowerCase()) return false
          return el.getAttribute(attrMatch[2]) === attrMatch[3] || el[attrMatch[2]] === attrMatch[3]
        }
        if (p.startsWith('#')) return el.id === p.slice(1) || el.getAttribute('id') === p.slice(1)
        if (p.startsWith('button.')) return el.tagName === 'button' && (el.className || '').split(/\s+/).includes(p.slice(7))
        if (p.startsWith('a.')) return el.tagName === 'a' && (el.className || '').split(/\s+/).includes(p.slice(2))
        if (p.startsWith('.')) return (el.className || '').split(/\s+/).includes(p.slice(1))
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
    querySelectorAll(sel) {
      return this.children.filter((c) => c.nodeType === 1).flatMap((c) => [...(c.matches(sel) ? [c] : []), ...c.querySelectorAll(sel)])
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null }
  }

  // Watch host: plain JSON.parse avoids ext.getConfig, and negative aria-valuenow clamps to 00s
  let getConfigCalls = 0
  const watchPreps = []
  const wHtml = new El('html')
  const wHead = wHtml.appendChild(new El('head'))
  const wBody = wHtml.appendChild(new El('body'))
  const wPlayer = wBody.appendChild(new El('div'))
  wPlayer.id = 'movie_player'
  const wContainer = wPlayer.appendChild(new El('div'))
  wContainer.className = 'html5-video-container'
  const wVideo = wContainer.appendChild(new El('video'))
  wVideo.videoWidth = 1280
  wVideo.videoHeight = 720
  const wRight = wPlayer.appendChild(new El('div'))
  wRight.className = 'ytp-right-controls'
  wRight.appendChild(new El('button')).className = 'ytp-size-button'
  const wPb = wPlayer.appendChild(new El('div'))
  wPb.className = 'ytp-progress-bar'
  wPb.setAttribute('aria-valuenow', '-15')
  const wTimers = createFakeTimers()
  const wWin = {
    document: {
      readyState: 'complete',
      head: wHead,
      body: wBody,
      documentElement: wHtml,
      title: 'Neg - YouTube',
      createElement: (t) => {
        const e = new El(t)
        if (t === 'canvas') { e.getContext = () => ({ drawImage: () => {} }); e.toBlob = (cb) => cb(new Blob()) }
        return e
      },
      createElementNS: (_ns, t) => new El(t),
      querySelector: (s) => wHtml.querySelector(s),
      querySelectorAll: (s) => wHtml.querySelectorAll(s),
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    location: { href: 'https://www.youtube.com/watch?v=neg', hostname: 'www.youtube.com', origin: 'https://www.youtube.com', pathname: '/watch' },
    MutationObserver: class { observe() {} disconnect() {} },
    AbortController,
    Node: El,
    HTMLElement: El,
    URL: class extends URL { static createObjectURL() { return 'blob:https://www.youtube.com/s' } static revokeObjectURL() {} },
    JSON: { parse: JSON.parse },
    addEventListener: () => {},
    removeEventListener: () => {},
    __youtubeTweaksExt: {
      getConfig: () => { getConfigCalls++; return { ...configApi.DEFAULT_EXT_CONFIG } },
      onConfigChange: () => () => {},
      prepareScreenshotDownload: async (filename) => { watchPreps.push(filename); return { ok: true } },
    },
  }
  wWin.window = wWin
  wWin.globalThis = wWin
  runScript('content/player-tweaks.js', {
    ...wWin,
    Blob: class {},
    console,
    Date,
    requestAnimationFrame: (fn) => { fn(); return 1 },
    cancelAnimationFrame: () => {},
    setTimeout: wTimers.setTimeout,
    clearTimeout: wTimers.clearTimeout,
    setInterval: wTimers.setInterval,
    clearInterval: wTimers.clearInterval,
  })
  await flushMicrotasks()
  const baseCalls = getConfigCalls
  wWin.JSON.parse('{"unrelated":123}')
  assert.equal(getConfigCalls, baseCalls)
  wPlayer.querySelector('.ytp-photo-button').dispatchEvent({ type: 'click' })
  await flushMicrotasks()
  assert.ok(watchPreps[0].endsWith(' - 00s.png'))

  // YouTube Music: 0% & muted saved states never blip to 1 or unmute; AudioContext not created without <video>; hover keeps saved value
  const runMusicEdgeCase = (savedVolume) => {
    const html = new El('html')
    const head = html.appendChild(new El('head'))
    const body = html.appendChild(new El('body'))
    const volWrap = body.appendChild(new El('div'))
    volWrap.className = 'ytMusicMiniPlayerVolumeWrapper'
    const wizSlider = volWrap.appendChild(new El('input'))
    wizSlider.type = 'range'
    wizSlider.setAttribute('type', 'range')
    wizSlider.value = '50'
    const player = body.appendChild(new El('div'))
    player.id = 'movie_player'
    let playerVol = 50
    let playerMuted = false
    const callLog = []
    player.getVolume = () => playerVol
    player.setVolume = (v) => { callLog.push({ op: 'setVolume', v, mutedDuringCall: playerMuted }); playerVol = Number(v) }
    player.isMuted = () => playerMuted
    player.mute = () => { callLog.push({ op: 'mute' }); playerMuted = true }
    player.unMute = () => { callLog.push({ op: 'unMute' }); playerMuted = false }
    let ctxCreations = 0
    const docListeners = new Map()
    const fakeTimers = createFakeTimers()
    const win = {
      document: {
        readyState: 'complete',
        head,
        body,
        documentElement: html,
        createElement: (t) => new El(t),
        querySelector: (s) => html.querySelector(s),
        querySelectorAll: (s) => html.querySelectorAll(s),
        addEventListener: (t, fn) => {
          if (!docListeners.has(t)) docListeners.set(t, [])
          docListeners.get(t).push(fn)
        },
        removeEventListener: () => {},
      },
      location: { href: 'https://music.youtube.com/', hostname: 'music.youtube.com', origin: 'https://music.youtube.com', pathname: '/' },
      MutationObserver: class { observe() {} disconnect() {} },
      AbortController,
      Node: El,
      HTMLElement: El,
      AudioContext: function () {
        ctxCreations++
        return {
          state: 'running',
          destination: {},
          createGain: () => ({ gain: { value: 1 }, connect: () => {} }),
          createMediaElementSource: () => ({ connect: () => {}, disconnect: () => {} }),
        }
      },
      addEventListener: () => {},
      removeEventListener: () => {},
      __youtubeTweaksExt: {
        getConfig: () => ({ ...configApi.DEFAULT_EXT_CONFIG }),
        getSyncedData: () => ({ musicVolume: savedVolume, hydrated: true }),
        onConfigChange: () => () => {},
        onStorageSync: () => () => {},
      },
    }
    win.window = win
    win.globalThis = win
    runScript('content/player-tweaks.js', { ...win, console, Date, setTimeout: fakeTimers.setTimeout, clearTimeout: fakeTimers.clearTimeout, setInterval: fakeTimers.setInterval, clearInterval: fakeTimers.clearInterval })
    return { body, player, wizSlider, docListeners, callLog, getCtxCreations: () => ctxCreations, isMuted: () => playerMuted }
  }

  // Saved 0% unmuted never nudges to 1, and pointerdown without <video> creates 0 AudioContexts
  const zeroCase = runMusicEdgeCase({ volume: 0, muted: false })
  assert.equal(zeroCase.callLog.some((e) => e.op === 'setVolume' && e.v === 1), false)
  for (const fn of zeroCase.docListeners.get('pointerdown') || []) fn({ target: zeroCase.body })
  assert.equal(zeroCase.getCtxCreations(), 0)

  // Saved 24% muted calls mute() BEFORE setVolume(24), never nudges [23, 24], and hover keeps slider at 24 despite player=50
  const mutedCase = runMusicEdgeCase({ volume: 24, muted: true })
  const vid = mutedCase.player.appendChild(new El('video'))
  mutedCase.wizSlider.value = '50'
  for (const fn of mutedCase.docListeners.get('pointerover') || []) fn({ target: mutedCase.wizSlider })
  assert.equal(mutedCase.wizSlider.value, '24')
  mutedCase.callLog.length = 0
  for (const fn of mutedCase.docListeners.get('playing') || []) fn({ target: vid })
  assert.equal(mutedCase.callLog[0].op, 'mute')
  assert.equal(mutedCase.callLog.some((e) => e.op === 'setVolume' && e.v === 23), false)
  assert.equal(mutedCase.isMuted(), true)
})

test('v1.0.3 regression: chat-tweaks search switch, CSS chip var, reader position, mutual exclusion, SafeURL, and idle polling bounds', async () => {
  class El {
    constructor(tag = 'div') {
      this.tagName = tag
      this.nodeType = 1
      this.children = []
      this.attrs = new Map()
      this.dataset = {}
      this.style = { setProperty: () => {}, removeProperty: () => {} }
      this.listeners = new Map()
      this.hidden = false
      this.checked = false
      this.indeterminate = false
      this.value = ''
      this._textContent = ''
      this.className = ''
      this.scrollTop = 0
      this.scrollHeight = 400
      this.clientHeight = 100
      this.inert = false
    }
    get isConnected() {
      let cur = this
      while (cur) {
        if (cur === doc || cur === htmlEl) return true
        cur = cur.parentElement
      }
      return false
    }
    get textContent() { return (this._textContent || '') + this.children.map((c) => c.textContent).join('') }
    set textContent(v) { this._textContent = String(v); this.replaceChildren() }
    get firstChild() { return this.children[0] || null }
    get childNodes() { return [...(this._textContent ? [{ nodeType: 3, textContent: this._textContent }] : []), ...this.children] }
    get attributes() {
      const m = new Map(this.attrs)
      if (this.className) m.set('class', this.className)
      return [...m].map(([name, value]) => ({ name, value }))
    }
    get classList() {
      const self = this
      const set = () => new Set((self.className || '').split(/\s+/).filter(Boolean))
      const commit = (s) => { self.className = [...s].join(' ') }
      return {
        contains: (n) => set().has(n),
        add: (...names) => { const s = set(); for (const n of names) s.add(n); commit(s) },
        remove: (...names) => { const s = set(); for (const n of names) s.delete(n); commit(s) },
        toggle: (n, force) => { const s = set(); const next = force === undefined ? !s.has(n) : !!force; if (next) s.add(n); else s.delete(n); commit(s); return next },
      }
    }
    appendChild(c) { c.remove?.(); c.parentElement = this; this.children.push(c); return c }
    insertAdjacentElement(pos, el) {
      if (!this.parentElement) return el
      const sibs = this.parentElement.children
      const idx = sibs.indexOf(this)
      if (pos === 'afterend' && idx >= 0) { el.remove?.(); el.parentElement = this.parentElement; sibs.splice(idx + 1, 0, el) }
      else if (pos === 'beforebegin' && idx >= 0) { el.remove?.(); el.parentElement = this.parentElement; sibs.splice(idx, 0, el) }
      return el
    }
    remove() { if (this.parentElement) { this.parentElement.children = this.parentElement.children.filter((x) => x !== this); this.parentElement = null } }
    replaceChildren() { for (const c of [...this.children]) c.remove?.(); this.children.length = 0 }
    setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'class') this.className = String(v); if (k === 'id') this.id = String(v); if (k === 'hidden') this.hidden = true }
    getAttribute(k) { return this.attrs.get(k) || null }
    removeAttribute(k) { this.attrs.delete(k); if (k === 'hidden') this.hidden = false }
    hasAttribute(k) { return this.attrs.has(k) }
    addEventListener(t, fn) { if (!this.listeners.has(t)) this.listeners.set(t, []); this.listeners.get(t).push(fn) }
    dispatchEvent(e) { for (const fn of this.listeners.get(e.type) || []) fn(e) }
    cloneNode(deep = false) {
      const c = new El(this.tagName)
      for (const [k, v] of this.attrs) c.setAttribute(k, v)
      c._textContent = this._textContent
      if (deep) for (const ch of this.children) c.appendChild(ch.cloneNode(true))
      return c
    }
    contains(t) { return Boolean(t && (t === this || this.children.some((c) => c === t || c.contains?.(t)))) }
    getBoundingClientRect() {
      if (this.parentElement?.classList?.contains('ytcf-list')) {
        const idx = this.parentElement.children.indexOf(this)
        const top = idx * 50 - (Number(this.parentElement.scrollTop) || 0)
        return { left: 0, top, width: 340, height: 50, bottom: top + 50 }
      }
      return { left: 0, top: 0, width: 340, height: 100, bottom: 100 }
    }
    getClientRects() { return [this.getBoundingClientRect()] }
    matches(sel) {
      const matchAtom = (el, p) => {
        if (!el || el.nodeType !== 1) return false
        if (!p || p === '*') return true
        const attr = p.match(/^\[([^=\]^]+)(\^?)=(?:"([^"]*)")?\]$/)
        if (attr) return attr[3] === undefined ? el.attrs.has(attr[1]) : (attr[2] === '^' ? String(el.getAttribute(attr[1]) || '').startsWith(attr[3]) : el.getAttribute(attr[1]) === attr[3])
        const tagAttr = p.match(/^([a-z0-9-]+)\[([^=\]^]+)(\^?)=(?:"([^"]*)")?\]$/i)
        if (tagAttr) return el.tagName === tagAttr[1].toLowerCase() && (tagAttr[4] === undefined ? el.attrs.has(tagAttr[2]) : (tagAttr[3] === '^' ? String(el.getAttribute(tagAttr[2]) || '').startsWith(tagAttr[4]) : el.getAttribute(tagAttr[2]) === tagAttr[4]))
        if (p.startsWith('#')) return el.id === p.slice(1) || el.getAttribute('id') === p.slice(1)
        if (p.startsWith('button.')) return el.tagName === 'button' && (el.className || '').split(/\s+/).includes(p.slice(7))
        if (p.startsWith('a.')) return el.tagName === 'a' && (el.className || '').split(/\s+/).includes(p.slice(2))
        if (p.startsWith('.')) return (el.className || '').split(/\s+/).includes(p.slice(1))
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
  const app = body.appendChild(new El('yt-live-chat-app'))
  const renderer = app.appendChild(new El('yt-live-chat-renderer'))
  const header = renderer.appendChild(new El('yt-live-chat-header-renderer'))
  const headerActions = header.appendChild(new El('div'))
  headerActions.appendChild(new El('div')).id = 'live-chat-header-context-menu'
  headerActions.appendChild(new El('div')).id = 'close-button'
  const itemList = renderer.appendChild(new El('yt-live-chat-item-list-renderer'))
  const scroller = itemList.appendChild(new El('div'))
  scroller.id = 'item-scroller'
  const items = scroller.appendChild(new El('div'))
  items.id = 'items'
  itemList.appendChild(new El('div')).id = 'show-more'

  // Moderator SC message matching both Funnel and SC panels
  const scMsg = items.appendChild(new El('yt-live-chat-paid-message-renderer'))
  scMsg.id = 'sc-mod-1'
  scMsg.setAttribute('author-type', 'moderator')
  const scAuthor = scMsg.appendChild(new El('span'))
  scAuthor.id = 'author-name'
  scAuthor.textContent = '@modsc'
  const scAmt = scMsg.appendChild(new El('span'))
  scAmt.id = 'purchase-amount'
  scAmt.textContent = '$100'
  const scBody = scMsg.appendChild(new El('span'))
  scBody.id = 'message'
  scBody.textContent = 'sc mod msg'

  // Seed IndexedDB mock containing archived link with data:image href + img with data:image src
  const archivedRows = [
    {
      scope: 'video:abc',
      storageId: 'arch-1',
      id: 'arch-1',
      createdAt: Date.now() - 1000,
      expiresAt: Date.now() + 86400_000,
      order: 1,
      user: '@modsc',
      channelId: '',
      moderator: true,
      broadcaster: false,
      verified: false,
      superChat: false,
      supportEvent: '',
      tree: {
        tag: 'div',
        attributes: [['class', 'ytcf-message']],
        children: [
          { tag: 'time', attributes: [['class', 'ytcf-time']], children: [{ text: '10:00' }] },
          { tag: 'strong', attributes: [['class', 'ytcf-author']], children: [{ text: '@modsc' }] },
          {
            tag: 'span',
            attributes: [['class', 'ytcf-body']],
            children: [
              { tag: 'a', attributes: [['href', 'data:image/png;base64,AAAA']], children: [{ text: 'sc mod bad' }] },
              { tag: 'img', attributes: [['src', 'data:image/png;base64,BBBB'], ['alt', 'ok']], children: [] },
            ],
          },
        ],
      },
    },
  ]
  const makeRequest = (fn) => {
    const req = {}
    queueMicrotask(() => { fn(req) })
    return req
  }
  const indexedDBMock = {
    open: () => makeRequest((req) => {
      req.result = {
        transaction: () => {
          const tx = {
            objectStore: () => ({
              index: () => ({
                openCursor: () => makeRequest((cReq) => { cReq.result = null; cReq.onsuccess?.() }),
                getAll: () => makeRequest((gReq) => { gReq.result = archivedRows; gReq.onsuccess?.() }),
              }),
              get: () => makeRequest((gReq) => { gReq.result = null; gReq.onsuccess?.() }),
              put: () => {},
            }),
          }
          queueMicrotask(() => { tx.oncomplete?.() })
          return tx
        },
        close: () => {},
      }
      req.onsuccess?.()
    }),
  }

  const doc = {
    readyState: 'complete',
    hidden: false,
    head,
    body,
    documentElement: htmlEl,
    createElement: (t) => new El(t),
    createElementNS: (_ns, t) => new El(t),
    createTextNode: (t) => ({ nodeType: 3, textContent: t, remove: () => {} }),
    querySelector: (s) => htmlEl.querySelector(s),
    querySelectorAll: (s) => htmlEl.querySelectorAll(s),
    addEventListener: () => {},
  }
  const savedSettings = []
  const fakeTimers = createFakeTimers()
  const chatWin = {
    document: doc,
    location: { href: 'https://www.youtube.com/live_chat?v=abc', origin: 'https://www.youtube.com', pathname: '/live_chat', search: '?v=abc' },
    localStorage: { getItem: () => null, setItem: () => {} },
    indexedDB: indexedDBMock,
    MutationObserver: class { observe() {} disconnect() {} },
    AbortController,
    HTMLElement: El,
    Node: El,
    URL,
    getComputedStyle: () => ({ color: '#ffffff', display: 'none', visibility: 'hidden', backgroundColor: '' }),
    getSelection: () => null,
    addEventListener: () => {},
    performance: { now: () => 1000 },
    setTimeout: fakeTimers.setTimeout,
    clearTimeout: fakeTimers.clearTimeout,
    setInterval: fakeTimers.setInterval,
    clearInterval: fakeTimers.clearInterval,
    requestAnimationFrame: (fn) => { fn(); return 1 },
    cancelAnimationFrame: () => {},
    console,
    Date,
    __youtubeTweaksExt: {
      getConfig: () => ({ ...configApi.DEFAULT_EXT_CONFIG }),
      getSyncedData: () => ({
        chatSettings: { ...configApi.DEFAULT_CHAT_SETTINGS, excludedUsers: ['UCcccccccccccccccccccccc'] },
        supportFilter: { ...configApi.DEFAULT_SUPPORT_FILTER, colors: { ...configApi.DEFAULT_SUPPORT_FILTER.colors } },
        targetProfiles: {},
        hydrated: true,
      }),
      onConfigChange: () => () => {},
      onStorageSync: () => () => {},
      saveChatSettings: (v) => savedSettings.push(v),
      saveSupportFilter: () => {},
      saveTargetProfiles: () => {},
    },
  }
  chatWin.window = chatWin
  chatWin.globalThis = chatWin
  runScript('content/chat-tweaks.js', chatWin)
  await flushMicrotasks()

  // --ytcf-chip-dot sits on .ytcf-sc-option--type and partial state uses color-mix contrast
  const typeChip = doc.querySelector('.ytcf-sc-option--type')
  assert.match(typeChip.getAttribute('style') || '', /--ytcf-chip-dot:#2ba640/)
  const filterStyleCss = head.querySelector('#ytt-chat-filter-style').textContent
  assert.match(filterStyleCss, /\.ytcf-sc-option--master\[data-state="partial"\] label \{[^}]*color-mix\(in oklab, #eab308/)

  // Cross-panel search switch: SC search -> Funnel search drops .ytcf-locate from shared record
  doc.querySelector('#yt-chat-tweaks-sc-button').dispatchEvent({ type: 'click' })
  const supportSearch = doc.querySelector('[name="search-support"]')
  const filterSearch = doc.querySelector('[name="search-messages"]')
  supportSearch.value = 'sc mod'
  supportSearch.dispatchEvent({ type: 'input' })
  assert.ok(doc.querySelector('.ytcf-list .ytcf-locate'))
  filterSearch.value = 'sc mod'
  filterSearch.dispatchEvent({ type: 'input' })
  doc.querySelector('#yt-chat-tweaks-filter-button').dispatchEvent({ type: 'click' })
  assert.equal(doc.querySelector('.ytcf-list .ytcf-locate'), null)

  // Archived restoreTree strips data:image from a[href] while keeping img[src]
  const archivedLink = doc.querySelector('.ytcf-list a')
  const archivedImg = doc.querySelector('.ytcf-list img[alt="ok"]')
  assert.ok(archivedLink)
  assert.equal(archivedLink.getAttribute('href'), null)
  assert.equal(archivedImg.getAttribute('src'), 'data:image/png;base64,BBBB')

  // Clear filter search, scroll up to pause following, open 目標設定, add an excluded UCID to Include -> mutual exclusion & scrollTop preserved
  filterSearch.value = ''
  filterSearch.dispatchEvent({ type: 'input' })
  const listEl = doc.querySelector('.ytcf-list')
  listEl.scrollTop = 120
  listEl.dispatchEvent({ type: 'wheel' })
  listEl.dispatchEvent({ type: 'scroll' })
  assert.equal(doc.querySelector('.ytcf-latest').hidden, false)

  doc.querySelector('.ytcf-target-summary').dispatchEvent({ type: 'click' })
  const targetInput = doc.querySelector('[name="users"]')
  targetInput.value = 'UCcccccccccccccccccccccc'
  doc.querySelector('.ytcf-users').dispatchEvent({ type: 'submit', preventDefault: () => {} })
  assert.equal(savedSettings.length, 1)
  assert.equal(savedSettings[0].users.includes('UCcccccccccccccccccccccc'), true)
  assert.equal(savedSettings[0].excludedUsers.includes('UCcccccccccccccccccccccc'), false)

  doc.querySelector('.ytcf-view-messages').dispatchEvent({ type: 'click' })
  assert.equal(doc.querySelector('.ytcf-latest').hidden, false)
  assert.notEqual(listEl.scrollTop, 0)

  // channel-auto-pause ignores /@handle/videos and terminates fallback poll after 60 ticks
  const subpageTimers = createFakeTimers()
  const subHtml = new El('html')
  const subVideo = subHtml.appendChild(new El('ytd-browse')).appendChild(new El('video'))
  subVideo.paused = false
  runScript('content/channel-auto-pause.js', {
    window: {},
    document: { documentElement: subHtml, querySelector: (s) => subHtml.querySelector(s), addEventListener: () => {} },
    location: { pathname: '/@testchannel/videos' },
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout: subpageTimers.setTimeout,
    clearTimeout: subpageTimers.clearTimeout,
    setInterval: subpageTimers.setInterval,
    clearInterval: subpageTimers.clearInterval,
    __youtubeTweaksExt: { getConfig: () => ({ ...configApi.DEFAULT_EXT_CONFIG }), onConfigChange: () => () => {} },
  })
  await flushMicrotasks()
  assert.equal(subVideo.paused, false)
  assert.equal(subpageTimers.count(), 0)

  const emptyChTimers = createFakeTimers()
  const emptyChHtml = new El('html')
  runScript('content/channel-auto-pause.js', {
    window: {},
    document: { documentElement: emptyChHtml, querySelector: (s) => emptyChHtml.querySelector(s), addEventListener: () => {} },
    location: { pathname: '/@testchannel' },
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout: emptyChTimers.setTimeout,
    clearTimeout: emptyChTimers.clearTimeout,
    setInterval: emptyChTimers.setInterval,
    clearInterval: emptyChTimers.clearInterval,
    __youtubeTweaksExt: { getConfig: () => ({ ...configApi.DEFAULT_EXT_CONFIG }), onConfigChange: () => () => {} },
  })
  for (let i = 0; i < 65; i++) emptyChTimers.runAll()
  await flushMicrotasks()
  assert.equal(emptyChTimers.count(), 0)
})

// =========================================================================
// 10. Audit regression tests (v1.0.4)
// =========================================================================
test('v1.0.4 regression: serialized bridge saves, scroll reset restoration, watchdog panel guard, 500-user cap feedback, and popup hide flush', async () => {
  // 10a. Bridge serialized writes prevent stale onChanged echoes and out-of-order storage overwrites
  const syncChrome = createChromeMock({
    syncInitial: { [configApi.STORAGE_KEYS.musicVolume]: { volume: 24, muted: false } },
  })
  const origSyncSet = syncChrome.storage.sync.set
  let releaseFirstSet
  let setCalls = 0
  syncChrome.storage.sync.set = async (obj) => {
    setCalls++
    if (setCalls === 1) {
      await new Promise((resolve) => { releaseFirstSet = resolve })
    }
    return origSyncSet(obj)
  }
  const bridgeHarness = createDualWorldHarness({
    chrome: syncChrome,
    url: 'https://music.youtube.com/watch?v=seq1',
  })
  await flushMicrotasks()

  bridgeHarness.mainWin.__youtubeTweaksExt.saveMusicVolume({ volume: 40, muted: false })
  bridgeHarness.mainWin.__youtubeTweaksExt.saveMusicVolume({ volume: 45, muted: false })
  await flushMicrotasks()
  assert.equal(setCalls, 1) // First save superseded before running; only 45 reached sync.set
  if (releaseFirstSet) releaseFirstSet()
  await flushMicrotasks()

  // Simulate post-hydration rapid consecutive saves where first write enters sync.set before second arrives
  setCalls = 0
  let releaseWriteA
  syncChrome.storage.sync.set = async (obj) => {
    setCalls++
    const currentCall = setCalls
    if (currentCall === 1) {
      await new Promise((resolve) => { releaseWriteA = resolve })
    }
    return origSyncSet(obj)
  }
  bridgeHarness.mainWin.__youtubeTweaksExt.saveMusicVolume({ volume: 40, muted: false })
  await flushMicrotasks()
  assert.equal(setCalls, 1)
  bridgeHarness.mainWin.__youtubeTweaksExt.saveMusicVolume({ volume: 45, muted: false })
  await flushMicrotasks()
  assert.equal(setCalls, 1) // Second write waits in queue while writeA is in-flight!
  releaseWriteA()
  await flushMicrotasks()
  assert.equal(setCalls, 2)
  assert.deepEqual(plain(bridgeHarness.mainWin.__youtubeTweaksExt.getSyncedData().musicVolume), { volume: 45, muted: false })
  assert.deepEqual(plain(syncChrome.storage.sync._store.get(configApi.STORAGE_KEYS.musicVolume)), { volume: 45, muted: false })
  assert.deepEqual(JSON.parse(bridgeHarness.localMap.get(configApi.LOCAL_STORAGE_KEYS.musicVolume)), { volume: 45, muted: false })

  // External cross-tab change after inFlightSaves settles still syncs cleanly
  await origSyncSet({ [configApi.STORAGE_KEYS.musicVolume]: { volume: 60, muted: false } })
  await flushMicrotasks()
  assert.deepEqual(plain(bridgeHarness.mainWin.__youtubeTweaksExt.getSyncedData().musicVolume), { volume: 60, muted: false })

  // 10b. Chat-tweaks: scroll reset recovery from display:none, watchdog not blocked when panel is hidden, and 500-user cap UI message
  class El {
    constructor(tag = 'div') {
      this.tagName = tag
      this.nodeType = 1
      this.children = []
      this.attrs = new Map()
      this.dataset = {}
      this.style = { setProperty: () => {}, removeProperty: () => {} }
      this.listeners = new Map()
      this.hidden = false
      this.checked = false
      this.indeterminate = false
      this.value = ''
      this._textContent = ''
      this.className = ''
      this.scrollTop = 0
      this.scrollHeight = 400
      this.clientHeight = 100
      this.inert = false
    }
    get isConnected() {
      let cur = this
      while (cur) {
        if (cur === doc || cur === htmlEl) return true
        cur = cur.parentElement
      }
      return false
    }
    get textContent() { return (this._textContent || '') + this.children.map((c) => c.textContent).join('') }
    set textContent(v) { this._textContent = String(v); this.replaceChildren() }
    get firstChild() { return this.children[0] || null }
    get childNodes() { return [...(this._textContent ? [{ nodeType: 3, textContent: this._textContent }] : []), ...this.children] }
    get attributes() {
      const m = new Map(this.attrs)
      if (this.className) m.set('class', this.className)
      return [...m].map(([name, value]) => ({ name, value }))
    }
    get classList() {
      const self = this
      const set = () => new Set((self.className || '').split(/\s+/).filter(Boolean))
      const commit = (s) => { self.className = [...s].join(' ') }
      return {
        contains: (n) => set().has(n),
        add: (...names) => { const s = set(); for (const n of names) s.add(n); commit(s) },
        remove: (...names) => { const s = set(); for (const n of names) s.delete(n); commit(s) },
        toggle: (n, force) => { const s = set(); const next = force === undefined ? !s.has(n) : !!force; if (next) s.add(n); else s.delete(n); commit(s); return next },
      }
    }
    appendChild(c) { c.remove?.(); c.parentElement = this; this.children.push(c); return c }
    insertAdjacentElement(pos, el) {
      if (!this.parentElement) return el
      const sibs = this.parentElement.children
      const idx = sibs.indexOf(this)
      if (pos === 'afterend' && idx >= 0) { el.remove?.(); el.parentElement = this.parentElement; sibs.splice(idx + 1, 0, el) }
      else if (pos === 'beforebegin' && idx >= 0) { el.remove?.(); el.parentElement = this.parentElement; sibs.splice(idx, 0, el) }
      return el
    }
    remove() { if (this.parentElement) { this.parentElement.children = this.parentElement.children.filter((x) => x !== this); this.parentElement = null } }
    replaceChildren() { for (const c of [...this.children]) c.remove?.(); this.children.length = 0 }
    setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'class') this.className = String(v); if (k === 'id') this.id = String(v); if (k === 'hidden') this.hidden = true }
    getAttribute(k) { return this.attrs.get(k) || null }
    removeAttribute(k) { this.attrs.delete(k); if (k === 'hidden') this.hidden = false }
    hasAttribute(k) { return this.attrs.has(k) }
    addEventListener(t, fn) { if (!this.listeners.has(t)) this.listeners.set(t, []); this.listeners.get(t).push(fn) }
    removeEventListener() {}
    dispatchEvent(e) { for (const fn of this.listeners.get(e.type) || []) fn(e) }
    cloneNode(deep = false) {
      const c = new El(this.tagName)
      for (const [k, v] of this.attrs) c.setAttribute(k, v)
      c._textContent = this._textContent
      if (deep) for (const ch of this.children) c.appendChild(ch.cloneNode(true))
      return c
    }
    contains(t) { return Boolean(t && (t === this || this.children.some((c) => c === t || c.contains?.(t)))) }
    getBoundingClientRect() {
      if (this.parentElement?.classList?.contains('ytcf-list')) {
        const idx = this.parentElement.children.indexOf(this)
        const top = idx * 50 - (Number(this.parentElement.scrollTop) || 0)
        return { left: 0, top, width: 340, height: 50, bottom: top + 50 }
      }
      return { left: 0, top: 0, width: 340, height: 100, bottom: 100 }
    }
    getClientRects() { return [this.getBoundingClientRect()] }
    matches(sel) {
      const matchAtom = (el, p) => {
        if (!el || el.nodeType !== 1) return false
        if (!p || p === '*') return true
        const attr = p.match(/^\[([^=\]^]+)(\^?)=(?:"([^"]*)")?\]$/)
        if (attr) return attr[3] === undefined ? el.attrs.has(attr[1]) : (attr[2] === '^' ? String(el.getAttribute(attr[1]) || '').startsWith(attr[3]) : el.getAttribute(attr[1]) === attr[3])
        const tagAttr = p.match(/^([a-z0-9-]+)\[([^=\]^]+)(\^?)=(?:"([^"]*)")?\]$/i)
        if (tagAttr) return el.tagName === tagAttr[1].toLowerCase() && (tagAttr[4] === undefined ? el.attrs.has(tagAttr[2]) : (tagAttr[3] === '^' ? String(el.getAttribute(tagAttr[2]) || '').startsWith(tagAttr[4]) : el.getAttribute(tagAttr[2]) === tagAttr[4]))
        if (p.startsWith('#')) return el.id === p.slice(1) || el.getAttribute('id') === p.slice(1)
        if (p.startsWith('.')) return (el.className || '').split(/\s+/).includes(p.slice(1))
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
  const app = body.appendChild(new El('yt-live-chat-app'))
  const renderer = app.appendChild(new El('yt-live-chat-renderer'))
  renderer.data = { continuations: [{ timedContinuationData: { timeoutMs: 5000 } }] }
  const header = renderer.appendChild(new El('yt-live-chat-header-renderer'))
  const headerActions = header.appendChild(new El('div'))
  headerActions.appendChild(new El('div')).id = 'live-chat-header-context-menu'
  headerActions.appendChild(new El('div')).id = 'close-button'
  const itemList = renderer.appendChild(new El('yt-live-chat-item-list-renderer'))
  const scroller = itemList.appendChild(new El('div'))
  scroller.id = 'item-scroller'
  const items = scroller.appendChild(new El('div'))
  items.id = 'items'
  itemList.appendChild(new El('div')).id = 'show-more'
  for (let i = 0; i < 10; i++) {
    const msg = items.appendChild(new El('yt-live-chat-text-message-renderer'))
    msg.id = `mod-msg-${i}`
    msg.setAttribute('author-type', 'moderator')
    const aEl = msg.appendChild(new El('span'))
    aEl.id = 'author-name'
    aEl.textContent = `@mod${i}`
    const bEl = msg.appendChild(new El('span'))
    bEl.id = 'message'
    bEl.textContent = `hello ${i}`
  }

  const doc = {
    readyState: 'complete',
    hidden: false,
    head,
    body,
    documentElement: htmlEl,
    createElement: (t) => new El(t),
    createElementNS: (_ns, t) => new El(t),
    createTextNode: (t) => ({ nodeType: 3, textContent: t, remove: () => {} }),
    querySelector: (s) => htmlEl.querySelector(s),
    querySelectorAll: (s) => htmlEl.querySelectorAll(s),
    addEventListener: () => {},
  }
  const initialUsers = Array.from({ length: 500 }, (_, i) => `UC${String(i).padStart(22, '0')}`)
  const initialProfiles = Object.fromEntries(
    initialUsers.map((id, i) => [id, { channelId: id, handle: `@User${i}`, name: `User ${i}` }])
  )
  const savedSettings = []
  const fakeTimers = createFakeTimers()
  let nowTime = 1_000_000
  let reloadCalls = 0
  const MockDate = class extends Date { static now() { return nowTime } }
  const ssMap = new Map()
  const chatWin = {
    document: doc,
    location: { href: 'https://www.youtube.com/live_chat?v=v1', origin: 'https://www.youtube.com', pathname: '/live_chat', search: '?v=v1', reload: () => { reloadCalls++ } },
    localStorage: { getItem: () => null, setItem: () => {} },
    sessionStorage: { getItem: (k) => (ssMap.has(k) ? ssMap.get(k) : null), setItem: (k, v) => ssMap.set(k, String(v)), removeItem: (k) => ssMap.delete(k) },
    MutationObserver: class { observe() {} disconnect() {} },
    AbortController,
    HTMLElement: El,
    Node: El,
    URL,
    getComputedStyle: () => ({ color: '#ffffff', display: 'none', visibility: 'hidden', backgroundColor: '' }),
    getSelection: () => null,
    addEventListener: () => {},
    performance: { now: () => 1000 },
    setTimeout: fakeTimers.setTimeout,
    clearTimeout: fakeTimers.clearTimeout,
    setInterval: fakeTimers.setInterval,
    clearInterval: fakeTimers.clearInterval,
    requestAnimationFrame: (fn) => { fn(); return 1 },
    cancelAnimationFrame: () => {},
    console,
    Date: MockDate,
    __youtubeTweaksExt: {
      getConfig: () => ({ ...configApi.DEFAULT_EXT_CONFIG }),
      getSyncedData: () => ({
        chatSettings: { ...configApi.DEFAULT_CHAT_SETTINGS, users: initialUsers },
        supportFilter: { ...configApi.DEFAULT_SUPPORT_FILTER, colors: { ...configApi.DEFAULT_SUPPORT_FILTER.colors } },
        targetProfiles: initialProfiles,
        hydrated: true,
      }),
      onConfigChange: () => () => {},
      onStorageSync: () => () => {},
      saveChatSettings: (v) => savedSettings.push(v),
      saveSupportFilter: () => {},
      saveTargetProfiles: () => {},
    },
  }
  chatWin.window = chatWin
  chatWin.globalThis = chatWin
  runScript('content/chat-tweaks.js', chatWin)
  await flushMicrotasks()

  // Open funnel, scroll up, open 目標設定, simulate Chromium resetting scrollTop=0 under display:none
  doc.querySelector('#yt-chat-tweaks-filter-button').dispatchEvent({ type: 'click' })
  const listEl = doc.querySelector('.ytcf-list')
  listEl.scrollTop = 120
  listEl.dispatchEvent({ type: 'wheel' })
  listEl.dispatchEvent({ type: 'scroll' })

  doc.querySelector('.ytcf-target-summary').dispatchEvent({ type: 'click' })
  listEl.scrollTop = 0 // Simulate display:none scrollTop reset

  // 501st UCID shows explicit limit message without saving
  doc.querySelector('[name="users"]').value = 'UCzzzzzzzzzzzzzzzzzzzzzz'
  doc.querySelector('.ytcf-users').dispatchEvent({ type: 'submit', preventDefault: () => {} })
  assert.equal(savedSettings.length, 0)
  assert.match(doc.querySelector('.ytcf-target-status').textContent, /上限（500 位）/)

  // Close funnel while staying on 目標設定 -> watchdog Stage 3 reload must NOT be blocked
  doc.querySelector('#yt-chat-tweaks-filter-button').dispatchEvent({ type: 'click' })
  assert.equal(doc.querySelector('.ytcf-panel').hidden, true)
  assert.equal(doc.querySelector('.ytcf-targets').hidden, false)
  renderer.dispatchEvent({ type: 'yt-live-chat-continuation-behavior-incremental-failure' })
  nowTime += 4000
  fakeTimers.runAll() // Stage 1
  nowTime += 13000
  fakeTimers.runAll() // Stage 2
  nowTime += 16000
  fakeTimers.runAll() // Stage 3
  assert.equal(reloadCalls, 1)

  // Reopen funnel & switch back to 篩選訊息 -> scrollTop (120) is restored instead of remaining 0
  doc.querySelector('#yt-chat-tweaks-filter-button').dispatchEvent({ type: 'click' })
  doc.querySelector('.ytcf-view-messages').dispatchEvent({ type: 'click' })
  assert.equal(listEl.scrollTop, 120)

  // 10c. YouTube Music unlockMusicAudioContext skips getSyncedData once userAdjustedMusicVolume is true
  const mHtml = new El('html')
  const mHead = mHtml.appendChild(new El('head'))
  const mBody = mHtml.appendChild(new El('body'))
  const mWrap = mBody.appendChild(new El('div'))
  mWrap.className = 'ytMusicMiniPlayerVolumeWrapper'
  const mSlider = mWrap.appendChild(new El('input'))
  mSlider.setAttribute('type', 'range')
  mSlider.value = '50'
  const mPlayer = mBody.appendChild(new El('div'))
  mPlayer.id = 'movie_player'
  mPlayer.getVolume = () => 50
  mPlayer.setVolume = () => {}
  mPlayer.appendChild(new El('video'))
  let musicSyncReads = 0
  const mDocListeners = new Map()
  const mTimers = createFakeTimers()
  const mWin = {
    document: {
      readyState: 'complete',
      head: mHead,
      body: mBody,
      documentElement: mHtml,
      createElement: (t) => new El(t),
      querySelector: (s) => mHtml.querySelector(s),
      querySelectorAll: (s) => mHtml.querySelectorAll(s),
      addEventListener: (t, fn) => {
        if (!mDocListeners.has(t)) mDocListeners.set(t, [])
        mDocListeners.get(t).push(fn)
      },
      removeEventListener: () => {},
    },
    location: { href: 'https://music.youtube.com/', hostname: 'music.youtube.com', origin: 'https://music.youtube.com', pathname: '/' },
    MutationObserver: class { observe() {} disconnect() {} },
    AbortController,
    Node: El,
    HTMLElement: El,
    addEventListener: () => {},
    removeEventListener: () => {},
    __youtubeTweaksExt: {
      getConfig: () => ({ ...configApi.DEFAULT_EXT_CONFIG }),
      getSyncedData: () => { musicSyncReads++; return { musicVolume: { volume: 30, muted: false }, hydrated: true } },
      saveMusicVolume: () => {},
      onConfigChange: () => () => {},
      onStorageSync: () => () => {},
    },
  }
  mWin.window = mWin
  mWin.globalThis = mWin
  runScript('content/player-tweaks.js', { ...mWin, console, Date, setTimeout: mTimers.setTimeout, clearTimeout: mTimers.clearTimeout, setInterval: mTimers.setInterval, clearInterval: mTimers.clearInterval })
  // Trusted slider change marks userAdjustedMusicVolume = true
  mSlider.value = '42'
  for (const fn of mDocListeners.get('change') || []) fn({ type: 'change', isTrusted: true, target: mSlider })
  const readsBeforeKey = musicSyncReads
  for (const fn of mDocListeners.get('keydown') || []) fn({ key: 'a', ctrlKey: false, altKey: false, metaKey: false, target: mBody })
  for (const fn of mDocListeners.get('pointerdown') || []) fn({ target: mBody })
  assert.equal(musicSyncReads, readsBeforeKey)

  // 10d. Popup flushes debounced settings save immediately on visibilitychange=hidden
  const pChrome = createChromeMock()
  const pEls = new Map()
  const pDocListeners = new Map()
  const pMake = (tag, id, extra = {}) => {
    const l = new Map()
    const el = {
      tagName: tag,
      id,
      checked: false,
      disabled: false,
      hidden: false,
      value: '',
      textContent: '',
      options: [],
      addEventListener: (t, fn) => { if (!l.has(t)) l.set(t, []); l.get(t).push(fn) },
      dispatchEvent: async (evt) => { for (const fn of l.get(evt.type) || []) await fn(evt) },
      ...extra,
    }
    pEls.set(id, el)
    return el
  }
  pMake('form', 'settings-form')
  const subfolderInput = pMake('input', 'screenshot-subfolder', { value: 'ScreenShot' })
  const pTimers = createFakeTimers()
  const pDoc = {
    readyState: 'loading',
    visibilityState: 'visible',
    activeElement: subfolderInput,
    addEventListener: (t, fn) => { if (!pDocListeners.has(t)) pDocListeners.set(t, []); pDocListeners.get(t).push(fn) },
    getElementById: (id) => pEls.get(id) || null,
  }
  const pCtx = runScript('popup/popup.js', {
    chrome: pChrome,
    document: pDoc,
    __YOUTUBE_TWEAKS_CONFIG__: configApi,
    setTimeout: pTimers.setTimeout,
    clearTimeout: pTimers.clearTimeout,
    module: { exports: {} },
  })
  await pCtx.module.exports.initPopup(pDoc)
  subfolderInput.value = 'MyClips'
  await subfolderInput.dispatchEvent({ type: 'input' })
  assert.equal(pChrome.storage.sync._store.get('extConfig'), undefined)
  pDoc.visibilityState = 'hidden'
  for (const fn of pDocListeners.get('visibilitychange') || []) fn()
  await flushMicrotasks()
  assert.equal(pChrome.storage.sync._store.get('extConfig')?.screenshotSubfolder, 'MyClips')
})

// =========================================================================
// 11. Performance regression tests (v1.0.5)
// =========================================================================
test('v1.0.5 performance regression: host-scoped hydration, cached Music volume, bounded target queue, zero-reflow scroll, layout sleep, and lazy worker', async () => {
  // 11a. bridge.js on music.youtube.com skips chat storage keys; player-tweaks uses getMusicVolume & caches across timeupdate
  const requestedSyncKeys = []
  const requestedLocalKeys = []
  const scopedChrome = createChromeMock({
    syncInitial: {
      [configApi.STORAGE_KEYS.musicVolume]: { volume: 35, muted: false },
      [configApi.STORAGE_KEYS.chatSettings]: { ...configApi.DEFAULT_CHAT_SETTINGS, users: ['@should_not_load'] },
    },
  })
  const origSyncGet = scopedChrome.storage.sync.get
  const origLocalGet = scopedChrome.storage.local.get
  scopedChrome.storage.sync.get = (keys) => {
    requestedSyncKeys.push(keys)
    return origSyncGet(keys)
  }
  scopedChrome.storage.local.get = (keys) => {
    requestedLocalKeys.push(keys)
    return origLocalGet(keys)
  }
  const musicBridgeHarness = createDualWorldHarness({
    chrome: scopedChrome,
    url: 'https://music.youtube.com/watch?v=perf1',
  })
  await flushMicrotasks()
  assert.equal(requestedSyncKeys.flat().includes(configApi.STORAGE_KEYS.chatSettings), false)
  assert.equal(requestedLocalKeys.flat().includes(configApi.STORAGE_KEYS.targetProfiles), false)
  assert.deepEqual(plain(musicBridgeHarness.mainWin.__youtubeTweaksExt.getMusicVolume()), { volume: 35, muted: false })

  class El {
    constructor(tag = 'div') {
      this.tagName = tag
      this.nodeType = 1
      this.children = []
      this.attrs = new Map()
      this.dataset = {}
      this.style = { setProperty: () => {}, removeProperty: () => {} }
      this.listeners = new Map()
      this.hidden = false
      this.checked = false
      this.indeterminate = false
      this.value = ''
      this._textContent = ''
      this.className = ''
      this.scrollTop = 0
      this.scrollHeight = 200
      this.clientHeight = 100
      this.paused = false
      this.volume = 0.5
    }
    get isConnected() {
      let cur = this
      while (cur) {
        if (cur === docRef || cur === curHtml) return true
        cur = cur.parentElement
      }
      return false
    }
    get textContent() { return (this._textContent || '') + this.children.map((c) => c.textContent).join('') }
    set textContent(v) { this._textContent = String(v); this.replaceChildren() }
    get firstChild() { return this.children[0] || null }
    get childNodes() { return [...(this._textContent ? [{ nodeType: 3, textContent: this._textContent }] : []), ...this.children] }
    get attributes() {
      const m = new Map(this.attrs)
      if (this.className) m.set('class', this.className)
      return [...m].map(([name, value]) => ({ name, value }))
    }
    get classList() {
      const self = this
      const set = () => new Set((self.className || '').split(/\s+/).filter(Boolean))
      const commit = (s) => { self.className = [...s].join(' ') }
      return {
        contains: (n) => set().has(n),
        add: (...names) => { const s = set(); for (const n of names) s.add(n); commit(s) },
        remove: (...names) => { const s = set(); for (const n of names) s.delete(n); commit(s) },
        toggle: (n, force) => { const s = set(); const next = force === undefined ? !s.has(n) : !!force; if (next) s.add(n); else s.delete(n); commit(s); return next },
      }
    }
    appendChild(c) { c.remove?.(); c.parentElement = this; this.children.push(c); return c }
    append(...nodes) { for (const n of nodes) this.appendChild(n) }
    insertBefore(c, ref) {
      c._parent = this
      c.parentElement = this
      const i = ref ? this.children.indexOf(ref) : -1
      if (i === -1) this.children.push(c)
      else this.children.splice(i, 0, c)
      return c
    }
    insertAdjacentElement(pos, el) {
      if (!this.parentElement) return el
      const sibs = this.parentElement.children
      const idx = sibs.indexOf(this)
      if (pos === 'afterend' && idx >= 0) { el.remove?.(); el.parentElement = this.parentElement; sibs.splice(idx + 1, 0, el) }
      else if (pos === 'beforebegin' && idx >= 0) { el.remove?.(); el.parentElement = this.parentElement; sibs.splice(idx, 0, el) }
      return el
    }
    remove() { if (this.parentElement) { this.parentElement.children = this.parentElement.children.filter((x) => x !== this); this.parentElement = null } }
    replaceChildren() { for (const c of [...this.children]) c.remove?.(); this.children.length = 0 }
    setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'class') this.className = String(v); if (k === 'id') this.id = String(v); if (k === 'hidden') this.hidden = true }
    getAttribute(k) { return this.attrs.get(k) || null }
    removeAttribute(k) { this.attrs.delete(k); if (k === 'hidden') this.hidden = false }
    hasAttribute(k) { return this.attrs.has(k) }
    addEventListener(t, fn) { if (!this.listeners.has(t)) this.listeners.set(t, []); this.listeners.get(t).push(fn) }
    removeEventListener(t, fn) { if (this.listeners.has(t)) this.listeners.set(t, this.listeners.get(t).filter((f) => f !== fn)) }
    dispatchEvent(e) { for (const fn of this.listeners.get(e.type) || []) fn(e) }
    cloneNode(deep = false) {
      const c = new El(this.tagName)
      for (const [k, v] of this.attrs) c.setAttribute(k, v)
      c._textContent = this._textContent
      if (deep) for (const ch of this.children) c.appendChild(ch.cloneNode(true))
      return c
    }
    contains(t) { return Boolean(t && (t === this || this.children.some((c) => c === t || c.contains?.(t)))) }
    click() {}
    getBoundingClientRect() { return { left: 0, top: 0, width: 340, height: 40, bottom: 40 } }
    getClientRects() { return [this.getBoundingClientRect()] }
    matches(sel) {
      const matchAtom = (el, p) => {
        if (!el || el.nodeType !== 1) return false
        if (!p || p === '*') return true
        const attr = p.match(/^\[([^=\]^]+)(\^?)=(?:"([^"]*)")?\]$/)
        if (attr) return attr[3] === undefined ? el.attrs.has(attr[1]) : (attr[2] === '^' ? String(el.getAttribute(attr[1]) || '').startsWith(attr[3]) : el.getAttribute(attr[1]) === attr[3])
        const tagAttr = p.match(/^([a-z0-9-]+)\[([^=\]^]+)(\^?)=(?:"([^"]*)")?\]$/i)
        if (tagAttr) return el.tagName === tagAttr[1].toLowerCase() && (tagAttr[4] === undefined ? el.attrs.has(tagAttr[2]) : (tagAttr[3] === '^' ? String(el.getAttribute(tagAttr[2]) || '').startsWith(tagAttr[4]) : el.getAttribute(tagAttr[2]) === tagAttr[4]))
        if (p.startsWith('#')) return el.id === p.slice(1) || el.getAttribute('id') === p.slice(1)
        if (p.startsWith('button.')) return el.tagName === 'button' && (el.className || '').split(/\s+/).includes(p.slice(7))
        if (p.startsWith('.')) return (el.className || '').split(/\s+/).includes(p.slice(1))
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

  let docRef = null
  let curHtml = new El('html')
  const mHead = curHtml.appendChild(new El('head'))
  const mBody = curHtml.appendChild(new El('body'))
  const mPlayer = mBody.appendChild(new El('div'))
  mPlayer.id = 'movie_player'
  let mVol = 50
  mPlayer.getVolume = () => mVol
  mPlayer.setVolume = (v) => { mVol = Number(v); mVid.volume = Number(v) / 100 }
  const mVid = mPlayer.appendChild(new El('video'))
  let getMusicVolumeCalls = 0
  let getSyncedDataCalls = 0
  const mDocListeners = new Map()
  const mTimers = createFakeTimers()
  const mWin = {
    document: {
      readyState: 'complete',
      head: mHead,
      body: mBody,
      documentElement: curHtml,
      createElement: (t) => new El(t),
      querySelector: (s) => curHtml.querySelector(s),
      querySelectorAll: (s) => curHtml.querySelectorAll(s),
      addEventListener: (t, fn) => { if (!mDocListeners.has(t)) mDocListeners.set(t, []); mDocListeners.get(t).push(fn) },
      removeEventListener: () => {},
    },
    location: { href: 'https://music.youtube.com/', hostname: 'music.youtube.com', origin: 'https://music.youtube.com', pathname: '/' },
    MutationObserver: class { observe() {} disconnect() {} },
    AbortController,
    Node: El,
    HTMLElement: El,
    addEventListener: () => {},
    removeEventListener: () => {},
    __youtubeTweaksExt: {
      getConfig: () => ({ ...configApi.DEFAULT_EXT_CONFIG }),
      getMusicVolume: () => { getMusicVolumeCalls++; return { volume: 35, muted: false } },
      getSyncedData: () => { getSyncedDataCalls++; return { musicVolume: { volume: 35, muted: false }, hydrated: true } },
      onConfigChange: () => () => {},
      onStorageSync: () => () => {},
    },
  }
  docRef = mWin.document
  mWin.window = mWin
  mWin.globalThis = mWin
  runScript('content/player-tweaks.js', { ...mWin, console, Date, setTimeout: mTimers.setTimeout, clearTimeout: mTimers.clearTimeout, setInterval: mTimers.setInterval, clearInterval: mTimers.clearInterval })
  const initialReads = getMusicVolumeCalls
  for (let i = 0; i < 10; i++) {
    for (const fn of mDocListeners.get('timeupdate') || []) fn({ target: mVid })
  }
  assert.equal(getSyncedDataCalls, 0)
  assert.equal(getMusicVolumeCalls, initialReads)

  // 11b. chat-tweaks: bounded target resolve queue (max 4), zero-reflow scroll filter, and skipped getChannel on message batches
  curHtml = new El('html')
  const cHead = curHtml.appendChild(new El('head'))
  const cBody = curHtml.appendChild(new El('body'))
  const app = cBody.appendChild(new El('yt-live-chat-app'))
  const renderer = app.appendChild(new El('yt-live-chat-renderer'))
  let rendererRectCalls = 0
  renderer.getBoundingClientRect = () => { rendererRectCalls++; return { left: 0, top: 0, width: 340, height: 500, bottom: 500 } }
  const header = renderer.appendChild(new El('yt-live-chat-header-renderer'))
  const headerActions = header.appendChild(new El('div'))
  headerActions.appendChild(new El('div')).id = 'live-chat-header-context-menu'
  headerActions.appendChild(new El('div')).id = 'close-button'
  const itemList = renderer.appendChild(new El('yt-live-chat-item-list-renderer'))
  const scroller = itemList.appendChild(new El('div'))
  scroller.id = 'item-scroller'
  const items = scroller.appendChild(new El('div'))
  items.id = 'items'
  const ownerMsg = items.appendChild(new El('yt-live-chat-text-message-renderer'))
  ownerMsg.setAttribute('author-type', 'owner')
  const ownerName = ownerMsg.appendChild(new El('span'))
  ownerName.id = 'author-name'
  ownerName.textContent = '@chanowner'
  const ownerBody = ownerMsg.appendChild(new El('span'))
  ownerBody.id = 'message'
  ownerBody.textContent = 'hi'
  itemList.appendChild(new El('div')).id = 'show-more'

  const lsReads = new Map()
  let activeFetches = 0
  let maxConcurrentFetches = 0
  const pendingFetchResolvers = []
  const winListeners = new Map()
  let itemsObserverCb = null
  const cTimers = createFakeTimers()
  const cWin = {
    document: {
      readyState: 'complete',
      hidden: false,
      head: cHead,
      body: cBody,
      documentElement: curHtml,
      createElement: (t) => new El(t),
      createElementNS: (_ns, t) => new El(t),
      createTextNode: (t) => ({ nodeType: 3, textContent: t, remove: () => {} }),
      querySelector: (s) => curHtml.querySelector(s),
      querySelectorAll: (s) => curHtml.querySelectorAll(s),
      addEventListener: () => {},
    },
    location: { href: 'https://www.youtube.com/live_chat?v=perf2', origin: 'https://www.youtube.com', pathname: '/live_chat', search: '?v=perf2' },
    localStorage: {
      getItem: (k) => { lsReads.set(k, (lsReads.get(k) || 0) + 1); return null },
      setItem: () => {},
    },
    fetch: () => {
      activeFetches++
      maxConcurrentFetches = Math.max(maxConcurrentFetches, activeFetches)
      return new Promise((resolve) => {
        pendingFetchResolvers.push(() => {
          activeFetches--
          resolve({ ok: false, json: async () => null })
        })
      })
    },
    MutationObserver: class {
      constructor(cb) { this._cb = cb }
      observe(target) { if (target === items) itemsObserverCb = this._cb }
      disconnect() {}
    },
    AbortController,
    HTMLElement: El,
    Node: El,
    URL,
    getComputedStyle: () => ({ color: '#ffffff', display: 'none', visibility: 'hidden' }),
    getSelection: () => null,
    addEventListener: (t, fn) => { if (!winListeners.has(t)) winListeners.set(t, []); winListeners.get(t).push(fn) },
    performance: { now: () => 1000 },
    setTimeout: cTimers.setTimeout,
    clearTimeout: cTimers.clearTimeout,
    setInterval: cTimers.setInterval,
    clearInterval: cTimers.clearInterval,
    requestAnimationFrame: (fn) => { fn(); return 1 },
    cancelAnimationFrame: () => {},
    console,
    Date,
    __youtubeTweaksExt: {
      getConfig: () => ({ ...configApi.DEFAULT_EXT_CONFIG }),
      getSyncedData: () => ({
        chatSettings: {
          ...configApi.DEFAULT_CHAT_SETTINGS,
          users: Array.from({ length: 10 }, (_, i) => `UC${String(i).padStart(22, '0')}`),
        },
        supportFilter: { ...configApi.DEFAULT_SUPPORT_FILTER, colors: { ...configApi.DEFAULT_SUPPORT_FILTER.colors } },
        targetProfiles: {},
        hydrated: true,
      }),
      onConfigChange: () => () => {},
      onStorageSync: () => () => {},
      saveChatSettings: () => {},
      saveSupportFilter: () => {},
      saveTargetProfiles: () => {},
    },
  }
  docRef = cWin.document
  cWin.window = cWin
  cWin.globalThis = cWin
  runScript('content/chat-tweaks.js', cWin)
  await flushMicrotasks()

  // Simulate 20 message mutation batches -> stream localStorage key is NOT re-read per mutation
  const streamReadsBefore = lsReads.get('youtube-live-chat-tweaks-streams-v1') || 0
  for (let i = 0; i < 20; i++) {
    itemsObserverCb?.([{ type: 'childList', target: items, addedNodes: [], removedNodes: [] }])
  }
  assert.equal(lsReads.get('youtube-live-chat-tweaks-streams-v1') || 0, streamReadsBefore)

  // Enable funnel & open 目標設定 -> at most 4 concurrent fetch calls while resolving 10 UCIDs
  cWin.document.querySelector('#yt-chat-tweaks-filter-button').dispatchEvent({ type: 'click' })
  cWin.document.querySelector('.ytcf-target-summary').dispatchEvent({ type: 'click' })
  assert.ok(maxConcurrentFetches <= 4 && maxConcurrentFetches > 0)
  while (pendingFetchResolvers.length) {
    pendingFetchResolvers.shift()()
    await flushMicrotasks()
  }

  // Simulate inner .ytcf-list scroll under popover -> positionFilterPanel does NOT measure renderer again
  const panelEl = cWin.document.querySelector('.ytcf-panel')
  panelEl.showPopover = () => {}
  panelEl.hidePopover = () => {}
  cWin.document.querySelector('#yt-chat-tweaks-filter-button').dispatchEvent({ type: 'click' })
  cWin.document.querySelector('#yt-chat-tweaks-filter-button').dispatchEvent({ type: 'click' })
  const listEl = cWin.document.querySelector('.ytcf-list')
  const rectCallsBeforeInnerScroll = rendererRectCalls
  for (const fn of winListeners.get('scroll') || []) fn({ target: listEl })
  assert.equal(rendererRectCalls, rectCallsBeforeInnerScroll)

  // 11c. live-layout.js skips background heartbeat work when document.hidden=true and wakes on visibilitychange
  curHtml = new El('html')
  curHtml.appendChild(new El('head'))
  const lBody = curHtml.appendChild(new El('body'))
  const flexy = lBody.appendChild(new El('ytd-watch-flexy'))
  flexy.theater = true
  const lMp = lBody.appendChild(new El('div'))
  lMp.id = 'movie_player'
  lMp.appendChild(new El('video'))
  let layoutResizes = 0
  const lDocListeners = new Map()
  const lTimers = createFakeTimers()
  const lDoc = {
    hidden: false,
    head: curHtml.children[0],
    body: lBody,
    documentElement: curHtml,
    fullscreenElement: null,
    querySelector: (s) => curHtml.querySelector(s),
    createElement: (t) => new El(t),
    addEventListener: (t, fn) => { if (!lDocListeners.has(t)) lDocListeners.set(t, []); lDocListeners.get(t).push(fn) },
    removeEventListener: () => {},
  }
  docRef = lDoc
  const lWin = {
    document: lDoc,
    location: { pathname: '/watch' },
    innerWidth: 1600,
    innerHeight: 900,
    scrollY: 0,
    scrollTo: () => {},
    screen: { availWidth: 1920 },
    getComputedStyle: () => ({ display: 'none', visibility: 'hidden' }),
    MutationObserver: class { observe() {} disconnect() {} },
    Event: class { constructor(t) { this.type = t } },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: (e) => { if (e.type === 'resize') layoutResizes++ },
    requestAnimationFrame: (fn) => { fn(); return 1 },
    cancelAnimationFrame: () => {},
    setTimeout: lTimers.setTimeout,
    clearTimeout: lTimers.clearTimeout,
    setInterval: lTimers.setInterval,
    clearInterval: lTimers.clearInterval,
  }
  lWin.window = lWin
  runScript('content/live-layout.js', lWin)
  await flushMicrotasks()
  lDoc.hidden = true
  flexy.theater = false
  const resizesWhileHiddenBefore = layoutResizes
  lTimers.runAll()
  assert.equal(layoutResizes, resizesWhileHiddenBefore)
  lDoc.hidden = false
  for (const fn of lDocListeners.get('visibilitychange') || []) fn()
  assert.ok(layoutResizes > resizesWhileHiddenBefore)

  // 11d. player-tweaks lazy screenshot Worker & auto-terminate after 60s idle
  curHtml = new El('html')
  const wHead = curHtml.appendChild(new El('head'))
  const wBody = curHtml.appendChild(new El('body'))
  const wMp = wBody.appendChild(new El('div'))
  wMp.id = 'movie_player'
  const wCont = wMp.appendChild(new El('div'))
  wCont.className = 'html5-video-container'
  const wVid = wCont.appendChild(new El('video'))
  wVid.videoWidth = 1280
  wVid.videoHeight = 720
  const wRight = wMp.appendChild(new El('div'))
  wRight.className = 'ytp-right-controls'
  wRight.appendChild(new El('button')).className = 'ytp-size-button'
  wMp.appendChild(new El('div')).className = 'ytp-progress-bar'
  let workerCreations = 0
  let workerTerminations = 0
  const wTimers = createFakeTimers()
  class WorkerMock {
    constructor() {
      workerCreations++
      this._listeners = new Map()
    }
    addEventListener(t, fn) { if (!this._listeners.has(t)) this._listeners.set(t, []); this._listeners.get(t).push(fn) }
    postMessage({ id }) {
      queueMicrotask(() => {
        for (const fn of this._listeners.get('message') || []) fn({ data: { id, blob: new Blob() } })
      })
    }
    terminate() { workerTerminations++ }
  }
  const wDoc = {
    readyState: 'complete',
    head: wHead,
    body: wBody,
    documentElement: curHtml,
    title: 'Worker - YouTube',
    createElement: (t) => new El(t),
    createElementNS: (_ns, t) => new El(t),
    querySelector: (s) => curHtml.querySelector(s),
    querySelectorAll: (s) => curHtml.querySelectorAll(s),
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  docRef = wDoc
  const wWin = {
    document: wDoc,
    location: { href: 'https://www.youtube.com/watch?v=worker1', hostname: 'www.youtube.com', origin: 'https://www.youtube.com', pathname: '/watch' },
    MutationObserver: class { observe() {} disconnect() {} },
    AbortController,
    Node: El,
    HTMLElement: El,
    Worker: WorkerMock,
    OffscreenCanvas: function () {},
    createImageBitmap: async () => ({ close: () => {} }),
    URL: class extends URL { static createObjectURL() { return 'blob:https://www.youtube.com/w' } static revokeObjectURL() {} },
    JSON: { parse: JSON.parse },
    addEventListener: () => {},
    removeEventListener: () => {},
    __youtubeTweaksExt: {
      getConfig: () => ({ ...configApi.DEFAULT_EXT_CONFIG }),
      onConfigChange: () => () => {},
      prepareScreenshotDownload: async () => ({ ok: true }),
    },
  }
  wWin.window = wWin
  wWin.globalThis = wWin
  runScript('content/player-tweaks.js', {
    ...wWin,
    Blob: class {},
    console,
    Date,
    requestAnimationFrame: (fn) => { fn(); return 1 },
    cancelAnimationFrame: () => {},
    setTimeout: wTimers.setTimeout,
    clearTimeout: wTimers.clearTimeout,
    setInterval: wTimers.setInterval,
    clearInterval: wTimers.clearInterval,
  })
  await flushMicrotasks()
  wTimers.runAll()
  assert.equal(workerCreations, 0)

  wMp.querySelector('button.ytp-photo-button').dispatchEvent({ type: 'click' })
  await flushMicrotasks()
  assert.equal(workerCreations, 1)
  assert.equal(workerTerminations, 0)

  wTimers.runAll()
  assert.equal(workerTerminations, 1)
})

// =========================================================================
// 12. Audit regression tests (v1.0.6)
// =========================================================================
test('v1.0.6 regression: unmount clears queued target resolves, authorMetaIndex merges cross-key & keeps newer names, Shorts matches direct additions', async () => {
  class El {
    constructor(tag = 'div') {
      this.tagName = tag
      this.nodeType = 1
      this.children = []
      this.attrs = new Map()
      this.dataset = {}
      this.style = { setProperty: () => {}, removeProperty: () => {} }
      this.listeners = new Map()
      this.hidden = false
      this.checked = false
      this.indeterminate = false
      this.value = ''
      this._textContent = ''
      this.className = ''
      this.scrollTop = 0
      this.scrollHeight = 200
      this.clientHeight = 100
    }
    get isConnected() {
      let cur = this
      while (cur) {
        if (cur === docRef || cur === curHtml) return true
        cur = cur.parentElement
      }
      return false
    }
    get textContent() { return (this._textContent || '') + this.children.map((c) => c.textContent).join('') }
    set textContent(v) { this._textContent = String(v); this.replaceChildren() }
    get firstChild() { return this.children[0] || null }
    get childNodes() { return [...(this._textContent ? [{ nodeType: 3, textContent: this._textContent }] : []), ...this.children] }
    get attributes() {
      const m = new Map(this.attrs)
      if (this.className) m.set('class', this.className)
      return [...m].map(([name, value]) => ({ name, value }))
    }
    get classList() {
      const self = this
      const set = () => new Set((self.className || '').split(/\s+/).filter(Boolean))
      const commit = (s) => { self.className = [...s].join(' ') }
      return {
        contains: (n) => set().has(n),
        add: (...names) => { const s = set(); for (const n of names) s.add(n); commit(s) },
        remove: (...names) => { const s = set(); for (const n of names) s.delete(n); commit(s) },
        toggle: (n, force) => { const s = set(); const next = force === undefined ? !s.has(n) : !!force; if (next) s.add(n); else s.delete(n); commit(s); return next },
      }
    }
    appendChild(c) { c.remove?.(); c.parentElement = this; this.children.push(c); return c }
    append(...nodes) { for (const n of nodes) this.appendChild(n) }
    insertBefore(c, ref) {
      c._parent = this
      c.parentElement = this
      const i = ref ? this.children.indexOf(ref) : -1
      if (i === -1) this.children.push(c)
      else this.children.splice(i, 0, c)
      return c
    }
    insertAdjacentElement(pos, el) {
      if (!this.parentElement) return el
      const sibs = this.parentElement.children
      const idx = sibs.indexOf(this)
      if (pos === 'afterend' && idx >= 0) { el.remove?.(); el.parentElement = this.parentElement; sibs.splice(idx + 1, 0, el) }
      else if (pos === 'beforebegin' && idx >= 0) { el.remove?.(); el.parentElement = this.parentElement; sibs.splice(idx, 0, el) }
      return el
    }
    remove() { if (this.parentElement) { this.parentElement.children = this.parentElement.children.filter((x) => x !== this); this.parentElement = null } }
    replaceChildren() { for (const c of [...this.children]) c.remove?.(); this.children.length = 0 }
    setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'class') this.className = String(v); if (k === 'id') this.id = String(v); if (k === 'hidden') this.hidden = true }
    getAttribute(k) { return this.attrs.get(k) || null }
    removeAttribute(k) { this.attrs.delete(k); if (k === 'hidden') this.hidden = false }
    hasAttribute(k) { return this.attrs.has(k) }
    addEventListener(t, fn) { if (!this.listeners.has(t)) this.listeners.set(t, []); this.listeners.get(t).push(fn) }
    removeEventListener(t, fn) { if (this.listeners.has(t)) this.listeners.set(t, this.listeners.get(t).filter((f) => f !== fn)) }
    dispatchEvent(e) { for (const fn of this.listeners.get(e.type) || []) fn(e) }
    cloneNode(deep = false) {
      const c = new El(this.tagName)
      for (const [k, v] of this.attrs) c.setAttribute(k, v)
      c._textContent = this._textContent
      if (deep) for (const ch of this.children) c.appendChild(ch.cloneNode(true))
      return c
    }
    contains(t) { return Boolean(t && (t === this || this.children.some((c) => c === t || c.contains?.(t)))) }
    click() {}
    focus() {}
    scrollIntoView() {}
    getBoundingClientRect() { return { left: 0, top: 0, width: 340, height: 40, bottom: 40 } }
    getClientRects() { return [this.getBoundingClientRect()] }
    matches(sel) {
      const matchAtom = (el, p) => {
        if (!el || el.nodeType !== 1) return false
        if (!p || p === '*') return true
        const attr = p.match(/^\[([^=\]^]+)(\^?)=(?:"([^"]*)")?\]$/)
        if (attr) return attr[3] === undefined ? el.attrs.has(attr[1]) : (attr[2] === '^' ? String(el.getAttribute(attr[1]) || '').startsWith(attr[3]) : el.getAttribute(attr[1]) === attr[3])
        const tagAttr = p.match(/^([a-z0-9-]+)\[([^=\]^]+)(\^?)=(?:"([^"]*)")?\]$/i)
        if (tagAttr) return el.tagName === tagAttr[1].toLowerCase() && (tagAttr[4] === undefined ? el.attrs.has(tagAttr[2]) : (tagAttr[3] === '^' ? String(el.getAttribute(tagAttr[2]) || '').startsWith(tagAttr[4]) : el.getAttribute(tagAttr[2]) === tagAttr[4]))
        if (p.startsWith('#')) return el.id === p.slice(1) || el.getAttribute('id') === p.slice(1)
        if (p.startsWith('button.')) return el.tagName === 'button' && (el.className || '').split(/\s+/).includes(p.slice(7))
        if (p.startsWith('.')) return (el.className || '').split(/\s+/).includes(p.slice(1))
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

  let docRef = null
  let curHtml = new El('html')

  // 12a. unmount() clears pending targetResolveQueue entries so remounted state can re-queue and resolve UCIDs 5 & 6
  const head1 = curHtml.appendChild(new El('head'))
  const body1 = curHtml.appendChild(new El('body'))
  const app1 = body1.appendChild(new El('yt-live-chat-app'))
  const renderer1 = app1.appendChild(new El('yt-live-chat-renderer'))
  const header1 = renderer1.appendChild(new El('yt-live-chat-header-renderer'))
  const actions1 = header1.appendChild(new El('div'))
  actions1.appendChild(new El('div')).id = 'live-chat-header-context-menu'
  actions1.appendChild(new El('div')).id = 'close-button'
  const itemList1 = renderer1.appendChild(new El('yt-live-chat-item-list-renderer'))
  const scroller1 = itemList1.appendChild(new El('div'))
  scroller1.id = 'item-scroller'
  const items1 = scroller1.appendChild(new El('div'))
  items1.id = 'items'
  const ownerLine = items1.appendChild(new El('yt-live-chat-text-message-renderer'))
  ownerLine.setAttribute('author-type', 'owner')
  const ownerSpan = ownerLine.appendChild(new El('span'))
  ownerSpan.id = 'author-name'
  ownerSpan.textContent = '@chan12a'
  const ownerMsgBody = ownerLine.appendChild(new El('span'))
  ownerMsgBody.id = 'message'
  ownerMsgBody.textContent = 'hello'
  itemList1.appendChild(new El('div')).id = 'show-more'

  const pendingFetches = []
  const fetchedIds = []
  const timers1 = createFakeTimers()
  const users6 = Array.from({ length: 6 }, (_, i) => `UC${String(i + 1).padStart(22, '1')}`)
  const doc1 = {
    readyState: 'complete',
    hidden: false,
    head: head1,
    body: body1,
    documentElement: curHtml,
    createElement: (t) => new El(t),
    createElementNS: (_ns, t) => new El(t),
    createTextNode: (t) => ({ nodeType: 3, textContent: t, remove: () => {} }),
    querySelector: (s) => curHtml.querySelector(s),
    querySelectorAll: (s) => curHtml.querySelectorAll(s),
    addEventListener: () => {},
  }
  docRef = doc1
  let rafSeq1 = 1
  const win1 = {
    document: doc1,
    location: { href: 'https://www.youtube.com/live_chat?v=queue12a', origin: 'https://www.youtube.com', pathname: '/live_chat', search: '?v=queue12a' },
    localStorage: { getItem: () => null, setItem: () => {} },
    fetch: (_url, opts) => {
      const bodyObj = JSON.parse(opts.body)
      const id = bodyObj.browseId
      fetchedIds.push(id)
      return new Promise((resolve) => {
        pendingFetches.push(() => resolve({
          ok: true,
          json: async () => ({
            metadata: {
              channelMetadataRenderer: {
                externalId: id,
                title: `Title-${id.slice(-2)}`,
                vanityChannelUrl: `https://www.youtube.com/@handle_${id.slice(-2)}`,
              },
            },
          }),
        }))
      })
    },
    MutationObserver: class { observe() {} disconnect() {} },
    AbortController,
    HTMLElement: El,
    Node: El,
    URL,
    getComputedStyle: () => ({ color: '#ffffff', display: 'none', visibility: 'hidden' }),
    getSelection: () => null,
    addEventListener: () => {},
    performance: { now: () => 1000 },
    setTimeout: timers1.setTimeout,
    clearTimeout: timers1.clearTimeout,
    setInterval: timers1.setInterval,
    clearInterval: timers1.clearInterval,
    requestAnimationFrame: (fn) => { const id = rafSeq1++; queueMicrotask(fn); return id },
    cancelAnimationFrame: () => {},
    console,
    Date,
    __youtubeTweaksExt: {
      getConfig: () => ({ ...configApi.DEFAULT_EXT_CONFIG }),
      getSyncedData: () => ({
        chatSettings: { ...configApi.DEFAULT_CHAT_SETTINGS, users: users6 },
        supportFilter: { ...configApi.DEFAULT_SUPPORT_FILTER, colors: { ...configApi.DEFAULT_SUPPORT_FILTER.colors } },
        targetProfiles: {},
        hydrated: true,
      }),
      onConfigChange: () => () => {},
      onStorageSync: () => () => {},
      saveChatSettings: () => {},
      saveSupportFilter: () => {},
      saveTargetProfiles: () => {},
    },
  }
  win1.window = win1
  win1.globalThis = win1
  runScript('content/chat-tweaks.js', win1)
  await flushMicrotasks()

  // Open funnel & target manager on state1 -> 4 fetches start, 2 stay queued
  doc1.querySelector('#yt-chat-tweaks-filter-button').dispatchEvent({ type: 'click' })
  doc1.querySelector('.ytcf-target-summary').dispatchEvent({ type: 'click' })
  assert.equal(fetchedIds.length, 4)

  // Replace #item-scroller so 1s poll triggers unmount(state1) & mounts state2 BEFORE first 4 fetches settle
  scroller1.remove()
  const scroller2 = itemList1.insertBefore(new El('div'), itemList1.firstChild)
  scroller2.id = 'item-scroller'
  const items2 = scroller2.appendChild(new El('div'))
  items2.id = 'items'
  const ownerLine2 = items2.appendChild(new El('yt-live-chat-text-message-renderer'))
  ownerLine2.setAttribute('author-type', 'owner')
  const ownerSpan2 = ownerLine2.appendChild(new El('span'))
  ownerSpan2.id = 'author-name'
  ownerSpan2.textContent = '@chan12a'
  const ownerMsg2 = ownerLine2.appendChild(new El('span'))
  ownerMsg2.id = 'message'
  ownerMsg2.textContent = 'hi2'
  timers1.runAll() // unmount() + mount state2
  await flushMicrotasks()

  // Re-open funnel & target manager on state2
  doc1.querySelector('#yt-chat-tweaks-filter-button').dispatchEvent({ type: 'click' })
  doc1.querySelector('.ytcf-target-summary').dispatchEvent({ type: 'click' })

  // Drain all pending fetches; users 5 & 6 must be fetched and resolved on state2
  while (pendingFetches.length) {
    pendingFetches.shift()()
    await flushMicrotasks(8)
  }
  await flushMicrotasks(8)
  for (const id of users6.slice(4)) {
    assert.ok(fetchedIds.includes(id), `Expected ${id} to be fetched after remount`)
    const row = [...doc1.querySelectorAll('.ytcf-target-list li')].find((li) => li.dataset.targetUser === id)
    assert.ok(row)
    assert.equal(row.querySelector('.ytcf-target-name')?.textContent, `Title-${id.slice(-2)}`)
  }

  // 12b. authorMetaIndex merges user + channelId entries and prevents older archive from overwriting newer live name
  curHtml = new El('html')
  const head2 = curHtml.appendChild(new El('head'))
  const body2 = curHtml.appendChild(new El('body'))
  const app2 = body2.appendChild(new El('yt-live-chat-app'))
  const renderer2 = app2.appendChild(new El('yt-live-chat-renderer'))
  const header2 = renderer2.appendChild(new El('yt-live-chat-header-renderer'))
  const actions2 = header2.appendChild(new El('div'))
  actions2.appendChild(new El('div')).id = 'live-chat-header-context-menu'
  actions2.appendChild(new El('div')).id = 'close-button'
  const itemList2 = renderer2.appendChild(new El('yt-live-chat-item-list-renderer'))
  const scrollerB = itemList2.appendChild(new El('div'))
  scrollerB.id = 'item-scroller'
  const itemsB = scrollerB.appendChild(new El('div'))
  itemsB.id = 'items'
  itemList2.appendChild(new El('div')).id = 'show-more'

  // Live moderator message for Bob with newer display name, plus live handle-only message for @alice linked by UCID
  const bobLive = itemsB.appendChild(new El('yt-live-chat-text-message-renderer'))
  bobLive.id = 'bob-live-1'
  bobLive.setAttribute('author-type', 'moderator')
  bobLive.setAttribute('author-external-channel-id', 'UCbbbbbbbbbbbbbbbbbbbbbb')
  const bobAuthor = bobLive.appendChild(new El('span'))
  bobAuthor.id = 'author-name'
  bobAuthor.textContent = 'BobNew'
  bobLive.appendChild(new El('span')).id = 'message'

  const aliceLive = itemsB.appendChild(new El('yt-live-chat-text-message-renderer'))
  aliceLive.id = 'alice-live-1'
  aliceLive.setAttribute('author-type', 'moderator')
  aliceLive.setAttribute('author-external-channel-id', 'UCaaaaaaaaaaaaaaaaaaaaaa')
  const aliceAuthor = aliceLive.appendChild(new El('span'))
  aliceAuthor.id = 'author-name'
  aliceAuthor.textContent = '@alice'
  aliceLive.appendChild(new El('span')).id = 'message'

  const archNow = Date.now()
  const archivedB = [
    {
      scope: 'video:meta12b',
      storageId: 'bob-arch-old',
      id: 'bob-arch-old',
      createdAt: archNow - 50000,
      expiresAt: archNow + 86400_000,
      order: 1,
      user: '@bobold',
      authorName: 'BobOld',
      channelId: 'UCbbbbbbbbbbbbbbbbbbbbbb',
      moderator: true,
      broadcaster: false,
      verified: false,
      superChat: false,
      supportEvent: '',
      tree: { tag: 'div', attributes: [['class', 'ytcf-message']], children: [{ tag: 'time', attributes: [['class', 'ytcf-time']], children: [{ text: '09:00' }] }, { tag: 'strong', attributes: [['class', 'ytcf-author']], children: [{ text: 'Bob Old' }] }] },
    },
    {
      scope: 'video:meta12b',
      storageId: 'alice-arch-sc',
      id: 'alice-arch-sc',
      createdAt: archNow - 10000,
      expiresAt: archNow + 86400_000,
      order: 2,
      user: '@alice_other',
      authorName: 'Alice Display',
      profileName: 'Alice Display',
      channelId: 'UCaaaaaaaaaaaaaaaaaaaaaa',
      moderator: true,
      broadcaster: false,
      verified: false,
      superChat: false,
      supportEvent: '',
      tree: { tag: 'div', attributes: [['class', 'ytcf-message']], children: [{ tag: 'time', attributes: [['class', 'ytcf-time']], children: [{ text: '09:30' }] }, { tag: 'strong', attributes: [['class', 'ytcf-author']], children: [{ text: 'Alice Display' }] }] },
    },
  ]
  const makeReq = (fn) => { const req = {}; queueMicrotask(() => fn(req)); return req }
  let releaseGetAll
  const indexedDBB = {
    open: () => makeReq((req) => {
      req.result = {
        transaction: () => {
          const tx = {
            objectStore: () => ({
              index: () => ({
                openCursor: () => makeReq((c) => { c.result = null; c.onsuccess?.() }),
                getAll: () => {
                  const g = {}
                  releaseGetAll = () => { g.result = archivedB; g.onsuccess?.() }
                  return g
                },
              }),
              get: () => makeReq((g) => { g.result = null; g.onsuccess?.() }),
              put: () => {},
            }),
          }
          queueMicrotask(() => tx.oncomplete?.())
          return tx
        },
        close: () => {},
      }
      req.onsuccess?.()
    }),
  }
  const timersB = createFakeTimers()
  const docB = {
    readyState: 'complete',
    hidden: false,
    head: head2,
    body: body2,
    documentElement: curHtml,
    createElement: (t) => new El(t),
    createElementNS: (_ns, t) => new El(t),
    createTextNode: (t) => ({ nodeType: 3, textContent: t, remove: () => {} }),
    querySelector: (s) => curHtml.querySelector(s),
    querySelectorAll: (s) => curHtml.querySelectorAll(s),
    addEventListener: () => {},
  }
  docRef = docB
  let onStorageSyncB = null
  const syncedChatB = { ...configApi.DEFAULT_CHAT_SETTINGS, users: [] }
  const winB = {
    document: docB,
    location: { href: 'https://www.youtube.com/live_chat?v=meta12b', origin: 'https://www.youtube.com', pathname: '/live_chat', search: '?v=meta12b' },
    localStorage: { getItem: () => null, setItem: () => {} },
    indexedDB: indexedDBB,
    fetch: async () => ({ ok: false, json: async () => null }),
    MutationObserver: class { observe() {} disconnect() {} },
    AbortController,
    HTMLElement: El,
    Node: El,
    URL,
    getComputedStyle: () => ({ color: '#ffffff', display: 'none', visibility: 'hidden' }),
    getSelection: () => null,
    addEventListener: () => {},
    performance: { now: () => 1000 },
    setTimeout: timersB.setTimeout,
    clearTimeout: timersB.clearTimeout,
    setInterval: timersB.setInterval,
    clearInterval: timersB.clearInterval,
    requestAnimationFrame: (fn) => { fn(); return 1 },
    cancelAnimationFrame: () => {},
    console,
    Date,
    __youtubeTweaksExt: {
      getConfig: () => ({ ...configApi.DEFAULT_EXT_CONFIG }),
      getSyncedData: () => ({
        chatSettings: syncedChatB,
        supportFilter: { ...configApi.DEFAULT_SUPPORT_FILTER, colors: { ...configApi.DEFAULT_SUPPORT_FILTER.colors } },
        targetProfiles: {},
        hydrated: true,
      }),
      onConfigChange: () => () => {},
      onStorageSync: (cb) => { onStorageSyncB = cb; return () => {} },
      saveChatSettings: () => {},
      saveSupportFilter: () => {},
      saveTargetProfiles: () => {},
    },
  }
  winB.window = winB
  winB.globalThis = winB
  runScript('content/chat-tweaks.js', winB)
  await flushMicrotasks()

  // Complete archive restoration after live messages were already indexed
  releaseGetAll()
  await flushMicrotasks()

  // Now add @alice and Bob's UCID as targets -> lookup uses authorMetaIndex (cross-key @alice -> UCaaa and Bob New > Bob Old)
  syncedChatB.users = ['@alice', 'UCbbbbbbbbbbbbbbbbbbbbbb']
  onStorageSyncB?.({ changedKeys: ['chatSettings'] })
  docB.querySelector('#yt-chat-tweaks-filter-button').dispatchEvent({ type: 'click' })
  docB.querySelector('.ytcf-target-summary').dispatchEvent({ type: 'click' })

  const aliceRow = [...docB.querySelectorAll('.ytcf-target-list li')].find((li) => li.dataset.targetUser === '@alice')
  const bobRow = [...docB.querySelectorAll('.ytcf-target-list li')].find((li) => li.dataset.targetUser === 'UCbbbbbbbbbbbbbbbbbbbbbb')
  assert.equal(aliceRow?.querySelector('.ytcf-target-name')?.textContent, 'Alice Display')
  assert.equal(bobRow?.querySelector('.ytcf-target-name')?.textContent, 'BobNew')

  // 12c. Shorts isRelevantShortsMutation matches direct #anchored-panel outside ytd-shorts while skipping subtree querySelector on noise
  curHtml = new El('html')
  const sHead = curHtml.appendChild(new El('head'))
  const sBody = curHtml.appendChild(new El('body'))
  sBody.appendChild(new El('ytd-shorts'))
  let shortsRafCount = 0
  let shortsObsCb = null
  const sTimers = createFakeTimers()
  const sDoc = {
    readyState: 'complete',
    visibilityState: 'visible',
    head: sHead,
    body: sBody,
    documentElement: curHtml,
    createElement: (t) => new El(t),
    createElementNS: (_ns, t) => new El(t),
    querySelector: (s) => curHtml.querySelector(s),
    querySelectorAll: (s) => curHtml.querySelectorAll(s),
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  docRef = sDoc
  const sWin = {
    document: sDoc,
    location: { href: 'https://www.youtube.com/shorts/short12c', hostname: 'www.youtube.com', origin: 'https://www.youtube.com', pathname: '/shorts/short12c', search: '' },
    innerWidth: 1600,
    MutationObserver: class {
      constructor(cb) { this._cb = cb }
      observe(target) { if (target === curHtml) shortsObsCb = this._cb }
      disconnect() {}
    },
    AbortController,
    Node: El,
    HTMLElement: El,
    JSON: { parse: JSON.parse },
    addEventListener: () => {},
    removeEventListener: () => {},
    requestAnimationFrame: (fn) => { const id = ++shortsRafCount; queueMicrotask(fn); return id },
    cancelAnimationFrame: () => {},
    setTimeout: sTimers.setTimeout,
    clearTimeout: sTimers.clearTimeout,
    setInterval: sTimers.setInterval,
    clearInterval: sTimers.clearInterval,
    console,
    Date,
    __youtubeTweaksExt: {
      getConfig: () => ({ ...configApi.DEFAULT_EXT_CONFIG }),
      onConfigChange: () => () => {},
    },
  }
  sWin.window = sWin
  sWin.globalThis = sWin
  runScript('content/player-tweaks.js', sWin)
  await flushMicrotasks()

  assert.ok(shortsObsCb)
  const noiseNode = new El('div')
  let noiseQueryCalls = 0
  noiseNode.querySelector = () => { noiseQueryCalls++; return null }
  const rafBeforeNoise = shortsRafCount
  shortsObsCb([{ type: 'childList', target: sBody, addedNodes: [noiseNode], removedNodes: [] }])
  assert.equal(noiseQueryCalls, 0)
  assert.equal(shortsRafCount, rafBeforeNoise)

  const panelNode = new El('div')
  panelNode.id = 'anchored-panel'
  shortsObsCb([{ type: 'childList', target: sBody, addedNodes: [panelNode], removedNodes: [] }])
  assert.equal(shortsRafCount, rafBeforeNoise + 1)
})

// =========================================================================
// 13. Performance regression tests (v1.0.7)
// =========================================================================
test('v1.0.7 performance regression: refresh fast path, chat timer sleep, settled sticky early-stop, live-clock background sleep, and Shorts/Watch cleanups', async () => {
  class El {
    constructor(tag = 'div') {
      this.tagName = tag
      this.nodeType = 1
      this.children = []
      this.attrs = new Map()
      this.dataset = {}
      this.style = { setProperty: () => {}, removeProperty: () => {} }
      this.listeners = new Map()
      this.hidden = false
      this.checked = false
      this.indeterminate = false
      this.value = ''
      this._textContent = ''
      this.className = ''
      this.scrollTop = 50
      this.scrollHeight = 400
      this.clientHeight = 100
      this.videoWidth = 1280
      this.videoHeight = 720
    }
    get isConnected() {
      let cur = this
      while (cur) {
        if (cur === docRef || cur === curHtml) return true
        cur = cur.parentElement
      }
      return false
    }
    get textContent() { return (this._textContent || '') + this.children.map((c) => c.textContent).join('') }
    set textContent(v) { this._textContent = String(v); this.replaceChildren() }
    get firstChild() { return this.children[0] || null }
    get childNodes() { return [...(this._textContent ? [{ nodeType: 3, textContent: this._textContent }] : []), ...this.children] }
    get attributes() {
      const m = new Map(this.attrs)
      if (this.className) m.set('class', this.className)
      return [...m].map(([name, value]) => ({ name, value }))
    }
    get classList() {
      const self = this
      const set = () => new Set((self.className || '').split(/\s+/).filter(Boolean))
      const commit = (s) => { self.className = [...s].join(' ') }
      return {
        contains: (n) => set().has(n),
        add: (...names) => { const s = set(); for (const n of names) s.add(n); commit(s) },
        remove: (...names) => { const s = set(); for (const n of names) s.delete(n); commit(s) },
        toggle: (n, force) => { const s = set(); const next = force === undefined ? !s.has(n) : !!force; if (next) s.add(n); else s.delete(n); commit(s); return next },
      }
    }
    appendChild(c) { c.remove?.(); c.parentElement = this; this.children.push(c); return c }
    append(...nodes) { for (const n of nodes) this.appendChild(n) }
    insertBefore(c, ref) {
      c._parent = this
      c.parentElement = this
      const i = ref ? this.children.indexOf(ref) : -1
      if (i === -1) this.children.push(c)
      else this.children.splice(i, 0, c)
      return c
    }
    insertAdjacentElement(pos, el) {
      if (!this.parentElement) return el
      const sibs = this.parentElement.children
      const idx = sibs.indexOf(this)
      if (pos === 'afterend' && idx >= 0) { el.remove?.(); el.parentElement = this.parentElement; sibs.splice(idx + 1, 0, el) }
      else if (pos === 'beforebegin' && idx >= 0) { el.remove?.(); el.parentElement = this.parentElement; sibs.splice(idx, 0, el) }
      return el
    }
    remove() { if (this.parentElement) { this.parentElement.children = this.parentElement.children.filter((x) => x !== this); this.parentElement = null } }
    replaceChildren() { for (const c of [...this.children]) c.remove?.(); this.children.length = 0 }
    setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'class') this.className = String(v); if (k === 'id') this.id = String(v); if (k === 'hidden') this.hidden = true }
    getAttribute(k) { return this.attrs.get(k) || null }
    removeAttribute(k) { this.attrs.delete(k); if (k === 'hidden') this.hidden = false }
    hasAttribute(k) { return this.attrs.has(k) }
    addEventListener(t, fn) { if (!this.listeners.has(t)) this.listeners.set(t, []); this.listeners.get(t).push(fn) }
    removeEventListener(t, fn) { if (this.listeners.has(t)) this.listeners.set(t, this.listeners.get(t).filter((f) => f !== fn)) }
    dispatchEvent(e) { for (const fn of this.listeners.get(e.type) || []) fn(e) }
    cloneNode(deep = false) {
      const c = new El(this.tagName)
      for (const [k, v] of this.attrs) c.setAttribute(k, v)
      c._textContent = this._textContent
      if (deep) for (const ch of this.children) c.appendChild(ch.cloneNode(true))
      return c
    }
    contains(t) { return Boolean(t && (t === this || this.children.some((c) => c === t || c.contains?.(t)))) }
    click() {}
    focus() {}
    getBoundingClientRect() { return { left: 0, top: 0, width: 340, height: 100, bottom: 100 } }
    getClientRects() { return [this.getBoundingClientRect()] }
    matches(sel) {
      const matchAtom = (el, p) => {
        if (!el || el.nodeType !== 1) return false
        if (!p || p === '*') return true
        const attr = p.match(/^\[([^=\]^]+)(\^?)=(?:"([^"]*)")?\]$/)
        if (attr) return attr[3] === undefined ? el.attrs.has(attr[1]) : (attr[2] === '^' ? String(el.getAttribute(attr[1]) || '').startsWith(attr[3]) : el.getAttribute(attr[1]) === attr[3])
        const tagAttr = p.match(/^([a-z0-9-]+)\[([^=\]^]+)(\^?)=(?:"([^"]*)")?\]$/i)
        if (tagAttr) return el.tagName === tagAttr[1].toLowerCase() && (tagAttr[4] === undefined ? el.attrs.has(tagAttr[2]) : (tagAttr[3] === '^' ? String(el.getAttribute(tagAttr[2]) || '').startsWith(tagAttr[4]) : el.getAttribute(tagAttr[2]) === tagAttr[4]))
        if (p.startsWith('#')) return el.id === p.slice(1) || el.getAttribute('id') === p.slice(1)
        if (p.startsWith('button.')) return el.tagName === 'button' && (el.className || '').split(/\s+/).includes(p.slice(7))
        if (p.startsWith('.')) return (el.className || '').split(/\s+/).includes(p.slice(1))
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

  // 13a. chat-tweaks: refresh() fast path, timer sleep when disabled, showMore hidden fast path, search order, and early sticky stop
  let docRef = null
  let curHtml = new El('html')
  const cHead = curHtml.appendChild(new El('head'))
  const cBody = curHtml.appendChild(new El('body'))
  const ownerBox = cBody.appendChild(new El('div'))
  ownerBox.id = 'owner'
  const ownerLink = ownerBox.appendChild(new El('a'))
  ownerLink.setAttribute('href', '/channel/UC0000000000000000000013')
  const app = cBody.appendChild(new El('yt-live-chat-app'))
  const renderer = app.appendChild(new El('yt-live-chat-renderer'))
  const header = renderer.appendChild(new El('yt-live-chat-header-renderer'))
  const actions = header.appendChild(new El('div'))
  actions.appendChild(new El('div')).id = 'live-chat-header-context-menu'
  actions.appendChild(new El('div')).id = 'close-button'
  const itemList = renderer.appendChild(new El('yt-live-chat-item-list-renderer'))
  const scroller = itemList.appendChild(new El('div'))
  scroller.id = 'item-scroller'
  const items = scroller.appendChild(new El('div'))
  items.id = 'items'
  items.style.transform = 'translateY(12px)'
  const showMore = itemList.appendChild(new El('div'))
  showMore.id = 'show-more'
  showMore.hidden = true

  const modMsg1 = items.appendChild(new El('yt-live-chat-text-message-renderer'))
  modMsg1.id = 'msg-1'
  modMsg1.setAttribute('author-type', 'moderator')
  modMsg1.getBoundingClientRect = () => ({ left: 0, top: -10, width: 320, height: 32, bottom: 22 })
  const a1 = modMsg1.appendChild(new El('span')); a1.id = 'author-name'; a1.textContent = '@mod13a'
  const b1 = modMsg1.appendChild(new El('span')); b1.id = 'message'; b1.textContent = 'first msg'

  const modMsg2 = items.appendChild(new El('yt-live-chat-text-message-renderer'))
  modMsg2.id = 'msg-2'
  modMsg2.setAttribute('author-type', 'moderator')
  const a2 = modMsg2.appendChild(new El('span')); a2.id = 'author-name'; a2.textContent = '@mod13b'
  const b2 = modMsg2.appendChild(new El('span')); b2.id = 'message'; b2.textContent = 'second msg'

  const lsReads = new Map()
  let showMoreStyleReads = 0
  let stickyRectReads = 0
  modMsg1.getBoundingClientRect = () => { stickyRectReads++; return { left: 0, top: -10, width: 320, height: 32, bottom: 22 } }
  let cExtCfg = { ...configApi.DEFAULT_EXT_CONFIG }
  const cCfgListeners = new Set()
  const cTimers = createFakeTimers()
  const rafQueue = []
  let rafId = 1
  const cDoc = {
    readyState: 'complete',
    hidden: false,
    head: cHead,
    body: cBody,
    documentElement: curHtml,
    createElement: (t) => new El(t),
    createElementNS: (_ns, t) => new El(t),
    createTextNode: (t) => ({ nodeType: 3, textContent: t, remove: () => {} }),
    querySelector: (s) => curHtml.querySelector(s),
    querySelectorAll: (s) => curHtml.querySelectorAll(s),
    addEventListener: () => {},
  }
  docRef = cDoc
  const cObservers = []
  const cWin = {
    document: cDoc,
    location: { href: 'https://www.youtube.com/live_chat?v=perf13', origin: 'https://www.youtube.com', pathname: '/live_chat', search: '?v=perf13' },
    localStorage: {
      getItem: (k) => { lsReads.set(k, (lsReads.get(k) || 0) + 1); return null },
      setItem: () => {},
    },
    MutationObserver: class { constructor(cb) { this.cb = cb; cObservers.push(this) } observe(target, options) { this.target = target; this.options = options } disconnect() {} },
    AbortController,
    HTMLElement: El,
    Node: El,
    URL,
    getComputedStyle: (el) => {
      if (el === showMore) showMoreStyleReads++
      return { color: '#ffffff', display: 'none', visibility: 'hidden' }
    },
    getSelection: () => null,
    addEventListener: () => {},
    performance: { now: () => 1000 },
    setTimeout: cTimers.setTimeout,
    clearTimeout: cTimers.clearTimeout,
    setInterval: cTimers.setInterval,
    clearInterval: cTimers.clearInterval,
    requestAnimationFrame: (fn) => { rafQueue.push(fn); return rafId++ },
    cancelAnimationFrame: () => {},
    console,
    Date,
    __youtubeTweaksExt: {
      getConfig: () => ({ ...cExtCfg }),
      getSyncedData: () => ({
        chatSettings: { ...configApi.DEFAULT_CHAT_SETTINGS },
        supportFilter: { ...configApi.DEFAULT_SUPPORT_FILTER, colors: { ...configApi.DEFAULT_SUPPORT_FILTER.colors } },
        targetProfiles: {},
        hydrated: true,
      }),
      onConfigChange: (fn) => { cCfgListeners.add(fn); return () => cCfgListeners.delete(fn) },
      onStorageSync: () => () => {},
      saveChatSettings: () => {},
      saveSupportFilter: () => {},
      saveTargetProfiles: () => {},
    },
  }
  cWin.window = cWin
  cWin.globalThis = cWin
  runScript('content/chat-tweaks.js', cWin)
  await flushMicrotasks()

  // CSS neutralizes #items transform while targets exist; draining startup rAFs must not loop on transform
  const filterStyle = cHead.querySelector('#ytt-chat-filter-style')?.textContent || ''
  assert.match(filterStyle, /#item-scroller #items:has\(> \.ytcf-target-line\),\s*#item-scroller\.ytcf-has-targets #items\s*\{[\s\S]*transform:\s*none\s*!important;[\s\S]*transition:\s*none\s*!important;[\s\S]*will-change:\s*auto\s*!important;/)
  assert.equal(scroller.classList.contains('ytcf-has-targets'), true)
  for (let i = 0; i < 10 && rafQueue.length; i++) rafQueue.shift()()
  assert.equal(rafQueue.length, 0)
  assert.ok(stickyRectReads > 0 && stickyRectReads <= 2, `Expected no transform-chasing sticky loop (<= 2 reads), got ${stickyRectReads}`)
  const filterObserver = cObservers.find((o) => o.target === items && o.options?.attributes)
  assert.ok(filterObserver)
  filterObserver.cb([{ type: 'attributes', attributeName: 'style', target: items, addedNodes: [] }])
  assert.equal(rafQueue.length, 0)

  // Healthy 1s polls skip getChannel()/localStorage and skip getComputedStyle on hidden #show-more
  const streamReadsBeforePoll = lsReads.get('youtube-live-chat-tweaks-streams-v1') || 0
  const showMoreReadsBefore = showMoreStyleReads
  for (let i = 0; i < 5; i++) cTimers.runAll()
  assert.equal(lsReads.get('youtube-live-chat-tweaks-streams-v1') || 0, streamReadsBeforePoll)
  assert.equal(showMoreStyleReads, showMoreReadsBefore)

  // Search renders chronological order without sorting errors
  cDoc.querySelector('#yt-chat-tweaks-filter-button').dispatchEvent({ type: 'click' })
  const msgSearch = cDoc.querySelector('[name="search-messages"]')
  msgSearch.value = 'msg'
  msgSearch.dispatchEvent({ type: 'input' })
  while (rafQueue.length) rafQueue.shift()()
  assert.deepEqual(
    cDoc.querySelectorAll('.ytcf-list .ytcf-body').map((n) => n.textContent),
    ['first msg', 'second msg']
  )

  // Disabling chatEnabled stops all interval timers and clears ytcf-has-targets, and re-enabling restores them
  assert.ok(cTimers.count() > 0)
  cExtCfg = { ...cExtCfg, chatEnabled: false }
  for (const fn of cCfgListeners) fn(cExtCfg)
  assert.equal(cTimers.count(), 0)
  assert.equal(scroller.classList.contains('ytcf-has-targets'), false)
  cExtCfg = { ...cExtCfg, chatEnabled: true }
  for (const fn of cCfgListeners) fn(cExtCfg)
  assert.ok(cTimers.count() > 0)

  // 13b. live-clock: config cached across ticks, background interval sleeps, and visibilitychange syncs
  curHtml = new El('html')
  const lcHead = curHtml.appendChild(new El('head'))
  const lcBody = curHtml.appendChild(new El('body'))
  const bottom = lcBody.appendChild(new El('div'))
  bottom.className = 'ytp-chrome-bottom'
  bottom.appendChild(new El('div')).className = 'ytp-time-contents'
  bottom.appendChild(new El('div')).className = 'ytp-time-wrapper'
  const pb = bottom.appendChild(new El('div'))
  pb.className = 'ytp-progress-bar'
  pb.setAttribute('aria-valuenow', '10')
  const mf = lcBody.appendChild(new El('div'))
  mf.id = 'microformat'
  const mfScript = mf.appendChild(new El('script'))
  mfScript.textContent = JSON.stringify({
    embedUrl: 'https://www.youtube.com/embed/vid13b',
    publication: { startDate: new Date(2022, 9, 31, 6, 37, 0).toISOString(), endDate: new Date(2022, 9, 31, 7, 37, 0).toISOString() },
  })
  let pbQueryCalls = 0
  let clockCfgCalls = 0
  let pbObsCb = null
  const lcDocListeners = new Map()
  const lcTimers = createFakeTimers()
  const lcDoc = {
    hidden: false,
    head: lcHead,
    body: lcBody,
    documentElement: curHtml,
    createElement: (t) => new El(t),
    querySelector: (s) => { if (s === '.ytp-chrome-bottom .ytp-progress-bar') pbQueryCalls++; return curHtml.querySelector(s) },
    querySelectorAll: (s) => curHtml.querySelectorAll(s),
    addEventListener: (t, fn) => { if (!lcDocListeners.has(t)) lcDocListeners.set(t, []); lcDocListeners.get(t).push(fn) },
    removeEventListener: (t, fn) => { if (lcDocListeners.has(t)) lcDocListeners.set(t, lcDocListeners.get(t).filter((f) => f !== fn)) },
  }
  docRef = lcDoc
  const lcWin = {
    document: lcDoc,
    location: { href: 'https://www.youtube.com/watch?v=vid13b', origin: 'https://www.youtube.com', pathname: '/watch' },
    MutationObserver: class {
      constructor(cb) { this._cb = cb }
      observe(target) { if (target === pb) pbObsCb = this._cb }
      disconnect() {}
    },
    URL,
    Intl,
    Date,
    setTimeout: lcTimers.setTimeout,
    clearTimeout: lcTimers.clearTimeout,
    setInterval: lcTimers.setInterval,
    clearInterval: lcTimers.clearInterval,
    __youtubeTweaksExt: {
      getConfig: () => { clockCfgCalls++; return { ...configApi.DEFAULT_EXT_CONFIG } },
      onConfigChange: () => () => {},
    },
  }
  lcWin.window = lcWin
  runScript('content/live-clock.js', lcWin)
  await flushMicrotasks()

  const cfgCallsAfterBoot = clockCfgCalls
  for (let i = 11; i <= 15; i++) {
    pb.setAttribute('aria-valuenow', String(i))
    pbObsCb?.()
  }
  assert.equal(clockCfgCalls, cfgCallsAfterBoot)

  lcDoc.hidden = true
  const pbQueriesBeforeHidden = pbQueryCalls
  for (let i = 0; i < 4; i++) lcTimers.runAll()
  assert.equal(pbQueryCalls, pbQueriesBeforeHidden)

  pb.setAttribute('aria-valuenow', '25')
  lcDoc.hidden = false
  for (const fn of lcDocListeners.get('visibilitychange') || []) fn()
  assert.equal(curHtml.querySelector('#yt-live-clock-absolute')?.textContent, '(2022/10/31 06:37:25)')

  // 13c. player-tweaks: Shorts capture scroll ignores inner #anchored-panel scroll; Watch cleanup terminates idle Worker
  curHtml = new El('html')
  const psHead = curHtml.appendChild(new El('head'))
  const psBody = curHtml.appendChild(new El('body'))
  const shortsRoot = psBody.appendChild(new El('ytd-shorts'))
  const anchoredPanel = shortsRoot.appendChild(new El('div'))
  anchoredPanel.id = 'anchored-panel'
  const commentScroller = anchoredPanel.appendChild(new El('div'))
  let shortsRootLookups = 0
  const psDocListeners = new Map()
  const psTimers = createFakeTimers()
  const psDoc = {
    readyState: 'complete',
    visibilityState: 'visible',
    head: psHead,
    body: psBody,
    documentElement: curHtml,
    createElement: (t) => new El(t),
    createElementNS: (_ns, t) => new El(t),
    querySelector: (s) => { if (s === 'ytd-shorts') shortsRootLookups++; return curHtml.querySelector(s) },
    querySelectorAll: (s) => curHtml.querySelectorAll(s),
    addEventListener: (t, fn) => { if (!psDocListeners.has(t)) psDocListeners.set(t, []); psDocListeners.get(t).push(fn) },
    removeEventListener: () => {},
  }
  docRef = psDoc
  const psWin = {
    document: psDoc,
    location: { href: 'https://www.youtube.com/shorts/short13c', hostname: 'www.youtube.com', origin: 'https://www.youtube.com', pathname: '/shorts/short13c', search: '' },
    innerWidth: 1600,
    MutationObserver: class { observe() {} disconnect() {} },
    AbortController,
    Node: El,
    HTMLElement: El,
    JSON: { parse: JSON.parse },
    addEventListener: () => {},
    removeEventListener: () => {},
    requestAnimationFrame: (fn) => { fn(); return 1 },
    cancelAnimationFrame: () => {},
    setTimeout: psTimers.setTimeout,
    clearTimeout: psTimers.clearTimeout,
    setInterval: psTimers.setInterval,
    clearInterval: psTimers.clearInterval,
    console,
    Date,
    __youtubeTweaksExt: {
      getConfig: () => ({ ...configApi.DEFAULT_EXT_CONFIG }),
      onConfigChange: () => () => {},
    },
  }
  psWin.window = psWin
  psWin.globalThis = psWin
  runScript('content/player-tweaks.js', psWin)
  await flushMicrotasks()

  const lookupsBeforePanelScroll = shortsRootLookups
  for (let i = 0; i < 10; i++) {
    for (const fn of psDocListeners.get('scroll') || []) fn({ target: commentScroller })
  }
  assert.equal(shortsRootLookups, lookupsBeforePanelScroll)

  // Leaving /watch immediately terminates idle screenshot Worker
  curHtml = new El('html')
  const wHead = curHtml.appendChild(new El('head'))
  const wBody = curHtml.appendChild(new El('body'))
  const wMp = wBody.appendChild(new El('div'))
  wMp.id = 'movie_player'
  const wCont = wMp.appendChild(new El('div'))
  wCont.className = 'html5-video-container'
  wCont.appendChild(new El('video'))
  const wRight = wMp.appendChild(new El('div'))
  wRight.className = 'ytp-right-controls'
  wRight.appendChild(new El('button')).className = 'ytp-size-button'
  wMp.appendChild(new El('div')).className = 'ytp-progress-bar'
  let wCreated = 0
  let wTerminated = 0
  const wTimers = createFakeTimers()
  const wDocListeners = new Map()
  class LeaveWorkerMock {
    constructor() { wCreated++; this._listeners = new Map() }
    addEventListener(t, fn) { if (!this._listeners.has(t)) this._listeners.set(t, []); this._listeners.get(t).push(fn) }
    postMessage({ id }) { queueMicrotask(() => { for (const fn of this._listeners.get('message') || []) fn({ data: { id, blob: new Blob() } }) }) }
    terminate() { wTerminated++ }
  }
  const wDoc = {
    readyState: 'complete',
    head: wHead,
    body: wBody,
    documentElement: curHtml,
    title: 'Leave Watch - YouTube',
    createElement: (t) => new El(t),
    createElementNS: (_ns, t) => new El(t),
    querySelector: (s) => curHtml.querySelector(s),
    querySelectorAll: (s) => curHtml.querySelectorAll(s),
    addEventListener: (t, fn) => { if (!wDocListeners.has(t)) wDocListeners.set(t, []); wDocListeners.get(t).push(fn) },
    removeEventListener: () => {},
  }
  docRef = wDoc
  const wLoc = { href: 'https://www.youtube.com/watch?v=leave13c', hostname: 'www.youtube.com', origin: 'https://www.youtube.com', pathname: '/watch' }
  const wWin = {
    document: wDoc,
    location: wLoc,
    MutationObserver: class { observe() {} disconnect() {} },
    AbortController,
    Node: El,
    HTMLElement: El,
    Worker: LeaveWorkerMock,
    OffscreenCanvas: function () {},
    createImageBitmap: async () => ({ close: () => {} }),
    URL: class extends URL { static createObjectURL() { return 'blob:https://www.youtube.com/w13' } static revokeObjectURL() {} },
    JSON: { parse: JSON.parse },
    Blob: class {},
    addEventListener: () => {},
    removeEventListener: () => {},
    requestAnimationFrame: (fn) => { fn(); return 1 },
    cancelAnimationFrame: () => {},
    setTimeout: wTimers.setTimeout,
    clearTimeout: wTimers.clearTimeout,
    setInterval: wTimers.setInterval,
    clearInterval: wTimers.clearInterval,
    console,
    Date,
    __youtubeTweaksExt: {
      getConfig: () => ({ ...configApi.DEFAULT_EXT_CONFIG }),
      onConfigChange: () => () => {},
      prepareScreenshotDownload: async () => ({ ok: true }),
    },
  }
  wWin.window = wWin
  wWin.globalThis = wWin
  runScript('content/player-tweaks.js', wWin)
  await flushMicrotasks()

  wMp.querySelector('button.ytp-photo-button').dispatchEvent({ type: 'click' })
  await flushMicrotasks()
  assert.equal(wCreated, 1)
  assert.equal(wTerminated, 0)

  wLoc.pathname = '/'
  wLoc.href = 'https://www.youtube.com/'
  for (const fn of wDocListeners.get('yt-navigate-finish') || []) fn()
  await flushMicrotasks()
  assert.equal(wTerminated, 1)
})

// =========================================================================
// 14. Performance regression tests (v1.0.8)
// =========================================================================
test('v1.0.8 performance regression: frozen config reuse, Music hover/timeupdate throttling, chat readMessage fast path, and targeted layout observers', async () => {
  // 14a. main-runtime getConfig() returns the same frozen reference until SYNC_STATE changes config
  const rtChrome = createChromeMock({
    syncInitial: { [configApi.STORAGE_KEYS.extConfig]: { ...configApi.DEFAULT_EXT_CONFIG } },
  })
  const rtHarness = createDualWorldHarness({ chrome: rtChrome })
  await flushMicrotasks()
  const cfgA = rtHarness.mainWin.__youtubeTweaksExt.getConfig()
  const cfgB = rtHarness.mainWin.__youtubeTweaksExt.getConfig()
  assert.equal(Object.isFrozen(cfgA), true)
  assert.equal(cfgA, cfgB)
  rtChrome.storage.sync.set({
    [configApi.STORAGE_KEYS.extConfig]: { ...configApi.DEFAULT_EXT_CONFIG, liveClockFormat: 5 },
  })
  await flushMicrotasks()
  const cfgC = rtHarness.mainWin.__youtubeTweaksExt.getConfig()
  assert.equal(cfgC.liveClockFormat, 5)
  assert.notEqual(cfgC, cfgA)
  assert.equal(Object.isFrozen(cfgC), true)

  class El {
    constructor(tag = 'div') {
      this.tagName = tag
      this.nodeType = 1
      this.children = []
      this.attrs = new Map()
      this.dataset = {}
      this.style = { setProperty: () => {}, removeProperty: () => {} }
      this.listeners = new Map()
      this.hidden = false
      this.checked = false
      this.indeterminate = false
      this.value = ''
      this.scrollTop = 0
      this.scrollHeight = 200
      this.clientHeight = 100
      this.textContent = ''
      this._textContent = ''
      this.className = ''
      this.paused = false
      this.volume = 0.5
    }
    get isConnected() {
      let cur = this
      while (cur) {
        if (cur === docRef || cur === curHtml) return true
        cur = cur.parentElement
      }
      return false
    }
    get textContent() { return (this._textContent || '') + this.children.map((c) => c.textContent).join('') }
    set textContent(v) { this._textContent = String(v); this.replaceChildren() }
    get firstChild() { return this.children[0] || null }
    get childNodes() { return [...(this._textContent ? [{ nodeType: 3, textContent: this._textContent }] : []), ...this.children] }
    get attributes() {
      const m = new Map(this.attrs)
      if (this.className) m.set('class', this.className)
      return [...m].map(([name, value]) => ({ name, value }))
    }
    get classList() {
      const self = this
      const set = () => new Set((self.className || '').split(/\s+/).filter(Boolean))
      const commit = (s) => { self.className = [...s].join(' ') }
      return {
        contains: (n) => set().has(n),
        add: (...names) => { const s = set(); for (const n of names) s.add(n); commit(s) },
        remove: (...names) => { const s = set(); for (const n of names) s.delete(n); commit(s) },
        toggle: (n, force) => { const s = set(); const next = force === undefined ? !s.has(n) : !!force; if (next) s.add(n); else s.delete(n); commit(s); return next },
      }
    }
    appendChild(c) { c.remove?.(); c.parentElement = this; this.children.push(c); return c }
    append(...nodes) { for (const n of nodes) this.appendChild(n) }
    insertAdjacentElement(pos, el) {
      if (!this.parentElement) return el
      const sibs = this.parentElement.children
      const idx = sibs.indexOf(this)
      if (pos === 'afterend' && idx >= 0) { el.remove?.(); el.parentElement = this.parentElement; sibs.splice(idx + 1, 0, el) }
      else if (pos === 'beforebegin' && idx >= 0) { el.remove?.(); el.parentElement = this.parentElement; sibs.splice(idx, 0, el) }
      return el
    }
    remove() { if (this.parentElement) { this.parentElement.children = this.parentElement.children.filter((x) => x !== this); this.parentElement = null } }
    replaceChildren() { for (const c of [...this.children]) c.remove?.(); this.children.length = 0 }
    setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'class') this.className = String(v); if (k === 'id') this.id = String(v); if (k === 'hidden') this.hidden = true }
    getAttribute(k) { return this.attrs.get(k) || null }
    removeAttribute(k) { this.attrs.delete(k); if (k === 'hidden') this.hidden = false }
    hasAttribute(k) { return this.attrs.has(k) }
    addEventListener(t, fn) { if (!this.listeners.has(t)) this.listeners.set(t, []); this.listeners.get(t).push(fn) }
    removeEventListener(t, fn) { if (this.listeners.has(t)) this.listeners.set(t, this.listeners.get(t).filter((f) => f !== fn)) }
    dispatchEvent(e) { for (const fn of this.listeners.get(e.type) || []) fn(e) }
    cloneNode(deep = false) {
      const c = new El(this.tagName)
      for (const [k, v] of this.attrs) c.setAttribute(k, v)
      c._textContent = this._textContent
      if (deep) for (const ch of this.children) c.appendChild(ch.cloneNode(true))
      return c
    }
    contains(t) { return Boolean(t && (t === this || this.children.some((c) => c === t || c.contains?.(t)))) }
    click() {}
    matches(sel) {
      const matchAtom = (el, p) => {
        if (!el || el.nodeType !== 1) return false
        if (!p || p === '*') return true
        const attr = p.match(/^\[([^=\]^]+)(\^?)=(?:"([^"]*)")?\]$/)
        if (attr) return attr[3] === undefined ? el.attrs.has(attr[1]) : (attr[2] === '^' ? String(el.getAttribute(attr[1]) || '').startsWith(attr[3]) : el.getAttribute(attr[1]) === attr[3])
        const tagAttr = p.match(/^([a-z0-9-]+)\[([^=\]^]+)(\^?)=(?:"([^"]*)")?\]$/i)
        if (tagAttr) return el.tagName === tagAttr[1].toLowerCase() && (tagAttr[4] === undefined ? el.attrs.has(tagAttr[2]) : (tagAttr[3] === '^' ? String(el.getAttribute(tagAttr[2]) || '').startsWith(tagAttr[4]) : el.getAttribute(tagAttr[2]) === tagAttr[4]))
        if (p.startsWith('#')) return el.id === p.slice(1) || el.getAttribute('id') === p.slice(1)
        if (p.startsWith('.')) return (el.className || '').split(/\s+/).includes(p.slice(1))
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

  // 14b. YouTube Music pointerover fast-skip and timeupdate 2s throttle
  let docRef = null
  let curHtml = new El('html')
  const mHead = curHtml.appendChild(new El('head'))
  const mBody = curHtml.appendChild(new El('body'))
  const mMp = mBody.appendChild(new El('div'))
  mMp.id = 'movie_player'
  let musicVol = 35
  let musicGetVolCalls = 0
  mMp.getVolume = () => { musicGetVolCalls++; return musicVol }
  mMp.setVolume = (v) => { musicVol = Number(v); mVid.volume = Number(v) / 100 }
  const mVid = mMp.appendChild(new El('video'))
  const nonVolEl = mBody.appendChild(new El('div'))
  let composedPathCalls = 0
  let nonVolClosestCalls = 0
  nonVolEl.closest = () => { nonVolClosestCalls++; return null }

  let fakeNow = 10000
  class MockDate extends Date { static now() { return fakeNow } }
  const mDocListeners = new Map()
  const mTimers = createFakeTimers()
  const mWin = {
    document: {
      readyState: 'complete',
      head: mHead,
      body: mBody,
      documentElement: curHtml,
      createElement: (t) => new El(t),
      querySelector: (s) => curHtml.querySelector(s),
      querySelectorAll: (s) => curHtml.querySelectorAll(s),
      addEventListener: (t, fn) => { if (!mDocListeners.has(t)) mDocListeners.set(t, []); mDocListeners.get(t).push(fn) },
      removeEventListener: () => {},
    },
    location: { href: 'https://music.youtube.com/', hostname: 'music.youtube.com', origin: 'https://music.youtube.com', pathname: '/' },
    MutationObserver: class { observe() {} disconnect() {} },
    AbortController,
    Node: El,
    HTMLElement: El,
    addEventListener: () => {},
    removeEventListener: () => {},
    __youtubeTweaksExt: {
      getConfig: () => ({ ...configApi.DEFAULT_EXT_CONFIG }),
      getMusicVolume: () => ({ volume: 35, muted: false }),
      onConfigChange: () => () => {},
      onStorageSync: () => () => {},
    },
  }
  docRef = mWin.document
  mWin.window = mWin
  mWin.globalThis = mWin
  runScript('content/player-tweaks.js', {
    ...mWin,
    console,
    Date: MockDate,
    setTimeout: mTimers.setTimeout,
    clearTimeout: mTimers.clearTimeout,
    setInterval: mTimers.setInterval,
    clearInterval: mTimers.clearInterval,
  })
  for (let i = 0; i < 10; i++) {
    for (const fn of mDocListeners.get('pointerover') || []) {
      fn({ type: 'pointerover', target: nonVolEl, composedPath: () => { composedPathCalls++; return [nonVolEl] } })
    }
  }
  assert.equal(composedPathCalls, 0)
  assert.equal(nonVolClosestCalls, 1)

  // Shadow DOM host retargeting must NOT cache lastSkippedHoverTarget on host, so subsequent hover over shadow-root slider syncs
  const shadowHost = mBody.appendChild(new El('ytmusic-player-bar'))
  shadowHost.shadowRoot = {}
  const shadowPlayBtn = shadowHost.appendChild(new El('button'))
  const shadowVolWrap = shadowHost.appendChild(new El('div'))
  shadowVolWrap.className = 'ytMusicMiniPlayerVolumeWrapper'
  const shadowWizSlider = shadowVolWrap.appendChild(new El('input'))
  shadowWizSlider.setAttribute('type', 'range')
  shadowWizSlider.value = '50'
  for (const fn of mDocListeners.get('pointerover') || []) {
    fn({ type: 'pointerover', target: shadowHost, composedPath: () => [shadowPlayBtn, shadowHost] })
    fn({ type: 'pointerover', target: shadowHost, composedPath: () => [shadowWizSlider, shadowVolWrap, shadowHost] })
  }
  assert.equal(shadowWizSlider.value, '35')

  const fireTimeupdate = () => {
    for (const fn of mDocListeners.get('timeupdate') || []) fn({ type: 'timeupdate', target: mVid })
  }
  fireTimeupdate() // forcedTick 1
  fireTimeupdate() // forcedTick 2
  const getVolAfterWarmup = musicGetVolCalls
  fireTimeupdate() // first steady check sets lastMusicTimeupdateCheckAt = 10000
  const getVolAfterCheck1 = musicGetVolCalls
  assert.ok(getVolAfterCheck1 > getVolAfterWarmup)
  fakeNow = 10500
  fireTimeupdate()
  fakeNow = 11500
  fireTimeupdate()
  assert.equal(musicGetVolCalls, getVolAfterCheck1) // throttled within 2000ms
  fakeNow = 12500
  fireTimeupdate()
  assert.ok(musicGetVolCalls > getVolAfterCheck1) // resumes after >= 2000ms

  // 14c. chat-tweaks captureLine avoids duplicate #author-name query and skips support-renderer matches() for ordinary messages
  curHtml = new El('html')
  const chHead = curHtml.appendChild(new El('head'))
  const chBody = curHtml.appendChild(new El('body'))
  const chApp = chBody.appendChild(new El('yt-live-chat-app'))
  const chRenderer = chApp.appendChild(new El('yt-live-chat-renderer'))
  const chHeader = chRenderer.appendChild(new El('yt-live-chat-header-renderer'))
  const chActions = chHeader.appendChild(new El('div'))
  chActions.appendChild(new El('div')).id = 'live-chat-header-context-menu'
  chActions.appendChild(new El('div')).id = 'close-button'
  const chList = chRenderer.appendChild(new El('yt-live-chat-item-list-renderer'))
  const chScroller = chList.appendChild(new El('div')); chScroller.id = 'item-scroller'
  const chItems = chScroller.appendChild(new El('div')); chItems.id = 'items'
  chList.appendChild(new El('div')).id = 'show-more'

  const plainMsg = chItems.appendChild(new El('yt-live-chat-text-message-renderer'))
  plainMsg.id = 'plain-14c'
  const pAuth = plainMsg.appendChild(new El('span')); pAuth.id = 'author-name'; pAuth.textContent = '@plain14c'
  const pBody = plainMsg.appendChild(new El('span')); pBody.id = 'message'; pBody.textContent = 'hello'
  let authorQueries = 0
  let paidMatchesCalls = 0
  const origQuerySel = plainMsg.querySelector.bind(plainMsg)
  plainMsg.querySelector = (sel) => {
    if (String(sel).includes('#author-name')) authorQueries++
    return origQuerySel(sel)
  }
  const origMatches = plainMsg.matches.bind(plainMsg)
  plainMsg.matches = (sel) => {
    if (
      sel === 'yt-live-chat-paid-message-renderer' ||
      sel === 'yt-live-chat-paid-sticker-renderer' ||
      sel === 'yt-gift-message-view-model'
    ) {
      paidMatchesCalls++
    }
    return origMatches(sel)
  }

  const chTimers = createFakeTimers()
  const chDoc = {
    readyState: 'complete',
    hidden: false,
    head: chHead,
    body: chBody,
    documentElement: curHtml,
    createElement: (t) => new El(t),
    createElementNS: (_ns, t) => new El(t),
    createTextNode: (t) => ({ nodeType: 3, textContent: t, remove: () => {} }),
    querySelector: (s) => curHtml.querySelector(s),
    querySelectorAll: (s) => curHtml.querySelectorAll(s),
    addEventListener: () => {},
  }
  docRef = chDoc
  const chWin = {
    document: chDoc,
    location: { href: 'https://www.youtube.com/live_chat?v=perf14c', origin: 'https://www.youtube.com', pathname: '/live_chat', search: '?v=perf14c' },
    localStorage: { getItem: () => null, setItem: () => {} },
    MutationObserver: class { observe() {} disconnect() {} },
    AbortController,
    HTMLElement: El,
    Node: El,
    URL,
    getComputedStyle: () => ({ color: '#ffffff', display: 'none', visibility: 'hidden' }),
    getSelection: () => null,
    addEventListener: () => {},
    performance: { now: () => 1000 },
    setTimeout: chTimers.setTimeout,
    clearTimeout: chTimers.clearTimeout,
    setInterval: chTimers.setInterval,
    clearInterval: chTimers.clearInterval,
    requestAnimationFrame: (fn) => { fn(); return 1 },
    cancelAnimationFrame: () => {},
    console,
    Date,
    __youtubeTweaksExt: {
      getConfig: () => ({ ...configApi.DEFAULT_EXT_CONFIG }),
      getSyncedData: () => ({
        chatSettings: { ...configApi.DEFAULT_CHAT_SETTINGS },
        supportFilter: { ...configApi.DEFAULT_SUPPORT_FILTER, colors: { ...configApi.DEFAULT_SUPPORT_FILTER.colors } },
        targetProfiles: {},
        hydrated: true,
      }),
      onConfigChange: () => () => {},
      onStorageSync: () => () => {},
      saveChatSettings: () => {},
      saveSupportFilter: () => {},
      saveTargetProfiles: () => {},
    },
  }
  chWin.window = chWin
  chWin.globalThis = chWin
  runScript('content/chat-tweaks.js', chWin)
  await flushMicrotasks()
  assert.equal(authorQueries, 1)
  assert.equal(paidMatchesCalls, 0)

  // 14d. live-layout uses direct non-subtree observers and skips redundant document queries while connected
  curHtml = new El('html')
  curHtml.appendChild(new El('head'))
  const lBody = curHtml.appendChild(new El('body'))
  const flexy = lBody.appendChild(new El('ytd-watch-flexy'))
  flexy.theater = true
  const chatEl = flexy.appendChild(new El('div')); chatEl.id = 'chat'
  const lMp = lBody.appendChild(new El('div')); lMp.id = 'movie_player'
  lMp.appendChild(new El('video'))
  lMp.appendChild(new El('button')).className = 'ytp-size-button'
  let docQueryCount = 0
  const obsRecords = []
  let lRafId = 1
  const lTimers = createFakeTimers()
  const lDoc = {
    hidden: false,
    head: curHtml.children[0],
    body: lBody,
    documentElement: curHtml,
    fullscreenElement: null,
    querySelector: (s) => { docQueryCount++; return curHtml.querySelector(s) },
    createElement: (t) => new El(t),
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  docRef = lDoc
  const lWin = {
    document: lDoc,
    location: { pathname: '/watch' },
    innerWidth: 1600,
    innerHeight: 900,
    scrollY: 0,
    scrollTo: () => {},
    screen: { availWidth: 1920 },
    getComputedStyle: () => ({ display: 'none', visibility: 'hidden' }),
    MutationObserver: class {
      observe(target, opts) { obsRecords.push({ target, opts }) }
      disconnect() {}
    },
    Event: class { constructor(t) { this.type = t } },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => {},
    requestAnimationFrame: (fn) => { const id = lRafId++; queueMicrotask(fn); return id },
    cancelAnimationFrame: () => {},
    setTimeout: lTimers.setTimeout,
    clearTimeout: lTimers.clearTimeout,
    setInterval: lTimers.setInterval,
    clearInterval: lTimers.clearInterval,
    __youtubeTweaksExt: {
      getConfig: () => ({ ...configApi.DEFAULT_EXT_CONFIG }),
      onConfigChange: () => () => {},
    },
  }
  lWin.window = lWin
  runScript('content/live-layout.js', lWin)
  await flushMicrotasks()

  assert.equal(obsRecords.every((r) => !r.opts.subtree), true)
  assert.ok(obsRecords.some((r) => r.target === flexy && r.opts.attributeFilter?.includes('theater')))
  assert.ok(obsRecords.some((r) => r.target === chatEl && r.opts.attributeFilter?.includes('collapsed')))
  const queriesAfterBoot = docQueryCount
  for (let i = 0; i < 4; i++) {
    lTimers.runAll()
    await flushMicrotasks()
  }
  assert.equal(docQueryCount, queriesAfterBoot)
})
