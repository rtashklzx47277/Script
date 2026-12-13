;(() => {
  'use strict'

  if (!globalThis.__TWITCH_TWEAKS_CONFIG__ && typeof importScripts === 'function') {
    importScripts('../shared/config.js')
  }

  const configApi = globalThis.__TWITCH_TWEAKS_CONFIG__
  if (!configApi) {
    throw new Error('[Twitch Tweaks] shared/config.js failed to load in service worker')
  }

  const {
    STORAGE_KEYS,
    SESSION_KEYS,
    DEFAULT_EXT_CONFIG,
    sanitizeSubfolder,
    sanitizeFilename,
  } = configApi

  const PENDING_SCREENSHOT_TTL_MS = 60 * 1000
  const MAX_PENDING_SCREENSHOTS = 20
  const WATCH_NOTIFICATION_TTL_MS = 60 * 60 * 1000
  const MAX_WATCH_NOTIFICATIONS = 50

  const prunePendingScreenshots = (list, now = Date.now()) => {
    if (!Array.isArray(list)) return []
    return list
      .filter(
        (entry) =>
          entry &&
          typeof entry.filename === 'string' &&
          typeof entry.subfolder === 'string' &&
          Number.isFinite(entry.expiresAt) &&
          entry.expiresAt > now
      )
      .slice(-MAX_PENDING_SCREENSHOTS)
  }

  const pruneWatchNotifications = (map, now = Date.now()) => {
    const entries =
      map && typeof map === 'object' && !Array.isArray(map) ? Object.entries(map) : []
    const fresh = entries
      .filter(([, value]) => {
        if (!value || typeof value !== 'object') return false
        return Number.isFinite(value.createdAt) && now - value.createdAt < WATCH_NOTIFICATION_TTL_MS
      })
      .sort((a, b) => a[1].createdAt - b[1].createdAt)
      .slice(-MAX_WATCH_NOTIFICATIONS)
    return Object.fromEntries(fresh)
  }

  const handleInstalled = async () => {
    try {
      const [syncStored, localStored] = await Promise.all([
        chrome.storage.sync.get([STORAGE_KEYS.extConfig]),
        chrome.storage.local.get([STORAGE_KEYS.extConfigFallback]),
      ])
      if (
        syncStored?.[STORAGE_KEYS.extConfig] === undefined &&
        localStored?.[STORAGE_KEYS.extConfigFallback] === undefined
      ) {
        try {
          await chrome.storage.sync.set({ [STORAGE_KEYS.extConfig]: { ...DEFAULT_EXT_CONFIG } })
        } catch (_) {
          await chrome.storage.local.set({ [STORAGE_KEYS.extConfigFallback]: { ...DEFAULT_EXT_CONFIG } })
        }
      }
    } catch (error) {
      console.warn('[Twitch Tweaks] onInstalled init failed:', error)
    }
  }

  const handlePrepareScreenshot = async (message) => {
    const filename = sanitizeFilename(message?.filename || '')
    const subfolder = sanitizeSubfolder(message?.subfolder, '')
    if (!filename || !subfolder) {
      return { ok: false, error: 'Invalid filename or subfolder' }
    }
    const now = Date.now()
    const current = await chrome.storage.session.get([SESSION_KEYS.pendingScreenshots])
    const next = prunePendingScreenshots(current?.[SESSION_KEYS.pendingScreenshots], now)
    next.push({
      filename,
      subfolder,
      expiresAt: now + PENDING_SCREENSHOT_TTL_MS,
    })
    await chrome.storage.session.set({
      [SESSION_KEYS.pendingScreenshots]: next.slice(-MAX_PENDING_SCREENSHOTS),
    })
    return { ok: true }
  }

  const handleShowWatchNotification = async (message, sender) => {
    const now = Date.now()
    const rawTag = typeof message?.tag === 'string' ? message.tag.trim().slice(0, 100) : ''
    const id = rawTag || `ttc-watch-${now}-${Math.random().toString(36).slice(2, 8)}`
    if (rawTag) {
      try {
        await chrome.notifications.clear(id)
      } catch (_) {}
    }

    const iconUrl = chrome.runtime.getURL('icons/icon-128.png')
    const title = String(message?.title || 'Twitch 監控上線').slice(0, 120)
    const body = String(message?.message || '').slice(0, 500)

    await chrome.notifications.create(id, {
      type: 'basic',
      iconUrl,
      title,
      message: body,
      priority: 1,
    })

    const current = await chrome.storage.session.get([SESSION_KEYS.watchNotifications])
    const nextMap = pruneWatchNotifications(current?.[SESSION_KEYS.watchNotifications], now)
    nextMap[id] = {
      tabId: typeof sender?.tab?.id === 'number' ? sender.tab.id : null,
      windowId: typeof sender?.tab?.windowId === 'number' ? sender.tab.windowId : null,
      createdAt: now,
    }
    await chrome.storage.session.set({
      [SESSION_KEYS.watchNotifications]: pruneWatchNotifications(nextMap, now),
    })
    return { ok: true, id }
  }

  const handleTestNotification = async () => {
    const id = `twt-test-${Date.now()}`
    const iconUrl = chrome.runtime.getURL('icons/icon-128.png')
    await chrome.notifications.create(id, {
      type: 'basic',
      iconUrl,
      title: 'Twitch Tweaks 通知測試',
      message: '擴充功能桌面通知運作正常。',
      priority: 1,
    })
    return { ok: true, id }
  }

  const handleWatchStatusUpdate = async (message, sender) => {
    const tabId = sender?.tab?.id
    if (typeof tabId !== 'number') return { ok: true }
    const count = Math.max(0, Math.floor(Number(message?.onlineCount) || 0))
    try {
      await chrome.action.setBadgeText({ tabId, text: count > 0 ? String(count) : '' })
      if (count > 0) {
        await chrome.action.setBadgeBackgroundColor({ tabId, color: '#16a34a' })
      }
    } catch (_) {}
    return { ok: true }
  }

  const handleMessage = (message, sender, sendResponse) => {
    const type = message?.type
    if (
      type !== 'PREPARE_SCREENSHOT_DOWNLOAD' &&
      type !== 'SHOW_WATCH_NOTIFICATION' &&
      type !== 'TEST_NOTIFICATION' &&
      type !== 'WATCH_STATUS_UPDATE'
    ) {
      return false
    }

    ;(async () => {
      try {
        if (type === 'PREPARE_SCREENSHOT_DOWNLOAD') {
          sendResponse(await handlePrepareScreenshot(message))
          return
        }
        if (type === 'SHOW_WATCH_NOTIFICATION') {
          sendResponse(await handleShowWatchNotification(message, sender))
          return
        }
        if (type === 'TEST_NOTIFICATION') {
          sendResponse(await handleTestNotification())
          return
        }
        if (type === 'WATCH_STATUS_UPDATE') {
          sendResponse(await handleWatchStatusUpdate(message, sender))
        }
      } catch (error) {
        sendResponse({ ok: false, error: error?.message || 'Service worker error' })
      }
    })()

    return true
  }

  const handleDeterminingFilename = (item, suggest) => {
    const url = String(item?.url || item?.finalUrl || '')
    if (
      !url.startsWith('blob:https://www.twitch.tv/') &&
      !url.startsWith('blob:http://www.twitch.tv/')
    ) {
      return false
    }

    const rawBase = String(item?.filename || '').split(/[/\\]/).pop() || ''
    const hasPngExt = /\.png$/i.test(rawBase)
    if (!hasPngExt && item?.mime !== 'image/png') {
      return false
    }

    ;(async () => {
      try {
        const candidateName = hasPngExt ? rawBase : (rawBase ? `${rawBase}.png` : '')
        const safeBase = sanitizeFilename(candidateName)
        if (!safeBase) {
          suggest()
          return
        }
        const now = Date.now()
        const stored = await chrome.storage.session.get([SESSION_KEYS.pendingScreenshots])
        const fresh = prunePendingScreenshots(stored?.[SESSION_KEYS.pendingScreenshots], now)
        const targetLower = safeBase.toLowerCase()
        let matchIndex = -1
        for (let i = fresh.length - 1; i >= 0; i--) {
          if (fresh[i].filename.toLowerCase() === targetLower) {
            matchIndex = i
            break
          }
        }
        if (matchIndex === -1) {
          if (Array.isArray(stored?.[SESSION_KEYS.pendingScreenshots]) &&
              fresh.length !== stored[SESSION_KEYS.pendingScreenshots].length) {
            await chrome.storage.session.set({ [SESSION_KEYS.pendingScreenshots]: fresh })
          }
          suggest()
          return
        }
        const [matched] = fresh.splice(matchIndex, 1)
        await chrome.storage.session.set({ [SESSION_KEYS.pendingScreenshots]: fresh })
        const safeFolder = sanitizeSubfolder(matched.subfolder, '')
        if (!safeFolder) {
          suggest()
          return
        }
        suggest({
          filename: `${safeFolder}/${safeBase}`,
          conflictAction: 'uniquify',
        })
      } catch (_) {
        suggest()
      }
    })()

    return true
  }

  const handleNotificationClicked = async (notificationId) => {
    try {
      const current = await chrome.storage.session.get([SESSION_KEYS.watchNotifications])
      const map = pruneWatchNotifications(current?.[SESSION_KEYS.watchNotifications])
      const entry = map[notificationId]
      if (entry) {
        delete map[notificationId]
        await chrome.storage.session.set({ [SESSION_KEYS.watchNotifications]: map })
      }
      if (typeof entry?.windowId === 'number') {
        try {
          await chrome.windows.update(entry.windowId, { focused: true })
        } catch (_) {}
      }
      if (typeof entry?.tabId === 'number') {
        try {
          await chrome.tabs.update(entry.tabId, { active: true })
        } catch (_) {}
      }
      try {
        await chrome.notifications.clear(notificationId)
      } catch (_) {}
    } catch (_) {}
  }

  const handleNotificationClosed = async (notificationId) => {
    try {
      const current = await chrome.storage.session.get([SESSION_KEYS.watchNotifications])
      const map = pruneWatchNotifications(current?.[SESSION_KEYS.watchNotifications])
      if (notificationId in map) {
        delete map[notificationId]
        await chrome.storage.session.set({ [SESSION_KEYS.watchNotifications]: map })
      }
    } catch (_) {}
  }

  if (typeof chrome !== 'undefined' && chrome.runtime) {
    chrome.runtime.onInstalled?.addListener(handleInstalled)
    chrome.runtime.onMessage?.addListener(handleMessage)
    chrome.downloads?.onDeterminingFilename?.addListener(handleDeterminingFilename)
    chrome.notifications?.onClicked?.addListener(handleNotificationClicked)
    chrome.notifications?.onClosed?.addListener(handleNotificationClosed)
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      handleInstalled,
      handleMessage,
      handleDeterminingFilename,
      handleNotificationClicked,
      handleNotificationClosed,
      prunePendingScreenshots,
      pruneWatchNotifications,
    }
  }
})()
