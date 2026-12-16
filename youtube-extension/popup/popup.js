;(() => {
  'use strict'

  const configApi = globalThis.__YOUTUBE_TWEAKS_CONFIG__
  if (!configApi) return

  const {
    STORAGE_KEYS,
    DEFAULT_EXT_CONFIG,
    DEFAULT_CHAT_SETTINGS,
    normalizeExtConfig,
    normalizeChatSettings,
    normalizeTargetProfiles,
    formatLiveClockPreview,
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
    if (form.__yttPopupController) return Promise.resolve(form.__yttPopupController)
    if (form.__yttPopupInitPromise) return form.__yttPopupInitPromise

    const runInit = async () => {
      const versionBadge = doc.getElementById('ext-version')
      const syncBadge = doc.getElementById('sync-badge')
      const statusEl = doc.getElementById('status')
      const syncedSummaryEl = doc.getElementById('synced-summary')

      const playerEnabledEl = doc.getElementById('player-enabled')
      const playerOptionsEl = doc.getElementById('player-options')
      const dvrUnlockEnabledEl = doc.getElementById('dvr-unlock-enabled')
      const hidePlayerClutterEl = doc.getElementById('hide-player-clutter')
      const shortsTweaksEnabledEl = doc.getElementById('shorts-tweaks-enabled')
      const wheelVolumeEl = doc.getElementById('wheel-volume-enabled')
      const maxVolumeGainEl = doc.getElementById('max-volume-gain')
      const maxVolumeGainOutput = doc.getElementById('max-volume-gain-output')
      const rememberMusicVolumeEl = doc.getElementById('remember-music-volume')
      const speedButtonEnabledEl = doc.getElementById('speed-button-enabled')
      const screenshotEnabledEl = doc.getElementById('screenshot-enabled')
      const screenshotUseSubfolderEl = doc.getElementById('screenshot-use-subfolder')
      const screenshotSubfolderEl = doc.getElementById('screenshot-subfolder')
      const liveCatchupEnabledEl = doc.getElementById('live-catchup-enabled')
      const liveCatchupRateEl = doc.getElementById('live-catchup-rate')
      const liveCatchupRateOutput = doc.getElementById('live-catchup-rate-output')
      const liveCatchupTargetBufferEl = doc.getElementById('live-catchup-target-buffer')
      const liveCatchupTargetBufferOutput = doc.getElementById('live-catchup-target-buffer-output')

      const autoDisableSubtitlesEl = doc.getElementById('auto-disable-subtitles-enabled')
      const defaultMaxQualityEl = doc.getElementById('default-max-quality-enabled')
      const channelAutoPauseEl = doc.getElementById('channel-auto-pause-enabled')
      const liveLayoutEl = doc.getElementById('live-layout-enabled')
      const liveClockEl = doc.getElementById('live-clock-enabled')
      const liveClockFormatEl = doc.getElementById('live-clock-format')

      const chatEnabledEl = doc.getElementById('chat-enabled')
      const resetBtn = doc.getElementById('reset-btn')

      const topLevelInteractiveEls = [
        playerEnabledEl,
        autoDisableSubtitlesEl,
        defaultMaxQualityEl,
        channelAutoPauseEl,
        liveLayoutEl,
        liveClockEl,
        liveClockFormatEl,
        chatEnabledEl,
        resetBtn,
      ]

      let extConfig = normalizeExtConfig(DEFAULT_EXT_CONFIG)
      let chatSettings = normalizeChatSettings(DEFAULT_CHAT_SETTINGS)
      let targetProfileCount = 0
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
        if (!liveClockFormatEl) return
        const sampleDate = new Date(2022, 9, 31, 6, 37, 10)
        for (const option of liveClockFormatEl.options || []) {
          const val = Number(option.value)
          if (val >= 1 && val <= 6) {
            option.textContent = `${val}: ${formatLiveClockPreview(val, sampleDate)}`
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
        if (maxVolumeGainEl) {
          maxVolumeGainEl.disabled = !extConfig.playerEnabled || !extConfig.wheelVolumeEnabled
        }
        if (screenshotUseSubfolderEl) {
          screenshotUseSubfolderEl.disabled = !extConfig.playerEnabled || !extConfig.screenshotEnabled
        }
        if (screenshotSubfolderEl) {
          screenshotSubfolderEl.disabled =
            !extConfig.playerEnabled || !extConfig.screenshotEnabled || !extConfig.screenshotUseSubfolder
        }
        if (liveCatchupRateEl) {
          liveCatchupRateEl.disabled = !extConfig.playerEnabled || !extConfig.liveCatchupEnabled
        }
        if (liveCatchupTargetBufferEl) {
          liveCatchupTargetBufferEl.disabled = !extConfig.playerEnabled || !extConfig.liveCatchupEnabled
        }
        if (liveClockFormatEl) {
          liveClockFormatEl.disabled = !extConfig.liveClockEnabled
        }
      }

      const renderSummary = () => {
        if (!syncedSummaryEl) return
        const includeCount = chatSettings.users.length
        const excludeCount = chatSettings.excludedUsers.length
        syncedSummaryEl.textContent =
          `已同步：包含 ${includeCount} · 排除 ${excludeCount} · 已快取頻道 ${targetProfileCount}`
      }

      const renderAll = () => {
        if (playerEnabledEl) playerEnabledEl.checked = extConfig.playerEnabled
        if (dvrUnlockEnabledEl) dvrUnlockEnabledEl.checked = extConfig.dvrUnlockEnabled
        if (hidePlayerClutterEl) hidePlayerClutterEl.checked = extConfig.hidePlayerClutter
        if (shortsTweaksEnabledEl) shortsTweaksEnabledEl.checked = extConfig.shortsTweaksEnabled
        if (wheelVolumeEl) wheelVolumeEl.checked = extConfig.wheelVolumeEnabled
        if (maxVolumeGainEl) maxVolumeGainEl.value = String(extConfig.maxVolumeGain)
        if (rememberMusicVolumeEl) rememberMusicVolumeEl.checked = extConfig.rememberMusicVolume
        if (speedButtonEnabledEl) speedButtonEnabledEl.checked = extConfig.speedButtonEnabled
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

        if (autoDisableSubtitlesEl) autoDisableSubtitlesEl.checked = extConfig.autoDisableSubtitlesEnabled
        if (defaultMaxQualityEl) defaultMaxQualityEl.checked = extConfig.defaultMaxQualityEnabled
        if (channelAutoPauseEl) channelAutoPauseEl.checked = extConfig.channelAutoPauseEnabled
        if (liveLayoutEl) liveLayoutEl.checked = extConfig.liveLayoutEnabled
        if (liveClockEl) liveClockEl.checked = extConfig.liveClockEnabled
        if (liveClockFormatEl) liveClockFormatEl.value = String(extConfig.liveClockFormat)

        if (chatEnabledEl) chatEnabledEl.checked = extConfig.chatEnabled

        renderOutputs()
        syncDisabledStates()
        renderSummary()
      }

      const readExtConfigFromForm = () =>
        normalizeExtConfig({
          playerEnabled: playerEnabledEl?.checked,
          dvrUnlockEnabled: dvrUnlockEnabledEl?.checked,
          hidePlayerClutter: hidePlayerClutterEl?.checked,
          shortsTweaksEnabled: shortsTweaksEnabledEl?.checked,
          wheelVolumeEnabled: wheelVolumeEl?.checked,
          maxVolumeGain: maxVolumeGainEl?.value,
          rememberMusicVolume: rememberMusicVolumeEl?.checked,
          speedButtonEnabled: speedButtonEnabledEl?.checked,
          screenshotEnabled: screenshotEnabledEl?.checked,
          screenshotUseSubfolder: screenshotUseSubfolderEl?.checked,
          screenshotSubfolder: screenshotSubfolderEl?.value,
          liveCatchupEnabled: liveCatchupEnabledEl?.checked,
          liveCatchupRate: liveCatchupRateEl?.value,
          liveCatchupTargetBuffer: liveCatchupTargetBufferEl?.value,
          autoDisableSubtitlesEnabled: autoDisableSubtitlesEl?.checked,
          defaultMaxQualityEnabled: defaultMaxQualityEl?.checked,
          channelAutoPauseEnabled: channelAutoPauseEl?.checked,
          liveLayoutEnabled: liveLayoutEl?.checked,
          liveClockEnabled: liveClockEl?.checked,
          liveClockFormat: liveClockFormatEl?.value,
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

      const flushPendingExtConfigSave = () => {
        if (!extConfigSaveTimer) return
        clearTimeout(extConfigSaveTimer)
        extConfigSaveTimer = 0
        persistExtConfig(readExtConfigFromForm())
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
          ])
        } catch (_) {}
        try {
          localData = await chrome.storage.local.get([
            STORAGE_KEYS.extConfigFallback,
            STORAGE_KEYS.chatSettingsFallback,
            STORAGE_KEYS.targetProfiles,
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
        const activeUsers = [...chatSettings.users, ...chatSettings.excludedUsers]
        targetProfileCount = Object.keys(
          normalizeTargetProfiles(localData?.[STORAGE_KEYS.targetProfiles], activeUsers)
        ).length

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

      for (const el of topLevelInteractiveEls) {
        if (el) el.disabled = true
      }
      if (playerOptionsEl) playerOptionsEl.disabled = true

      await loadAll()

      for (const el of topLevelInteractiveEls) {
        if (el) el.disabled = false
      }
      syncDisabledStates()

      form.addEventListener('submit', (event) => {
        event.preventDefault()
        screenshotSubfolderEl?.blur?.()
      })

      for (const el of [
        playerEnabledEl,
        dvrUnlockEnabledEl,
        hidePlayerClutterEl,
        shortsTweaksEnabledEl,
        wheelVolumeEl,
        rememberMusicVolumeEl,
        speedButtonEnabledEl,
        screenshotEnabledEl,
        screenshotUseSubfolderEl,
        liveCatchupEnabledEl,
        autoDisableSubtitlesEl,
        defaultMaxQualityEl,
        channelAutoPauseEl,
        liveLayoutEl,
        liveClockEl,
        liveClockFormatEl,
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

      resetBtn?.addEventListener('click', async () => {
        clearTimeout(extConfigSaveTimer)
        extConfigSaveTimer = 0
        extConfig = normalizeExtConfig(DEFAULT_EXT_CONFIG)
        renderAll()
        try {
          await writeSyncWithFallback(
            STORAGE_KEYS.extConfig,
            STORAGE_KEYS.extConfigFallback,
            extConfig
          )
          setStatus('已恢復預設設定（已保留聊天室名單與快取）。')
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
          if (areaName === 'local' && Object.prototype.hasOwnProperty.call(changes, STORAGE_KEYS.targetProfiles)) {
            const change = changes[STORAGE_KEYS.targetProfiles]
            if (change && change.newValue !== undefined) {
              const activeUsers = [...chatSettings.users, ...chatSettings.excludedUsers]
              targetProfileCount = Object.keys(
                normalizeTargetProfiles(change.newValue, activeUsers)
              ).length
              updated = true
            }
          }
          if (updated) renderAll()
        })
      } catch (_) {}

      const popupWin = doc.defaultView || (typeof window !== 'undefined' ? window : null)
      popupWin?.addEventListener?.('pagehide', flushPendingExtConfigSave)
      doc.addEventListener?.('visibilitychange', () => {
        if (doc.visibilityState === 'hidden') flushPendingExtConfigSave()
      })

      const controller = {
        getState: () => ({ extConfig, chatSettings, targetProfileCount }),
      }
      form.__yttPopupController = controller
      return controller
    }

    const initPromise = runInit()
    form.__yttPopupInitPromise = initPromise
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
