;(() => {
  'use strict'

  const configApi = globalThis.__TWITCH_TWEAKS_CONFIG__
  if (!configApi) return

  const {
    STORAGE_KEYS,
    DEFAULT_EXT_CONFIG,
    DEFAULT_CHAT_SETTINGS,
    normalizeExtConfig,
    normalizeChatSettings,
    normalizePinnedStreamers,
    normalizeFavoriteEmotes,
    formatVodClockPreview,
  } = configApi

  const SAVE_DEBOUNCE_MS = 250

  const readSyncWithFallback = (syncData, localData, syncKey, fallbackKey) => {
    if (syncData && Object.prototype.hasOwnProperty.call(syncData, syncKey) && syncData[syncKey] !== undefined) {
      return syncData[syncKey]
    }
    if (localData && Object.prototype.hasOwnProperty.call(localData, fallbackKey) && localData[fallbackKey] !== undefined) {
      return localData[fallbackKey]
    }
    return undefined
  }

  const writeSyncWithFallback = async (syncKey, fallbackKey, value) => {
    try {
      await chrome.storage.sync.set({ [syncKey]: value })
      try {
        await chrome.storage.local.remove(fallbackKey)
      } catch (_) {}
      return 'sync'
    } catch (_) {
      await chrome.storage.local.set({ [fallbackKey]: value })
      try {
        await chrome.storage.sync.remove(syncKey)
      } catch (_) {}
      return 'local'
    }
  }

  const initPopup = (doc = document) => {
    const form = doc.getElementById('settings-form')
    if (!form) return null
    if (form.__twtPopupController) return Promise.resolve(form.__twtPopupController)
    if (form.__twtPopupInitPromise) return form.__twtPopupInitPromise

    const runInit = async () => {

    const versionBadge = doc.getElementById('ext-version')
    const syncBadge = doc.getElementById('sync-badge')
    const statusEl = doc.getElementById('status')
    const syncedSummaryEl = doc.getElementById('synced-summary')

    const playerEnabledEl = doc.getElementById('player-enabled')
    const playerOptionsEl = doc.getElementById('player-options')
    const hideClipExtensionsEl = doc.getElementById('hide-clip-extensions')
    const wheelVolumeEl = doc.getElementById('wheel-volume-enabled')
    const maxVolumeGainEl = doc.getElementById('max-volume-gain')
    const maxVolumeGainOutput = doc.getElementById('max-volume-gain-output')
    const screenshotEnabledEl = doc.getElementById('screenshot-enabled')
    const screenshotUseSubfolderEl = doc.getElementById('screenshot-use-subfolder')
    const screenshotSubfolderEl = doc.getElementById('screenshot-subfolder')
    const liveCatchupEnabledEl = doc.getElementById('live-catchup-enabled')
    const liveCatchupRateEl = doc.getElementById('live-catchup-rate')
    const liveCatchupRateOutput = doc.getElementById('live-catchup-rate-output')
    const liveCatchupTargetBufferEl = doc.getElementById('live-catchup-target-buffer')
    const liveCatchupTargetBufferOutput = doc.getElementById('live-catchup-target-buffer-output')
    const vodClockEnabledEl = doc.getElementById('vod-clock-enabled')
    const vodClockFormatEl = doc.getElementById('vod-clock-format')

    const chatEnabledEl = doc.getElementById('chat-enabled')
    const chatOptionsEl = doc.getElementById('chat-options')
    const watchSoundEl = doc.getElementById('watch-sound')
    const vodTimeOffsetEl = doc.getElementById('vod-time-offset')
    const vodTimeBroadcastEl = doc.getElementById('vod-time-broadcast')

    const resetBtn = doc.getElementById('reset-btn')

    let extConfig = normalizeExtConfig(DEFAULT_EXT_CONFIG)
    let chatSettings = normalizeChatSettings(DEFAULT_CHAT_SETTINGS)
    let pinnedCount = 0
    let favoriteEmoteCount = 0
    let extConfigSaveTimer = 0
    let statusTimer = 0

    const setStatus = (text) => {
      if (!statusEl) return
      clearTimeout(statusTimer)
      statusEl.textContent = text
      if (text) {
        statusTimer = setTimeout(() => {
          statusEl.textContent = ''
        }, 3000)
      }
    }

    const updateFormatLabels = () => {
      if (!vodClockFormatEl) return
      const sampleDate = new Date(2022, 9, 31, 6, 37, 10)
      for (const option of vodClockFormatEl.options || []) {
        const val = Number(option.value)
        if (val >= 1 && val <= 6) {
          option.textContent = `${val}: ${formatVodClockPreview(val, sampleDate)}`
        }
      }
    }

    const renderOutputs = () => {
      if (maxVolumeGainOutput && maxVolumeGainEl) {
        const gain = Number(maxVolumeGainEl.value)
        maxVolumeGainOutput.textContent = `${gain.toFixed(1)}×（${Math.round(gain * 100)}%）`
      }
      if (liveCatchupRateOutput && liveCatchupRateEl) {
        liveCatchupRateOutput.textContent = `${Number(liveCatchupRateEl.value).toFixed(2)}×`
      }
      if (liveCatchupTargetBufferOutput && liveCatchupTargetBufferEl) {
        liveCatchupTargetBufferOutput.textContent = `${Number(liveCatchupTargetBufferEl.value).toFixed(1)} s`
      }
    }

    const syncDisabledStates = () => {
      if (playerOptionsEl) playerOptionsEl.disabled = !extConfig.playerEnabled
      if (chatOptionsEl) chatOptionsEl.disabled = !extConfig.chatEnabled
      if (screenshotUseSubfolderEl) {
        screenshotUseSubfolderEl.disabled = !extConfig.playerEnabled || !extConfig.screenshotEnabled
      }
      if (screenshotSubfolderEl) {
        screenshotSubfolderEl.disabled =
          !extConfig.playerEnabled || !extConfig.screenshotEnabled || !extConfig.screenshotUseSubfolder
      }
    }

    const renderSummary = () => {
      if (!syncedSummaryEl) return
      const includeCount = chatSettings.users.length
      const excludeCount = chatSettings.excludedUsers.length
      const watchCount = chatSettings.watchUsers.length
      syncedSummaryEl.textContent =
        `已同步：包含 ${includeCount} · 排除 ${excludeCount} · 監控 ${watchCount} · 最愛貼圖 ${favoriteEmoteCount} · 釘選 ${pinnedCount}`
    }

    const renderAll = () => {
      if (playerEnabledEl) playerEnabledEl.checked = extConfig.playerEnabled
      if (hideClipExtensionsEl) hideClipExtensionsEl.checked = extConfig.hideClipAndExtensions
      if (wheelVolumeEl) wheelVolumeEl.checked = extConfig.wheelVolumeEnabled
      if (maxVolumeGainEl) maxVolumeGainEl.value = String(extConfig.maxVolumeGain)
      if (screenshotEnabledEl) screenshotEnabledEl.checked = extConfig.screenshotEnabled
      if (screenshotUseSubfolderEl) screenshotUseSubfolderEl.checked = extConfig.screenshotUseSubfolder
      if (screenshotSubfolderEl && doc.activeElement !== screenshotSubfolderEl) {
        screenshotSubfolderEl.value = extConfig.screenshotSubfolder
      }
      if (liveCatchupEnabledEl) liveCatchupEnabledEl.checked = extConfig.liveCatchupEnabled
      if (liveCatchupRateEl) liveCatchupRateEl.value = String(extConfig.liveCatchupRate)
      if (liveCatchupTargetBufferEl) {
        liveCatchupTargetBufferEl.value = String(extConfig.liveCatchupTargetBuffer)
      }
      if (vodClockEnabledEl) vodClockEnabledEl.checked = extConfig.vodClockEnabled
      if (vodClockFormatEl) vodClockFormatEl.value = String(extConfig.vodClockFormat)

      if (chatEnabledEl) chatEnabledEl.checked = extConfig.chatEnabled
      if (watchSoundEl) watchSoundEl.checked = chatSettings.watchSound
      if (vodTimeOffsetEl && vodTimeBroadcastEl) {
        vodTimeOffsetEl.checked = chatSettings.vodTimeMode !== 'broadcast'
        vodTimeBroadcastEl.checked = chatSettings.vodTimeMode === 'broadcast'
      }

      renderOutputs()
      syncDisabledStates()
      renderSummary()
    }

    const readExtConfigFromForm = () =>
      normalizeExtConfig({
        playerEnabled: playerEnabledEl?.checked,
        hideClipAndExtensions: hideClipExtensionsEl?.checked,
        wheelVolumeEnabled: wheelVolumeEl?.checked,
        maxVolumeGain: maxVolumeGainEl?.value,
        screenshotEnabled: screenshotEnabledEl?.checked,
        screenshotUseSubfolder: screenshotUseSubfolderEl?.checked,
        screenshotSubfolder: screenshotSubfolderEl?.value,
        liveCatchupEnabled: liveCatchupEnabledEl?.checked,
        liveCatchupRate: liveCatchupRateEl?.value,
        liveCatchupTargetBuffer: liveCatchupTargetBufferEl?.value,
        vodClockEnabled: vodClockEnabledEl?.checked,
        vodClockFormat: vodClockFormatEl?.value,
        chatEnabled: chatEnabledEl?.checked,
      })

    const persistExtConfig = async (nextConfig, msg = '已儲存設定。') => {
      extConfig = normalizeExtConfig(nextConfig)
      syncDisabledStates()
      try {
        await writeSyncWithFallback(
          STORAGE_KEYS.extConfig,
          STORAGE_KEYS.extConfigFallback,
          extConfig
        )
        setStatus(msg)
      } catch (_) {
        setStatus('儲存設定失敗。')
      }
    }

    const scheduleExtConfigSave = (nextConfig) => {
      extConfig = normalizeExtConfig(nextConfig)
      syncDisabledStates()
      clearTimeout(extConfigSaveTimer)
      extConfigSaveTimer = setTimeout(() => {
        extConfigSaveTimer = 0
        persistExtConfig(extConfig)
      }, SAVE_DEBOUNCE_MS)
    }

    const persistChatSettings = async (patch, msg = '已同步聊天室設定。') => {
      chatSettings = normalizeChatSettings({ ...chatSettings, ...patch })
      renderSummary()
      try {
        await writeSyncWithFallback(
          STORAGE_KEYS.chatSettings,
          STORAGE_KEYS.chatSettingsFallback,
          chatSettings
        )
        setStatus(msg)
      } catch (_) {
        setStatus('儲存聊天室設定失敗。')
      }
    }

    const loadAll = async () => {
      try {
        const manifest = chrome.runtime?.getManifest?.()
        if (versionBadge && manifest?.version) {
          versionBadge.textContent = `v${manifest.version}`
        }
      } catch (_) {}

      let syncData = {}
      let localData = {}
      try {
        syncData = await chrome.storage.sync.get([
          STORAGE_KEYS.extConfig,
          STORAGE_KEYS.chatSettings,
          STORAGE_KEYS.pinnedStreamers,
        ])
      } catch (_) {}
      try {
        localData = await chrome.storage.local.get([
          STORAGE_KEYS.extConfigFallback,
          STORAGE_KEYS.chatSettingsFallback,
          STORAGE_KEYS.pinnedStreamersFallback,
          STORAGE_KEYS.favoriteEmotes,
          STORAGE_KEYS.migrationMeta,
        ])
      } catch (_) {}

      const rawExtConfig = readSyncWithFallback(
        syncData,
        localData,
        STORAGE_KEYS.extConfig,
        STORAGE_KEYS.extConfigFallback
      )
      extConfig = normalizeExtConfig(rawExtConfig)
      const rawChat = readSyncWithFallback(
        syncData,
        localData,
        STORAGE_KEYS.chatSettings,
        STORAGE_KEYS.chatSettingsFallback
      )
      chatSettings = normalizeChatSettings(rawChat)
      const rawPinned = readSyncWithFallback(
        syncData,
        localData,
        STORAGE_KEYS.pinnedStreamers,
        STORAGE_KEYS.pinnedStreamersFallback
      )
      pinnedCount = normalizePinnedStreamers(rawPinned).length
      favoriteEmoteCount = normalizeFavoriteEmotes(localData?.[STORAGE_KEYS.favoriteEmotes]).length

      if (syncBadge) {
        const meta = localData?.[STORAGE_KEYS.migrationMeta]
        if (meta?.migratedFromLocalStorage) {
          syncBadge.textContent = '已自動遷移舊資料'
          syncBadge.hidden = false
        } else {
          syncBadge.textContent = '已同步'
          syncBadge.hidden = false
        }
      }

      updateFormatLabels()
      renderAll()
    }

    if (playerEnabledEl) playerEnabledEl.disabled = true
    if (chatEnabledEl) chatEnabledEl.disabled = true
    if (playerOptionsEl) playerOptionsEl.disabled = true
    if (chatOptionsEl) chatOptionsEl.disabled = true
    if (resetBtn) resetBtn.disabled = true

    await loadAll()

    if (playerEnabledEl) playerEnabledEl.disabled = false
    if (chatEnabledEl) chatEnabledEl.disabled = false
    if (resetBtn) resetBtn.disabled = false
    syncDisabledStates()

    for (const el of [
      playerEnabledEl,
      hideClipExtensionsEl,
      wheelVolumeEl,
      screenshotEnabledEl,
      screenshotUseSubfolderEl,
      liveCatchupEnabledEl,
      vodClockEnabledEl,
      vodClockFormatEl,
      chatEnabledEl,
    ]) {
      el?.addEventListener('change', () => {
        clearTimeout(extConfigSaveTimer)
        extConfigSaveTimer = 0
        persistExtConfig(readExtConfigFromForm())
      })
    }

    for (const slider of [maxVolumeGainEl, liveCatchupRateEl, liveCatchupTargetBufferEl]) {
      slider?.addEventListener('input', () => {
        renderOutputs()
        scheduleExtConfigSave(readExtConfigFromForm())
      })
      slider?.addEventListener('change', () => {
        clearTimeout(extConfigSaveTimer)
        extConfigSaveTimer = 0
        renderOutputs()
        persistExtConfig(readExtConfigFromForm())
      })
    }

    screenshotSubfolderEl?.addEventListener('input', () => {
      scheduleExtConfigSave(readExtConfigFromForm())
    })
    screenshotSubfolderEl?.addEventListener('blur', () => {
      clearTimeout(extConfigSaveTimer)
      extConfigSaveTimer = 0
      const next = readExtConfigFromForm()
      if (screenshotSubfolderEl.value !== next.screenshotSubfolder) {
        screenshotSubfolderEl.value = next.screenshotSubfolder
      }
      persistExtConfig(next)
    })

    watchSoundEl?.addEventListener('change', () => {
      persistChatSettings({ watchSound: watchSoundEl.checked })
    })
    for (const radio of [vodTimeOffsetEl, vodTimeBroadcastEl]) {
      radio?.addEventListener('change', () => {
        if (!radio.checked) return
        persistChatSettings({ vodTimeMode: radio.value })
      })
    }

    resetBtn?.addEventListener('click', async () => {
      clearTimeout(extConfigSaveTimer)
      extConfigSaveTimer = 0
      extConfig = normalizeExtConfig(DEFAULT_EXT_CONFIG)
      chatSettings = normalizeChatSettings({
        ...chatSettings,
        watchSound: DEFAULT_CHAT_SETTINGS.watchSound,
        vodTimeMode: DEFAULT_CHAT_SETTINGS.vodTimeMode,
      })
      renderAll()
      try {
        await Promise.all([
          writeSyncWithFallback(
            STORAGE_KEYS.extConfig,
            STORAGE_KEYS.extConfigFallback,
            extConfig
          ),
          writeSyncWithFallback(
            STORAGE_KEYS.chatSettings,
            STORAGE_KEYS.chatSettingsFallback,
            chatSettings
          ),
        ])
        setStatus('已恢復預設設定（已保留聊天室名單與最愛貼圖）。')
      } catch (_) {
        setStatus('儲存設定失敗。')
      }
    })

    try {
      chrome.storage?.onChanged?.addListener((changes, areaName) => {
        let updated = false
        if (
          (areaName === 'sync' && Object.prototype.hasOwnProperty.call(changes, STORAGE_KEYS.extConfig)) ||
          (areaName === 'local' && Object.prototype.hasOwnProperty.call(changes, STORAGE_KEYS.extConfigFallback))
        ) {
          const change =
            areaName === 'sync'
              ? changes[STORAGE_KEYS.extConfig]
              : changes[STORAGE_KEYS.extConfigFallback]
          if (change && change.newValue !== undefined) {
            extConfig = normalizeExtConfig(change.newValue)
            updated = true
          }
        }
        if (
          (areaName === 'sync' && Object.prototype.hasOwnProperty.call(changes, STORAGE_KEYS.chatSettings)) ||
          (areaName === 'local' && Object.prototype.hasOwnProperty.call(changes, STORAGE_KEYS.chatSettingsFallback))
        ) {
          const change =
            areaName === 'sync'
              ? changes[STORAGE_KEYS.chatSettings]
              : changes[STORAGE_KEYS.chatSettingsFallback]
          if (change && change.newValue !== undefined) {
            chatSettings = normalizeChatSettings(change.newValue)
            updated = true
          }
        }
        if (
          (areaName === 'sync' && Object.prototype.hasOwnProperty.call(changes, STORAGE_KEYS.pinnedStreamers)) ||
          (areaName === 'local' && Object.prototype.hasOwnProperty.call(changes, STORAGE_KEYS.pinnedStreamersFallback))
        ) {
          const change =
            areaName === 'sync'
              ? changes[STORAGE_KEYS.pinnedStreamers]
              : changes[STORAGE_KEYS.pinnedStreamersFallback]
          if (change && change.newValue !== undefined) {
            pinnedCount = normalizePinnedStreamers(change.newValue).length
            updated = true
          }
        }
        if (areaName === 'local' && Object.prototype.hasOwnProperty.call(changes, STORAGE_KEYS.favoriteEmotes)) {
          const change = changes[STORAGE_KEYS.favoriteEmotes]
          if (change && change.newValue !== undefined) {
            favoriteEmoteCount = normalizeFavoriteEmotes(change.newValue).length
            updated = true
          }
        }
        if (updated) renderAll()
      })
    } catch (_) {}

    const controller = {
      getState: () => ({ extConfig, chatSettings, pinnedCount, favoriteEmoteCount }),
    }
    form.__twtPopupController = controller
    return controller
    }

    const initPromise = runInit()
    form.__twtPopupInitPromise = initPromise
    return initPromise
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => {
        initPopup(document)
      }, { once: true })
    } else {
      initPopup(document)
    }
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { initPopup }
  }
})()
