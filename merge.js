'use strict'

const crypto = require('crypto')

const TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

const PLAY_STATUS_RANK = {
  unplayed: 0,
  playing: 1,
  partial: 2,
  shelved: 2,
  finished: 3,
  multiple: 4
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']'
  const keys = Object.keys(value).sort()
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}'
}

function hashObj(value) {
  return crypto.createHash('sha256').update(stableStringify(value)).digest('hex')
}

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj))
}

/**
 * Strip heavy/device-local fields (attachments, saves, memories, storageSize)
 * and keep only lightweight text data: metadata + record + appearance.nsfw.
 */
function extractLiteGame(gameDoc) {
  if (!gameDoc || typeof gameDoc !== 'object') return null
  const meta = gameDoc.metadata || {}
  const rec = gameDoc.record || {}
  const app = gameDoc.apperance || {}
  return {
    _id: gameDoc._id,
    metadata: {
      name: meta.name || '',
      originalName: meta.originalName || '',
      sortName: meta.sortName || '',
      releaseDate: meta.releaseDate || '',
      description: meta.description || '',
      developers: Array.isArray(meta.developers) ? [...meta.developers] : [],
      publishers: Array.isArray(meta.publishers) ? [...meta.publishers] : [],
      platforms: Array.isArray(meta.platforms) ? [...meta.platforms] : [],
      genres: Array.isArray(meta.genres) ? [...meta.genres] : [],
      tags: Array.isArray(meta.tags) ? [...meta.tags] : [],
      relatedSites: Array.isArray(meta.relatedSites) ? deepClone(meta.relatedSites) : [],
      steamId: meta.steamId || '',
      vndbId: meta.vndbId || '',
      igdbId: meta.igdbId || '',
      ymgalId: meta.ymgalId || '',
      extra: Array.isArray(meta.extra) ? deepClone(meta.extra) : []
    },
    record: {
      addDate: rec.addDate || '',
      lastRunDate: rec.lastRunDate || '',
      score: typeof rec.score === 'number' ? rec.score : -1,
      scoreSource: rec.scoreSource ?? null,
      playTime: typeof rec.playTime === 'number' ? rec.playTime : 0,
      playStatus: rec.playStatus || 'unplayed',
      hideFromRecentGames: Boolean(rec.hideFromRecentGames),
      timers: normalizeTimers(rec.timers),
      dailyPlayTimes: normalizeDailyPlayTimes(rec.dailyPlayTimes)
    },
    nsfw: Boolean(app.nsfw)
  }
}

function normalizeTimers(timers) {
  if (!Array.isArray(timers)) return []
  const map = new Map()
  for (const t of timers) {
    if (!t || !t.start || !t.end) continue
    const key = `${t.start}|${t.end}`
    if (!map.has(key)) {
      map.set(key, { start: String(t.start), end: String(t.end) })
    }
  }
  return Array.from(map.values()).sort((a, b) => a.start.localeCompare(b.start))
}

function normalizeDailyPlayTimes(daily) {
  if (!Array.isArray(daily)) return []
  const map = new Map()
  for (const d of daily) {
    if (!d || !d.date || typeof d.playTime !== 'number') continue
    const prev = map.get(d.date) || 0
    map.set(d.date, Math.max(prev, d.playTime))
  }
  return Array.from(map.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, playTime]) => ({ date, playTime }))
}

function computeTimersDurationMs(timers) {
  let total = 0
  for (const t of timers) {
    const s = Date.parse(t.start)
    const e = Date.parse(t.end)
    if (Number.isFinite(s) && Number.isFinite(e) && e > s) {
      total += e - s
    }
  }
  return total
}

function computeDailyFromTimers(timers) {
  const byDate = new Map()
  for (const t of timers) {
    const s = Date.parse(t.start)
    const e = Date.parse(t.end)
    if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) continue
    const day = new Date(s).toISOString().slice(0, 10)
    byDate.set(day, (byDate.get(day) || 0) + (e - s))
  }
  return Array.from(byDate.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, playTime]) => ({ date, playTime }))
}

function maxIsoDate(a, b) {
  if (!a) return b || ''
  if (!b) return a || ''
  return Date.parse(a) >= Date.parse(b) ? a : b
}

function minIsoDate(a, b) {
  if (!a) return b || ''
  if (!b) return a || ''
  return Date.parse(a) <= Date.parse(b) ? a : b
}

/**
 * Merge two versions of a lite game using an optional common base snapshot.
 * Guarantees timers are unioned (never losing play time across devices).
 */
function mergeLiteGame(baseGame, localGame, remoteGame, localUpdatedAt, remoteUpdatedAt) {
  const preferRemote = (remoteUpdatedAt || '') > (localUpdatedAt || '')

  const pickField = (baseVal, localVal, remoteVal) => {
    const bh = baseVal !== undefined ? hashObj(baseVal) : null
    const lh = hashObj(localVal)
    const rh = hashObj(remoteVal)
    if (lh === rh) return deepClone(localVal)
    if (bh !== null) {
      if (lh === bh && rh !== bh) return deepClone(remoteVal)
      if (rh === bh && lh !== bh) return deepClone(localVal)
    }
    return deepClone(preferRemote ? remoteVal : localVal)
  }

  // Merge metadata field-by-field
  const metadata = {}
  const metaKeys = Object.keys(localGame.metadata)
  for (const k of metaKeys) {
    metadata[k] = pickField(
      baseGame ? baseGame.metadata?.[k] : undefined,
      localGame.metadata[k],
      remoteGame.metadata[k]
    )
  }

  // Merge timers as strict union so neither laptop nor tablet loses sessions
  const mergedTimers = normalizeTimers([
    ...(localGame.record.timers || []),
    ...(remoteGame.record.timers || [])
  ])
  const timersSum = computeTimersDurationMs(mergedTimers)
  const mergedPlayTime = Math.max(
    localGame.record.playTime || 0,
    remoteGame.record.playTime || 0,
    timersSum
  )

  // Merge dailyPlayTimes: combine timers-derived daily totals + existing dailyPlayTimes (max per day)
  const mergedDaily = normalizeDailyPlayTimes([
    ...(localGame.record.dailyPlayTimes || []),
    ...(remoteGame.record.dailyPlayTimes || []),
    ...computeDailyFromTimers(mergedTimers)
  ])

  // Merge playStatus: 3-way first; on true concurrent conflict prefer newer timestamp, tie-break by higher progress
  let playStatus = pickField(
    baseGame ? baseGame.record?.playStatus : undefined,
    localGame.record.playStatus,
    remoteGame.record.playStatus
  )
  if (
    !baseGame &&
    localGame.record.playStatus !== remoteGame.record.playStatus &&
    localUpdatedAt === remoteUpdatedAt
  ) {
    const lr = PLAY_STATUS_RANK[localGame.record.playStatus] ?? 0
    const rr = PLAY_STATUS_RANK[remoteGame.record.playStatus] ?? 0
    playStatus = rr > lr ? remoteGame.record.playStatus : localGame.record.playStatus
  }

  const score = pickField(
    baseGame ? baseGame.record?.score : undefined,
    localGame.record.score,
    remoteGame.record.score
  )
  const scoreSource = pickField(
    baseGame ? baseGame.record?.scoreSource : undefined,
    localGame.record.scoreSource,
    remoteGame.record.scoreSource
  )
  const hideFromRecentGames = pickField(
    baseGame ? baseGame.record?.hideFromRecentGames : undefined,
    localGame.record.hideFromRecentGames,
    remoteGame.record.hideFromRecentGames
  )

  const nsfw = pickField(baseGame ? baseGame.nsfw : undefined, localGame.nsfw, remoteGame.nsfw)

  return {
    _id: localGame._id,
    metadata,
    record: {
      addDate: minIsoDate(localGame.record.addDate, remoteGame.record.addDate),
      lastRunDate: maxIsoDate(localGame.record.lastRunDate, remoteGame.record.lastRunDate),
      score,
      scoreSource,
      playTime: mergedPlayTime,
      playStatus,
      hideFromRecentGames,
      timers: mergedTimers,
      dailyPlayTimes: mergedDaily
    },
    nsfw
  }
}

function applyLiteGameToFullDoc(existingFullDoc, liteGame) {
  const base = existingFullDoc ? deepClone(existingFullDoc) : {}
  return {
    ...base,
    _id: liteGame._id,
    metadata: {
      ...(base.metadata || {}),
      ...deepClone(liteGame.metadata)
    },
    record: {
      storageSize: -1,
      ...(base.record || {}),
      ...deepClone(liteGame.record)
    },
    save: base.save || {
      saveList: {},
      maxBackups: 7,
      autoBackupSave: true,
      autoRestoreSave: false
    },
    memory: base.memory || {
      preferences: { viewMode: null },
      memoryList: {}
    },
    apperance: {
      logo: { position: { x: 1.5, y: 35 }, size: 100, visible: true },
      ...(base.apperance || {}),
      nsfw: Boolean(liteGame.nsfw)
    }
  }
}

function extractLiteCollection(col) {
  if (!col || typeof col !== 'object') return null
  return {
    _id: col._id,
    name: col.name || '',
    sort: typeof col.sort === 'number' ? col.sort : 0,
    sortBy: col.sortBy || 'custom',
    sortOrder: col.sortOrder || 'asc',
    secondarySort: col.secondarySort ?? null,
    games: Array.isArray(col.games) ? Array.from(new Set(col.games)) : []
  }
}

/**
 * Perform full 3-way merge across all games and collections.
 * @param {object} params
 * @param {Record<string, object>} params.localGamesFull - GameDB.getAllGames()
 * @param {Record<string, object>} params.localCollectionsFull - GameDB.getAllCollections()
 * @param {object|null} params.baseState - Previous synced state stored in PluginDB
 * @param {object|null} params.remoteState - Remote sync-state.json fetched from WebDAV
 * @param {string} params.deviceId
 * @param {string} [params.nowIso]
 */
function mergeStates({
  localGamesFull,
  localCollectionsFull,
  baseState,
  remoteState,
  deviceId,
  nowIso = new Date().toISOString()
}) {
  const baseGames = baseState?.games || {}
  const remoteGames = remoteState?.games || {}
  const remoteGameTombstones = remoteState?.tombstones?.games || {}
  const localLiteGames = {}
  for (const [id, doc] of Object.entries(localGamesFull || {})) {
    if (!doc || id.startsWith('_')) continue
    localLiteGames[id] = extractLiteGame({ ...doc, _id: id })
  }

  const allGameIds = new Set([
    ...Object.keys(baseGames),
    ...Object.keys(localLiteGames),
    ...Object.keys(remoteGames)
  ])

  const nextGames = {}
  const nextGameTombstones = { ...remoteGameTombstones }
  const toWriteLocalGames = {}
  const toDeleteLocalGames = []
  let uploadedCount = 0
  let downloadedCount = 0
  let mergedCount = 0

  for (const id of allGameIds) {
    const baseEntry = baseGames[id] || null
    const localDoc = localLiteGames[id] || null
    const remoteEntry = remoteGames[id] || null
    const remoteTombstone = remoteGameTombstones[id] || null

    const baseData = baseEntry?.data || null
    const remoteData = remoteEntry?.data || null
    const baseHash = baseData ? hashObj(baseData) : null
    const localHash = localDoc ? hashObj(localDoc) : null
    const remoteHash = remoteData ? hashObj(remoteData) : null

    if (localDoc && remoteData) {
      delete nextGameTombstones[id]
      if (localHash === remoteHash) {
        nextGames[id] = {
          data: remoteData,
          hash: remoteHash,
          updatedAt: remoteEntry.updatedAt || nowIso
        }
      } else if (baseHash && localHash === baseHash && remoteHash !== baseHash) {
        // Only remote changed -> pull
        nextGames[id] = { data: remoteData, hash: remoteHash, updatedAt: remoteEntry.updatedAt || nowIso }
        toWriteLocalGames[id] = applyLiteGameToFullDoc(localGamesFull[id], remoteData)
        downloadedCount++
      } else if (baseHash && remoteHash === baseHash && localHash !== baseHash) {
        // Only local changed -> push
        nextGames[id] = { data: localDoc, hash: localHash, updatedAt: nowIso }
        uploadedCount++
      } else {
        // Concurrent edit or initial first-time merge -> field-level 3-way merge
        const localUpdatedAt = localDoc.record.lastRunDate || nowIso
        const merged = mergeLiteGame(baseData, localDoc, remoteData, localUpdatedAt, remoteEntry.updatedAt || '')
        const mergedHash = hashObj(merged)
        nextGames[id] = { data: merged, hash: mergedHash, updatedAt: nowIso }
        if (mergedHash !== localHash) {
          toWriteLocalGames[id] = applyLiteGameToFullDoc(localGamesFull[id], merged)
        }
        if (mergedHash !== remoteHash) {
          uploadedCount++
        }
        mergedCount++
      }
    } else if (localDoc && !remoteData) {
      // Exists locally, missing remotely
      const deletedRemotely =
        Boolean(remoteTombstone) || (Boolean(baseData) && Boolean(remoteState))
      if (deletedRemotely) {
        // If local was modified after base (e.g. played more), resurrect instead of losing data
        if (baseHash && localHash !== baseHash) {
          delete nextGameTombstones[id]
          nextGames[id] = { data: localDoc, hash: localHash, updatedAt: nowIso }
          uploadedCount++
        } else {
          toDeleteLocalGames.push(id)
          nextGameTombstones[id] = remoteTombstone || nowIso
          downloadedCount++
        }
      } else {
        // Newly added locally -> push
        delete nextGameTombstones[id]
        nextGames[id] = { data: localDoc, hash: localHash, updatedAt: nowIso }
        uploadedCount++
      }
    } else if (!localDoc && remoteData) {
      // Exists remotely, missing locally
      const deletedLocally = Boolean(baseData)
      if (deletedLocally) {
        // If remote changed after base, restore locally; otherwise propagate local deletion
        if (baseHash && remoteHash !== baseHash) {
          nextGames[id] = { data: remoteData, hash: remoteHash, updatedAt: remoteEntry.updatedAt || nowIso }
          toWriteLocalGames[id] = applyLiteGameToFullDoc(null, remoteData)
          downloadedCount++
        } else {
          nextGameTombstones[id] = nowIso
          uploadedCount++
        }
      } else {
        // Newly added remotely -> pull
        nextGames[id] = { data: remoteData, hash: remoteHash, updatedAt: remoteEntry.updatedAt || nowIso }
        toWriteLocalGames[id] = applyLiteGameToFullDoc(null, remoteData)
        downloadedCount++
      }
    }
  }

  // Merge collections (3-way + union of game IDs on concurrent edit)
  const baseCols = baseState?.collections || {}
  const remoteCols = remoteState?.collections || {}
  const remoteColTombstones = remoteState?.tombstones?.collections || {}
  const localLiteCols = {}
  for (const [id, col] of Object.entries(localCollectionsFull || {})) {
    if (!col || id.startsWith('_')) continue
    localLiteCols[id] = extractLiteCollection({ ...col, _id: id })
  }

  const allColIds = new Set([
    ...Object.keys(baseCols),
    ...Object.keys(localLiteCols),
    ...Object.keys(remoteCols)
  ])
  const nextCols = {}
  const nextColTombstones = { ...remoteColTombstones }
  const toWriteLocalCols = {}
  const toDeleteLocalCols = []

  for (const id of allColIds) {
    const baseData = baseCols[id]?.data || null
    const localDoc = localLiteCols[id] || null
    const remoteEntry = remoteCols[id] || null
    const remoteData = remoteEntry?.data || null
    const remoteTombstone = remoteColTombstones[id] || null

    const baseHash = baseData ? hashObj(baseData) : null
    const localHash = localDoc ? hashObj(localDoc) : null
    const remoteHash = remoteData ? hashObj(remoteData) : null

    if (localDoc && remoteData) {
      delete nextColTombstones[id]
      if (localHash === remoteHash) {
        nextCols[id] = { data: remoteData, hash: remoteHash, updatedAt: remoteEntry.updatedAt || nowIso }
      } else if (baseHash && localHash === baseHash) {
        nextCols[id] = { data: remoteData, hash: remoteHash, updatedAt: remoteEntry.updatedAt || nowIso }
        toWriteLocalCols[id] = remoteData
        downloadedCount++
      } else if (baseHash && remoteHash === baseHash) {
        nextCols[id] = { data: localDoc, hash: localHash, updatedAt: nowIso }
        uploadedCount++
      } else {
        const pickColField = (key) => {
          const bh = baseData ? hashObj(baseData[key]) : null
          const lh = hashObj(localDoc[key])
          const rh = hashObj(remoteData[key])
          if (lh === rh) return localDoc[key]
          if (bh !== null) {
            if (lh === bh && rh !== bh) return remoteData[key]
            if (rh === bh && lh !== bh) return localDoc[key]
          }
          return (remoteEntry.updatedAt || '') > nowIso ? remoteData[key] : localDoc[key]
        }
        const mergedCol = {
          _id: localDoc._id,
          name: pickColField('name'),
          sort: pickColField('sort'),
          sortBy: pickColField('sortBy'),
          sortOrder: pickColField('sortOrder'),
          secondarySort: pickColField('secondarySort'),
          games: Array.from(new Set([...(localDoc.games || []), ...(remoteData.games || [])]))
        }
        const mh = hashObj(mergedCol)
        nextCols[id] = { data: mergedCol, hash: mh, updatedAt: nowIso }
        if (mh !== localHash) toWriteLocalCols[id] = mergedCol
        if (mh !== remoteHash) uploadedCount++
        mergedCount++
      }
    } else if (localDoc && !remoteData) {
      if (remoteTombstone || (baseData && remoteState)) {
        if (baseHash && localHash !== baseHash) {
          delete nextColTombstones[id]
          nextCols[id] = { data: localDoc, hash: localHash, updatedAt: nowIso }
          uploadedCount++
        } else {
          toDeleteLocalCols.push(id)
          nextColTombstones[id] = remoteTombstone || nowIso
        }
      } else {
        nextCols[id] = { data: localDoc, hash: localHash, updatedAt: nowIso }
        uploadedCount++
      }
    } else if (!localDoc && remoteData) {
      if (baseData && baseHash === remoteHash) {
        nextColTombstones[id] = nowIso
        uploadedCount++
      } else {
        nextCols[id] = { data: remoteData, hash: remoteHash, updatedAt: remoteEntry.updatedAt || nowIso }
        toWriteLocalCols[id] = remoteData
        downloadedCount++
      }
    }
  }

  // Prune expired tombstones (> 30 days)
  const cutoff = Date.parse(nowIso) - TOMBSTONE_RETENTION_MS
  for (const [k, ts] of Object.entries(nextGameTombstones)) {
    if (Date.parse(ts) < cutoff) delete nextGameTombstones[k]
  }
  for (const [k, ts] of Object.entries(nextColTombstones)) {
    if (Date.parse(ts) < cutoff) delete nextColTombstones[k]
  }

  const nextState = {
    schemaVersion: 1,
    updatedAt: nowIso,
    lastDeviceId: deviceId,
    games: nextGames,
    collections: nextCols,
    tombstones: {
      games: nextGameTombstones,
      collections: nextColTombstones
    }
  }

  const remoteChanged =
    !remoteState ||
    hashObj({ games: nextGames, collections: nextCols, tombstones: nextState.tombstones }) !==
      hashObj({
        games: remoteGames,
        collections: remoteCols,
        tombstones: remoteState.tombstones || { games: {}, collections: {} }
      })

  return {
    nextState,
    remoteChanged,
    toWriteLocalGames,
    toDeleteLocalGames,
    toWriteLocalCols,
    toDeleteLocalCols,
    stats: {
      totalGames: Object.keys(nextGames).length,
      uploaded: uploadedCount,
      downloaded: downloadedCount,
      merged: mergedCount
    }
  }
}

module.exports = {
  extractLiteGame,
  extractLiteCollection,
  mergeLiteGame,
  applyLiteGameToFullDoc,
  mergeStates,
  hashObj
}
