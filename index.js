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
let logView = null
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

function getLogWebContents() {
  if (!logWin || logWin.isDestroyed()) return null
  if (logView) {
    try {
      return logView.webContents && !logView.webContents.isDestroyed() ? logView.webContents : null
    } catch {
      return null
    }
  }
  try {
    return logWin.webContents && !logWin.webContents.isDestroyed() ? logWin.webContents : null
  } catch {
    return null
  }
}

function writeLog(level, message) {
  const entry = ensureLogger().append(level, message)
  console.log(`[WebDAV-Sync] ${entry.raw}`)
  const wc = getLogWebContents()
  if (wc) {
    try {
      wc.send(IPC_EVENT_LOG_APPEND, entry)
    } catch {
      // ignore closed webContents
    }
  }
  return entry
}

function broadcastSyncState(syncing) {
  const wc = getLogWebContents()
  if (wc) {
    try {
      wc.send(IPC_EVENT_SYNC_STATE, Boolean(syncing))
    } catch {
      // ignore
    }
  }
}

const LOG_WIN_TITLE = 'WebDAV 同步日志查看器'
const LOG_WIN_BOUNDS = { width: 1040, height: 680, minWidth: 720, minHeight: 460 }
const LOG_WEB_PREFERENCES = {
  preload: path.join(__dirname, 'preload.js'),
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: false
}

function openLogViewerWindow() {
  const electron = getElectron()
  const { BrowserWindow, BaseWindow, WebContentsView } = electron

  if (logWin && !logWin.isDestroyed()) {
    if (logWin.isMinimized()) logWin.restore()
    logWin.show()
    logWin.focus()
    return
  }

  const htmlPath = path.join(__dirname, 'log-viewer.html')

  // 用 BaseWindow + WebContentsView 而不是 BrowserWindow：
  // Vnite 的 ipcManager.send 只发给 BrowserWindow.getAllWindows()[0]，新开的窗口排在索引 0，
  // 会让主窗口收不到 db:doc-changed（配置开关不复原）。BaseWindow 不进 BrowserWindow 列表。
  if (typeof BaseWindow === 'function' && typeof WebContentsView === 'function') {
    const win = new BaseWindow({
      ...LOG_WIN_BOUNDS,
      show: false,
      title: LOG_WIN_TITLE,
      backgroundColor: '#14161f',
      autoHideMenuBar: true
    })
    if (typeof win.setTitle === 'function') {
      win.setTitle(LOG_WIN_TITLE)
    }
    if (typeof win.removeMenu === 'function') {
      win.removeMenu()
    }
    const view = new WebContentsView({ webPreferences: LOG_WEB_PREFERENCES })
    win.contentView.addChildView(view)
    logWin = win
    logView = view

    let fitTimer = null
    const fit = () => {
      if (win.isDestroyed()) return
      let width = LOG_WIN_BOUNDS.width
      let height = LOG_WIN_BOUNDS.height
      try {
        const cb = typeof win.getContentBounds === 'function' ? win.getContentBounds() : null
        if (cb && cb.width > 0 && cb.height > 0) {
          width = cb.width
          height = cb.height
        } else {
          const wb = win.getBounds()
          if (wb && wb.width > 0 && wb.height > 0) {
            width = wb.width
            height = wb.height
          }
        }
      } catch {
        // keep default size
      }
      try {
        view.setBounds({ x: 0, y: 0, width, height })
      } catch {
        // ignore resize during teardown
      }
    }
    fit()
    win.on('resize', fit)
    win.on('show', fit)
    win.on('maximize', fit)
    win.on('unmaximize', fit)
    view.webContents.once('did-finish-load', () => {
      fit()
      if (!win.isDestroyed()) win.show()
      fitTimer = setTimeout(() => {
        fitTimer = null
        fit()
      }, 300)
    })
    win.on('closed', () => {
      if (fitTimer) {
        clearTimeout(fitTimer)
        fitTimer = null
      }
      try {
        if (view.webContents && !view.webContents.isDestroyed()) view.webContents.destroy()
      } catch {
        // ignore
      }
      if (logView === view) logView = null
      if (logWin === win) logWin = null
    })
    view.webContents.loadFile(htmlPath).catch((err) => {
      console.error('[WebDAV-Sync] Failed to load log-viewer.html:', err)
    })
    return
  }

  // 回退：没有 BaseWindow/WebContentsView 的旧版 Electron
  const win = new BrowserWindow({
    ...LOG_WIN_BOUNDS,
    show: false,
    title: LOG_WIN_TITLE,
    backgroundColor: '#14161f',
    autoHideMenuBar: true,
    webPreferences: LOG_WEB_PREFERENCES
  })
  logWin = win
  logView = null

  win.once('ready-to-show', () => {
    if (!win.isDestroyed()) {
      win.show()
    }
  })

  win.on('closed', () => {
    if (logWin === win) logWin = null
  })

  win.loadFile(htmlPath).catch((err) => {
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
    writeLog('INFO', '正在读取远端图片附件目录索引...')
    await client.ensureDir(attDir)
    try {
      for (const f of await client.listFiles(attDir)) {
        if (f.endsWith('.webp')) knownRemoteHashes.add(f.slice(0, -5))
      }
      writeLog('INFO', `远端已有 ${knownRemoteHashes.size} 个去重图片附件`)
    } catch {
      writeLog('WARN', '远端附件目录列举受限，将回退为逐文件检查')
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

  const gameIds = Object.keys(nextState.games || {})
  const totalGames = gameIds.length
  let scannedGames = 0
  let uploadedMedia = 0
  let downloadedMedia = 0
  let indexChanged = false
  let lastProgressAt = Date.now()
  const PROGRESS_INTERVAL_MS = 2500

  if (totalGames > 0) {
    writeLog('INFO', `开始检查图片附件（共 ${totalGames} 部游戏）...`)
  }

  const maybeReportProgress = (currentTitle, force = false) => {
    const now = Date.now()
    if (!force && now - lastProgressAt < PROGRESS_INTERVAL_MS) return
    lastProgressAt = now
    const titleNote = currentTitle ? ` | 当前：${currentTitle}` : ''
    writeLog(
      'INFO',
      `图片附件进度：已扫描 ${scannedGames}/${totalGames} 部 | 上传 ${uploadedMedia} / 下载 ${downloadedMedia}${titleNote}`
    )
  }

  for (const gameId of gameIds) {
    const remoteEntry = mediaIndex[gameId] || {}
    const baseEntry = baseMediaIndex?.[gameId] || {}
    const nextEntry = { ...remoteEntry }
    const gameTitle = nextState.games?.[gameId]?.name || gameId

    for (const type of MEDIA_TYPES) {
      const localBuf = await pluginApi.GameDB.getGameImage(gameId, type, 'buffer')
      const localHash = localBuf ? sha256Buffer(localBuf) : null
      const remoteHash = remoteEntry[type] || null
      const baseHash = baseEntry[type] || null

      if (localHash && !remoteHash) {
        if (await uploadBlobIfMissing(localHash, localBuf)) {
          uploadedMedia++
          maybeReportProgress(gameTitle)
        }
        nextEntry[type] = localHash
        indexChanged = true
      } else if (!localHash && remoteHash) {
        const blobBuf = await client.getBinary(`${attDir}/${remoteHash}.webp`)
        if (blobBuf && blobBuf.length > 0) {
          await pluginApi.GameDB.setGameImage(gameId, type, blobBuf)
          downloadedMedia++
          maybeReportProgress(gameTitle)
        }
      } else if (localHash && remoteHash && localHash !== remoteHash) {
        // 3-way check: if only remote changed since base, pull remote image instead of overwriting it
        if (baseHash && localHash === baseHash && remoteHash !== baseHash) {
          const blobBuf = await client.getBinary(`${attDir}/${remoteHash}.webp`)
          if (blobBuf && blobBuf.length > 0) {
            await pluginApi.GameDB.setGameImage(gameId, type, blobBuf)
            downloadedMedia++
            maybeReportProgress(gameTitle)
          }
        } else {
          if (await uploadBlobIfMissing(localHash, localBuf)) {
            uploadedMedia++
            maybeReportProgress(gameTitle)
          }
          nextEntry[type] = localHash
          indexChanged = true
        }
      }
    }

    if (Object.keys(nextEntry).length > 0) {
      mediaIndex[gameId] = nextEntry
    }

    scannedGames++
    maybeReportProgress(gameTitle)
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
  const syncStartedAt = Date.now()
  const modeLabel = cfg.liteMode ? '轻量' : '完整含图'
  writeLog('INFO', `=== 开始同步 (触发:${reason} / 模式:${modeLabel}) ===`)

  try {
    const deviceId = await getDeviceId()
    const client = new WebDAVClient({
      serverUrl: cfg.serverUrl,
      username: cfg.username,
      password: cfg.password,
      onRetry({ method, relPath, status, attempt, maxRetries, delayMs }) {
        const sec = (delayMs / 1000).toFixed(1)
        writeLog(
          'WARN',
          `WebDAV 服务端限流或繁忙（HTTP ${status}，${method} ${relPath}），${sec}s 后进行第 ${attempt}/${maxRetries} 次重试...`
        )
      }
    })

    writeLog('INFO', `正在连接 WebDAV 并检查远端目录 /${cfg.remotePath} ...`)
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
      writeLog('INFO', '正在读取本地游戏库并拉取远端同步状态...')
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

      const localGameCount = Object.keys(localGamesFull || {}).length
      if (remoteRes.notModified) {
        writeLog('INFO', `远端状态未变更 (304)，本地共 ${localGameCount} 部游戏，正在比对本地变更...`)
      } else if (remoteRes.exists && remoteRes.data) {
        const remoteGameCount = Object.keys(remoteRes.data.games || {}).length
        writeLog('INFO', `已拉取远端状态（远端 ${remoteGameCount} 部 / 本地 ${localGameCount} 部），正在三方合并...`)
      } else {
        writeLog('INFO', `远端尚无历史同步文件，本地共 ${localGameCount} 部游戏，准备首次上传...`)
      }

      const result = mergeStates({
        localGamesFull,
        localCollectionsFull,
        baseState,
        remoteState: effectiveRemoteState,
        deviceId
      })

      const localWriteEntries = Object.entries(result.toWriteLocalGames)
      const localWriteCount = localWriteEntries.length
      const localDeleteCount = result.toDeleteLocalGames.length
      if (localWriteCount > 0 || localDeleteCount > 0) {
        writeLog('SYNC', `↓ 写入本地游戏变更：更新 ${localWriteCount} / 删除 ${localDeleteCount}`)
      }

      let writtenLocal = 0
      let lastLocalProgressAt = Date.now()
      for (const [id, doc] of localWriteEntries) {
        await pluginApi.GameDB.setGame(id, doc)
        writtenLocal++
        if (localWriteCount >= 20 && writtenLocal < localWriteCount && Date.now() - lastLocalProgressAt >= 2500) {
          lastLocalProgressAt = Date.now()
          writeLog('INFO', `↓ 正在写入本地游戏变更：${writtenLocal}/${localWriteCount}...`)
        }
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
          writeLog('SYNC', `图片附件同步完成：上传 ${mediaRes.uploadedMedia} / 下载 ${mediaRes.downloadedMedia}`)
        } else {
          writeLog('INFO', '图片附件检查完成，无需上传或下载')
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
          writeLog('INFO', '正在备份远端历史快照...')
          await rotateSnapshots(client, cfg.remotePath, effectiveRemoteState, cfg.keepSnapshots)
          snapshotTakenForEtag = currentEtag
        }

        try {
          writeLog('INFO', `正在上传最新游戏库状态到 ${stateFile} ...`)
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
        writeLog('INFO', '正在检查加密插件配置同步...')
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
      const elapsedSec = ((Date.now() - syncStartedAt) / 1000).toFixed(1)
      writeLog(
        'OK',
        `完成${hitNote}：共 ${totalGames} 部 | 上传 ${uploaded} / 拉取 ${downloaded} / 合并 ${merged}${mediaNote}${pluginCfgNote} | 耗时 ${elapsedSec}s`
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
    if (logView) {
      try {
        if (logView.webContents && !logView.webContents.isDestroyed()) {
          logView.webContents.destroy()
        }
      } catch {
        // ignore
      }
    }
    if (logWin && !logWin.isDestroyed()) {
      logWin.destroy()
    }
    logWin = null
    logView = null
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
