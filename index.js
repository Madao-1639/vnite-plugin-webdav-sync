'use strict'

const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

function requireFresh(relPath) {
  const resolved = require.resolve(relPath)
  delete require.cache[resolved]
  return require(resolved)
}

const { WebDAVClient, normalizeStrongEtag } = requireFresh('./webdav')
const { mergeStates, hashObj } = requireFresh('./merge')
const { FileLogger } = requireFresh('./logger')
const { encryptJson, decryptJson, mergePluginConfigs } = requireFresh('./crypto-box')

const STATE_KEY_BASE = 'state.baseState'
const STATE_KEY_DEVICE_ID = 'state.deviceId'
const STATE_KEY_REMOTE_ETAG = 'state.remoteEtag'
const STATE_KEY_PLUGIN_CFG_ETAG = 'state.pluginCfgEtag'
const MEDIA_TYPES = ['cover', 'background', 'icon', 'logo', 'wideCover']

const IPC_GET_LOGS = 'webdav-sync:get-logs'
const IPC_TRIGGER_SYNC = 'webdav-sync:trigger-sync'
const IPC_CLEAR_LOGS = 'webdav-sync:clear-logs'
const IPC_REVEAL_LOG_FILE = 'webdav-sync:reveal-log-file'
const IPC_CLOSE_LOG_WINDOW = 'webdav-sync:close-log-window'
const IPC_EVENT_LOG_APPEND = 'webdav-sync:log-append'
const IPC_EVENT_SYNC_STATE = 'webdav-sync:sync-state'

let pluginApi = null
let logger = null
let logWin = null
let unsubGameStopped = null
let intervalTimer = null
let triggerWatcher = null
let startupTimer = null
let isSyncing = false
let lastIntervalMinutes = null

function getElectron() {
  return require('electron')
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function resolveLogFilePath() {
  try {
    const { app } = getElectron()
    return path.join(app.getPath('userData'), 'logs', 'vnite-plugin-webdav-sync.log')
  } catch {
    return path.join(__dirname, 'vnite-plugin-webdav-sync.log')
  }
}

function ensureLogger() {
  if (!logger) {
    logger = new FileLogger(resolveLogFilePath())
  }
  return logger
}

function writeLog(level, message) {
  const entry = ensureLogger().append(level, message)
  console.log(`[WebDAV-Sync] ${entry.raw}`)
  if (logWin && !logWin.isDestroyed()) {
    try {
      logWin.webContents.send(IPC_EVENT_LOG_APPEND, entry)
    } catch {
      // ignore closed webContents
    }
  }
  return entry
}

function broadcastSyncState(syncing) {
  if (logWin && !logWin.isDestroyed()) {
    try {
      logWin.webContents.send(IPC_EVENT_SYNC_STATE, Boolean(syncing))
    } catch {
      // ignore
    }
  }
}

function openLogViewerWindow() {
  const { BrowserWindow } = getElectron()
  if (logWin && !logWin.isDestroyed()) {
    if (logWin.isMinimized()) logWin.restore()
    logWin.show()
    logWin.focus()
    return
  }

  logWin = new BrowserWindow({
    width: 1040,
    height: 680,
    minWidth: 720,
    minHeight: 460,
    show: false,
    title: 'WebDAV 同步日志查看器',
    backgroundColor: '#14161f',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  logWin.once('ready-to-show', () => {
    if (logWin && !logWin.isDestroyed()) {
      logWin.show()
    }
  })

  logWin.on('closed', () => {
    logWin = null
  })

  logWin.loadFile(path.join(__dirname, 'log-viewer.html')).catch((err) => {
    console.error('[WebDAV-Sync] Failed to load log-viewer.html:', err)
  })
}

function registerLogIpc() {
  const { ipcMain, shell } = getElectron()
  ipcMain.removeHandler(IPC_GET_LOGS)
  ipcMain.removeHandler(IPC_TRIGGER_SYNC)
  ipcMain.removeHandler(IPC_CLEAR_LOGS)
  ipcMain.removeHandler(IPC_REVEAL_LOG_FILE)
  ipcMain.removeHandler(IPC_CLOSE_LOG_WINDOW)

  ipcMain.handle(IPC_GET_LOGS, () => {
    const lg = ensureLogger()
    return {
      filePath: lg.filePath,
      isSyncing,
      entries: lg.readEntries()
    }
  })

  ipcMain.handle(IPC_TRIGGER_SYNC, () => {
    if (!isSyncing) {
      runSync('manual').catch(() => {})
    }
    return true
  })

  ipcMain.handle(IPC_CLEAR_LOGS, () => {
    ensureLogger().clear()
    return true
  })

  ipcMain.handle(IPC_REVEAL_LOG_FILE, () => {
    const lg = ensureLogger()
    if (!fs.existsSync(lg.filePath)) return false
    shell.showItemInFolder(lg.filePath)
    return true
  })

  ipcMain.handle(IPC_CLOSE_LOG_WINDOW, () => {
    if (logWin && !logWin.isDestroyed()) {
      logWin.close()
    }
  })
}

function unregisterLogIpc() {
  try {
    const { ipcMain } = getElectron()
    ipcMain.removeHandler(IPC_GET_LOGS)
    ipcMain.removeHandler(IPC_TRIGGER_SYNC)
    ipcMain.removeHandler(IPC_CLEAR_LOGS)
    ipcMain.removeHandler(IPC_REVEAL_LOG_FILE)
    ipcMain.removeHandler(IPC_CLOSE_LOG_WINDOW)
  } catch {
    // ignore
  }
}

async function getConfig() {
  const db = pluginApi.PluginDB
  return {
    enabled: Boolean(await db.getValue('enabled', false)),
    liteMode: Boolean(await db.getValue('liteMode', true)),
    syncPluginConfigs: Boolean(await db.getValue('syncPluginConfigs', false)),
    serverUrl: String(await db.getValue('serverUrl', 'https://dav.jianguoyun.com/dav/')).trim(),
    username: String(await db.getValue('username', '')).trim(),
    password: String(await db.getValue('password', '')),
    remotePath:
      String(await db.getValue('remotePath', 'vnite-sync')).replace(/^\/+|\/+$/g, '') || 'vnite-sync',
    syncOnStartup: Boolean(await db.getValue('syncOnStartup', true)),
    syncOnGameStop: Boolean(await db.getValue('syncOnGameStop', true)),
    syncIntervalMinutes: Number(await db.getValue('syncIntervalMinutes', 15)) || 0,
    keepSnapshots: Math.max(0, Number(await db.getValue('keepSnapshots', 5)) || 0),
    syncNow: Boolean(await db.getValue('syncNow', false)),
    openLogViewer: Boolean(await db.getValue('openLogViewer', false))
  }
}

async function getDeviceId() {
  let id = await pluginApi.PluginDB.getValue(STATE_KEY_DEVICE_ID, '')
  if (!id) {
    id = `vnite-${crypto.randomBytes(6).toString('hex')}`
    await pluginApi.PluginDB.setValue(STATE_KEY_DEVICE_ID, id)
  }
  return id
}

async function rotateSnapshots(client, remotePath, oldRemoteState, keepSnapshots) {
  if (!oldRemoteState || keepSnapshots <= 0) return
  const snapDir = `${remotePath}/snapshots`
  await client.ensureDir(snapDir)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  await client.putJson(`${snapDir}/sync-state-${stamp}.json`, oldRemoteState)

  try {
    const files = (await client.listFiles(snapDir))
      .filter((f) => f.startsWith('sync-state-') && f.endsWith('.json'))
      .sort()
    const excess = files.length - keepSnapshots
    for (let i = 0; i < excess; i++) {
      await client.deleteFile(`${snapDir}/${files[i]}`)
    }
  } catch (err) {
    writeLog('WARN', `历史快照清理警告：${err.message || String(err)}`)
  }
}

async function syncMediaAttachments(client, remotePath, nextState, remoteMediaIndex, baseMediaIndex = {}) {
  const attDir = `${remotePath}/attachments`
  const mediaIndex = JSON.parse(JSON.stringify(remoteMediaIndex || {}))
  const knownRemoteHashes = new Set()
  let attDirReady = false

  // Lazy-init remote attachments dir & file list only when an upload is actually needed
  const ensureAttDirReady = async () => {
    if (attDirReady) return
    attDirReady = true
    await client.ensureDir(attDir)
    try {
      for (const f of await client.listFiles(attDir)) {
        if (f.endsWith('.webp')) knownRemoteHashes.add(f.slice(0, -5))
      }
    } catch {
      // Fallback to per-file HEAD check if PROPFIND is restricted
    }
  }

  const uploadBlobIfMissing = async (localHash, localBuf) => {
    await ensureAttDirReady()
    const blobPath = `${attDir}/${localHash}.webp`
    const alreadyExists =
      knownRemoteHashes.has(localHash) || (await client.exists(blobPath))
    if (!alreadyExists) {
      await client.putBinary(blobPath, localBuf, 'image/webp')
      knownRemoteHashes.add(localHash)
      return true
    }
    return false
  }

  let uploadedMedia = 0
  let downloadedMedia = 0
  let indexChanged = false

  for (const gameId of Object.keys(nextState.games || {})) {
    const remoteEntry = mediaIndex[gameId] || {}
    const baseEntry = baseMediaIndex?.[gameId] || {}
    const nextEntry = { ...remoteEntry }

    for (const type of MEDIA_TYPES) {
      const localBuf = await pluginApi.GameDB.getGameImage(gameId, type, 'buffer')
      const localHash = localBuf ? sha256Buffer(localBuf) : null
      const remoteHash = remoteEntry[type] || null
      const baseHash = baseEntry[type] || null

      if (localHash && !remoteHash) {
        if (await uploadBlobIfMissing(localHash, localBuf)) {
          uploadedMedia++
        }
        nextEntry[type] = localHash
        indexChanged = true
      } else if (!localHash && remoteHash) {
        const blobBuf = await client.getBinary(`${attDir}/${remoteHash}.webp`)
        if (blobBuf && blobBuf.length > 0) {
          await pluginApi.GameDB.setGameImage(gameId, type, blobBuf)
          downloadedMedia++
        }
      } else if (localHash && remoteHash && localHash !== remoteHash) {
        // 3-way check: if only remote changed since base, pull remote image instead of overwriting it
        if (baseHash && localHash === baseHash && remoteHash !== baseHash) {
          const blobBuf = await client.getBinary(`${attDir}/${remoteHash}.webp`)
          if (blobBuf && blobBuf.length > 0) {
            await pluginApi.GameDB.setGameImage(gameId, type, blobBuf)
            downloadedMedia++
          }
        } else {
          if (await uploadBlobIfMissing(localHash, localBuf)) {
            uploadedMedia++
          }
          nextEntry[type] = localHash
          indexChanged = true
        }
      }
    }

    if (Object.keys(nextEntry).length > 0) {
      mediaIndex[gameId] = nextEntry
    }
  }

  for (const gameId of Object.keys(mediaIndex)) {
    if (!nextState.games[gameId]) {
      delete mediaIndex[gameId]
      indexChanged = true
    }
  }

  return { mediaIndex, indexChanged, uploadedMedia, downloadedMedia }
}

/**
 * Decoupled encrypted plugin config sync via Vnite eventBus.
 * Uses in-memory callbacks so plaintext secrets are never serialized into eventBus history/logs.
 */
async function syncEncryptedPluginConfigs(client, cfg, scopeKey) {
  const requestId = crypto.randomBytes(8).toString('hex')
  const collectPromises = []
  const localMap = {}

  pluginApi.eventBus.emit(
    'vnite-sync:collect-plugin-configs',
    {
      requestId,
      provide(pluginId, fn) {
        collectPromises.push(
          Promise.resolve()
            .then(fn)
            .then((payload) => {
              if (payload && typeof payload === 'object') {
                localMap[pluginId] = payload
              }
            })
            .catch(() => {})
        )
      }
    },
    { source: 'vnite-plugin-webdav-sync' }
  )
  await Promise.all(collectPromises)

  const localHash = hashObj(localMap)
  const cachedMeta = await pluginApi.PluginDB.getValue(STATE_KEY_PLUGIN_CFG_ETAG, null)
  const cachedEtag = cachedMeta && cachedMeta.scope === scopeKey ? cachedMeta.etag : null

  const encFile = `${cfg.remotePath}/plugin-configs.enc.json`
  let remoteRes = await client.getJson(encFile, { ifNoneMatch: cachedEtag || undefined })
  if (remoteRes.notModified) {
    if (cachedMeta && cachedMeta.localHash === localHash) {
      return { uploaded: false, applied: 0, notModified: true }
    }
    // Local plugin configs changed while remote stayed at 304: fetch ciphertext to decrypt & merge
    remoteRes = await client.getJson(encFile)
  }

  let remoteMap = {}
  if (remoteRes.exists && remoteRes.data) {
    try {
      remoteMap = decryptJson(remoteRes.data, cfg.password) || {}
    } catch (err) {
      writeLog('WARN', `无法解密远端插件配置包（可能由不同密码加密），已跳过本次插件配置同步：${err.message || String(err)}`)
      return { uploaded: false, applied: 0 }
    }
  }

  const { merged, remoteNeedsUpload } = mergePluginConfigs(localMap, remoteMap)
  const pluginIds = Object.keys(merged)
  if (pluginIds.length === 0) {
    return { uploaded: false, applied: 0 }
  }

  // Apply merged configs back to participating local plugins
  const applyPromises = []
  const appliedIds = []
  pluginApi.eventBus.emit(
    'vnite-sync:apply-plugin-configs',
    {
      requestId,
      getConfig(pluginId) {
        return merged[pluginId] || null
      },
      report(pluginId, promise) {
        applyPromises.push(
          Promise.resolve(promise)
            .then((changed) => {
              if (changed) appliedIds.push(pluginId)
            })
            .catch(() => {})
        )
      }
    },
    { source: 'vnite-plugin-webdav-sync' }
  )
  await Promise.all(applyPromises)

  if (appliedIds.length > 0) {
    writeLog('SYNC', `↓ 已解密并更新本机兼容插件配置：${appliedIds.join(', ')}`)
  }

  const nextLocalHash = hashObj(merged)
  if (remoteNeedsUpload || !remoteRes.exists) {
    const envelope = encryptJson(merged, cfg.password)
    let putRes = null
    try {
      putRes = await client.putJson(encFile, envelope, { etag: remoteRes.etag || undefined })
    } catch (err) {
      if (err.code === 'ETAG_MISMATCH') {
        const latestRes = await client.getJson(encFile)
        if (latestRes.exists && latestRes.etag && latestRes.etag === remoteRes.etag) {
          writeLog('WARN', '远端插件配置 ETag 未变化但服务端返回 412，降级为无 If-Match 写入')
          putRes = await client.putJson(encFile, envelope)
        } else {
          throw err
        }
      } else {
        throw err
      }
    }
    await pluginApi.PluginDB.setValue(STATE_KEY_PLUGIN_CFG_ETAG, {
      scope: scopeKey,
      etag: normalizeStrongEtag(putRes?.etag),
      localHash: nextLocalHash
    })
    writeLog('SYNC', `↑ 已使用 AES-256-GCM 加密上传兼容插件配置（${pluginIds.length} 个：${pluginIds.join(', ')}）`)
    return { uploaded: true, applied: appliedIds.length }
  }

  await pluginApi.PluginDB.setValue(STATE_KEY_PLUGIN_CFG_ETAG, {
    scope: scopeKey,
    etag: normalizeStrongEtag(remoteRes.etag),
    localHash: nextLocalHash
  })
  return { uploaded: false, applied: appliedIds.length }
}

async function runSync(reason = 'manual') {
  if (!pluginApi || isSyncing) return
  const cfg = await getConfig()
  if (!cfg.enabled && reason !== 'manual') return
  if (!cfg.serverUrl || !cfg.username || !cfg.password) {
    if (reason === 'manual') {
      writeLog('ERROR', '请先填写 WebDAV 地址、用户名与密码')
    }
    return
  }

  isSyncing = true
  broadcastSyncState(true)
  const modeLabel = cfg.liteMode ? '轻量' : '完整含图'
  writeLog('INFO', `=== 开始同步 (触发:${reason} / 模式:${modeLabel}) ===`)

  try {
    const deviceId = await getDeviceId()
    const client = new WebDAVClient({
      serverUrl: cfg.serverUrl,
      username: cfg.username,
      password: cfg.password
    })

    await client.ensureDir(cfg.remotePath)
    const scopeKey = `${cfg.serverUrl}|${cfg.remotePath}`
    const stateFile = `${cfg.remotePath}/sync-state.json`

    let retries = 2
    let useConditionalGet = true
    let lastFailedEtag = null
    let snapshotTakenForEtag = null
    let remoteNotModified = false
    let finalResult = null
    let mediaStats = { uploadedMedia: 0, downloadedMedia: 0 }

    while (retries >= 0) {
      const [localGamesFull, localCollectionsFull, baseState, cachedEtagMeta] = await Promise.all([
        pluginApi.GameDB.getAllGames(),
        pluginApi.GameDB.getAllCollections(),
        pluginApi.PluginDB.getValue(STATE_KEY_BASE, null),
        pluginApi.PluginDB.getValue(STATE_KEY_REMOTE_ETAG, null)
      ])
      const cachedStateEtag =
        useConditionalGet && baseState && cachedEtagMeta && cachedEtagMeta.scope === scopeKey
          ? cachedEtagMeta.etag
          : null

      const remoteRes = await client.getJson(stateFile, {
        ifNoneMatch: cachedStateEtag || undefined
      })
      remoteNotModified = Boolean(remoteRes.notModified)
      const effectiveRemoteState = remoteRes.notModified
        ? baseState
        : (remoteRes.exists ? remoteRes.data : null)

      const result = mergeStates({
        localGamesFull,
        localCollectionsFull,
        baseState,
        remoteState: effectiveRemoteState,
        deviceId
      })

      const localWriteCount = Object.keys(result.toWriteLocalGames).length
      const localDeleteCount = result.toDeleteLocalGames.length
      if (localWriteCount > 0 || localDeleteCount > 0) {
        writeLog('SYNC', `↓ 写入本地游戏变更：更新 ${localWriteCount} / 删除 ${localDeleteCount}`)
      }

      for (const [id, doc] of Object.entries(result.toWriteLocalGames)) {
        await pluginApi.GameDB.setGame(id, doc)
      }
      for (const id of result.toDeleteLocalGames) {
        await pluginApi.GameDB.removeGame(id)
      }
      for (const [id, col] of Object.entries(result.toWriteLocalCols)) {
        await pluginApi.GameDB.setCollection(id, col)
      }
      for (const id of result.toDeleteLocalCols) {
        await pluginApi.GameDB.removeCollection(id)
      }

      let mediaIndexChanged = false
      const prevRemoteMedia = effectiveRemoteState?.mediaIndex || {}
      const baseMediaIndex = baseState?.mediaIndex || {}
      if (!cfg.liteMode) {
        const mediaRes = await syncMediaAttachments(
          client,
          cfg.remotePath,
          result.nextState,
          prevRemoteMedia,
          baseMediaIndex
        )
        result.nextState.mediaIndex = mediaRes.mediaIndex
        mediaIndexChanged = mediaRes.indexChanged
        mediaStats = {
          uploadedMedia: mediaRes.uploadedMedia,
          downloadedMedia: mediaRes.downloadedMedia
        }
        if (mediaRes.uploadedMedia > 0 || mediaRes.downloadedMedia > 0) {
          writeLog('SYNC', `图片附件同步：上传 ${mediaRes.uploadedMedia} / 下载 ${mediaRes.downloadedMedia}`)
        }
      } else if (Object.keys(prevRemoteMedia).length > 0) {
        result.nextState.mediaIndex = prevRemoteMedia
      }

      let nextCachedEtag = normalizeStrongEtag(remoteRes.etag)
      if (result.remoteChanged || mediaIndexChanged) {
        const currentEtag = remoteRes.etag || null
        const unchangedAfter412 = Boolean(lastFailedEtag && currentEtag && lastFailedEtag === currentEtag)
        if (unchangedAfter412) {
          writeLog('WARN', '远端 ETag 未变化但服务端拒绝 If-Match，本次降级为无 If-Match 覆盖写入')
        }

        if (effectiveRemoteState && cfg.keepSnapshots > 0 && (!currentEtag || snapshotTakenForEtag !== currentEtag)) {
          await rotateSnapshots(client, cfg.remotePath, effectiveRemoteState, cfg.keepSnapshots)
          snapshotTakenForEtag = currentEtag
        }

        try {
          const putRes = await client.putJson(stateFile, result.nextState, {
            etag: unchangedAfter412 ? undefined : (currentEtag || undefined)
          })
          nextCachedEtag = normalizeStrongEtag(putRes?.etag)
          writeLog('SYNC', `↑ 已推送最新游戏库状态到 ${stateFile}`)
        } catch (err) {
          if (err.code === 'ETAG_MISMATCH' && retries > 0) {
            writeLog('WARN', '检测到远端 ETag 变更，重新拉取合并...')
            lastFailedEtag = currentEtag
            useConditionalGet = false
            retries--
            continue
          }
          throw err
        }
      }

      if (!remoteNotModified || result.remoteChanged || mediaIndexChanged || localWriteCount > 0 || localDeleteCount > 0) {
        await pluginApi.PluginDB.setValue(STATE_KEY_BASE, result.nextState)
      }
      await pluginApi.PluginDB.setValue(STATE_KEY_REMOTE_ETAG, {
        scope: scopeKey,
        etag: nextCachedEtag
      })
      finalResult = result
      break
    }

    let pluginCfgNote = ''
    if (cfg.syncPluginConfigs) {
      try {
        const pRes = await syncEncryptedPluginConfigs(client, cfg, scopeKey)
        if (pRes.uploaded || pRes.applied > 0) {
          pluginCfgNote = ` | 加密插件配置:${pRes.uploaded ? '已上传' : ''}${pRes.uploaded && pRes.applied > 0 ? '/' : ''}${pRes.applied > 0 ? `已应用${pRes.applied}项` : ''}`
        }
      } catch (err) {
        writeLog('WARN', `加密插件配置同步失败（不影响游戏库同步）：${err.message || String(err)}`)
      }
    }

    if (finalResult) {
      const { totalGames, uploaded, downloaded, merged } = finalResult.stats
      const mediaNote = cfg.liteMode
        ? ''
        : ` | 图片上传 ${mediaStats.uploadedMedia} / 下载 ${mediaStats.downloadedMedia}`
      const hitNote = remoteNotModified && uploaded === 0 && downloaded === 0 && merged === 0
        ? '（远端 304 未变更）'
        : ''
      writeLog(
        'OK',
        `完成${hitNote}：共 ${totalGames} 部 | 上传 ${uploaded} / 拉取 ${downloaded} / 合并 ${merged}${mediaNote}${pluginCfgNote}`
      )
    }
  } catch (err) {
    console.error('[WebDAV-Sync] Sync failed:', err)
    writeLog('ERROR', `同步失败：${err.message || String(err)}`)
  } finally {
    isSyncing = false
    broadcastSyncState(false)
  }
}

function resetIntervalTimer(minutes) {
  if (intervalTimer) {
    clearInterval(intervalTimer)
    intervalTimer = null
  }
  lastIntervalMinutes = minutes
  if (minutes > 0) {
    intervalTimer = setInterval(() => {
      runSync('scheduled').catch(() => {})
    }, minutes * 60 * 1000)
  }
}

async function pollTriggers() {
  if (!pluginApi) return
  try {
    const cfg = await getConfig()
    if (cfg.syncIntervalMinutes !== lastIntervalMinutes) {
      resetIntervalTimer(cfg.syncIntervalMinutes)
    }
    if (cfg.openLogViewer) {
      await pluginApi.PluginDB.setValue('openLogViewer', false)
      setTimeout(() => {
        openLogViewerWindow()
      }, 250)
    }
    if (cfg.syncNow) {
      await pluginApi.PluginDB.setValue('syncNow', false)
      await runSync('manual')
    }
  } catch {
    // Ignore transient read errors
  }
}

module.exports = {
  async activate(api) {
    pluginApi = api
    console.log('[WebDAV-Sync] Activating plugin...')
    ensureLogger()
    registerLogIpc()

    const cfg = await getConfig()
    resetIntervalTimer(cfg.syncIntervalMinutes)

    unsubGameStopped = api.eventBus.on('game:stopped', async () => {
      const current = await getConfig()
      if (current.enabled && current.syncOnGameStop) {
        setTimeout(() => {
          runSync('game-stopped').catch(() => {})
        }, 2000)
      }
    })

    if (cfg.enabled && cfg.syncOnStartup) {
      startupTimer = setTimeout(() => {
        runSync('startup').catch(() => {})
      }, 5000)
    }

    triggerWatcher = setInterval(pollTriggers, 1200)
    console.log('[WebDAV-Sync] Activated.')
  },

  async deactivate() {
    if (unsubGameStopped) {
      unsubGameStopped()
      unsubGameStopped = null
    }
    if (intervalTimer) {
      clearInterval(intervalTimer)
      intervalTimer = null
    }
    if (triggerWatcher) {
      clearInterval(triggerWatcher)
      triggerWatcher = null
    }
    if (startupTimer) {
      clearTimeout(startupTimer)
      startupTimer = null
    }
    if (logWin && !logWin.isDestroyed()) {
      logWin.destroy()
      logWin = null
    }
    unregisterLogIpc()
    logger = null
    pluginApi = null
    for (const key of Object.keys(require.cache)) {
      if (key.startsWith(__dirname + path.sep)) {
        delete require.cache[key]
      }
    }
    console.log('[WebDAV-Sync] Deactivated.')
  }
}
