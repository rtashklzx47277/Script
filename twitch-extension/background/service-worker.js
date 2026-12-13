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

  const isValidTwitchSender = (sender) => {
    const extId = typeof chrome !== 'undefined' ? chrome.runtime?.id : ''
    if (extId && sender?.id !== extId) return false
    const senderUrl = String(sender?.url || sender?.tab?.url || '')
    return senderUrl.startsWith('https://www.twitch.tv/')
  }

  const handleWatchStatusUpdate = async (message, sender) => {
    const tabId = sender?.tab?.id
    if (typeof tabId !== 'number') return { ok: true }
    const count = Math.min(999, Math.max(0, Math.floor(Number(message?.onlineCount) || 0)))
    try {
      await chrome.action.setBadgeText({ tabId, text: count > 0 ? String(count) : '' })
      if (count > 0) {
        await chrome.action.setBadgeBackgroundColor({ tabId, color: '#16a34a' })
      }
    } catch (_) {}
    return { ok: true }
  }

  const handleMessage = (message, sender, sendResponse) => {
    if (!isValidTwitchSender(sender)) return false
    const type = message?.type
    if (type !== 'PREPARE_SCREENSHOT_DOWNLOAD' && type !== 'WATCH_STATUS_UPDATE') {
      return false
    }

    ;(async () => {
      try {
        if (type === 'PREPARE_SCREENSHOT_DOWNLOAD') {
          sendResponse(await handlePrepareScreenshot(message))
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
    if (!url.startsWith('blob:https://www.twitch.tv/')) {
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

  if (typeof chrome !== 'undefined' && chrome.runtime) {
    chrome.runtime.onInstalled?.addListener(handleInstalled)
    chrome.runtime.onMessage?.addListener(handleMessage)
    chrome.downloads?.onDeterminingFilename?.addListener(handleDeterminingFilename)
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      handleInstalled,
      handleMessage,
      handleDeterminingFilename,
      prunePendingScreenshots,
    }
  }
})()
