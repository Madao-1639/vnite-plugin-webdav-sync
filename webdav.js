'use strict'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Process-level cache of remote directories already confirmed to exist (`${baseUrl}::${dir}`).
const ensuredDirCache = new Set()

/**
 * Filter and normalize an ETag for strict If-Match / If-None-Match comparison (RFC 9110).
 * Returns null if the ETag is missing, weak (W/...), or polluted by content-encoding suffixes
 * (e.g. Apache mod_deflate "-gzip" / "-br" / "-deflate").
 */
function normalizeStrongEtag(etag) {
  if (!etag || typeof etag !== 'string') return null
  const trimmed = etag.trim()
  if (!trimmed) return null
  if (/^w\//i.test(trimmed)) return null
  if (/(?:-gzip|-br|-deflate)"?$/i.test(trimmed)) return null
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed
  }
  return `"${trimmed.replace(/^"+|"+$/g, '')}"`
}

function getParentDir(relPath) {
  const parts = String(relPath || '')
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .filter(Boolean)
  if (parts.length <= 1) return ''
  return parts.slice(0, -1).join('/')
}

class WebDAVClient {
  constructor({ serverUrl, username, password, maxRetries = 4, onRetry = null }) {
    if (!serverUrl) throw new Error('WebDAV serverUrl 不能为空')
    this.baseUrl = serverUrl.endsWith('/') ? serverUrl : `${serverUrl}/`
    this.authHeader = 'Basic ' + Buffer.from(`${username}:${password}`, 'utf-8').toString('base64')
    this.maxRetries = maxRetries
    this.onRetry = typeof onRetry === 'function' ? onRetry : null
  }

  resolveUrl(relPath) {
    const clean = String(relPath || '')
      .replace(/^\/+/, '')
      .split('/')
      .filter(Boolean)
      .map((seg) => encodeURIComponent(seg))
      .join('/')
    return `${this.baseUrl}${clean}`
  }

  async request(method, relPath, { body, headers = {}, allowStatuses = [] } = {}) {
    const url = this.resolveUrl(relPath)
    let attempt = 0
    while (true) {
      attempt++
      const res = await fetch(url, {
        method,
        headers: {
          Authorization: this.authHeader,
          'User-Agent': 'vnite-plugin-webdav-sync/1.0.0',
          ...headers
        },
        body
      })

      if (res.ok || allowStatuses.includes(res.status)) {
        return res
      }

      if ((res.status === 429 || res.status === 503 || res.status === 502) && attempt <= this.maxRetries) {
        const retryAfter = Number(res.headers.get('retry-after'))
        const delayMs = Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : Math.min(15000, 1000 * Math.pow(2, attempt))
        if (this.onRetry) {
          try {
            this.onRetry({
              method,
              relPath,
              status: res.status,
              attempt,
              maxRetries: this.maxRetries,
              delayMs
            })
          } catch {
            // ignore callback errors
          }
        }
        await sleep(delayMs)
        continue
      }

      const text = await res.text().catch(() => '')
      const err = new Error(`WebDAV ${method} ${relPath} failed: HTTP ${res.status} ${text.slice(0, 200)}`)
      err.status = res.status
      throw err
    }
  }

  async ensureDir(dirPath, { force = false } = {}) {
    const parts = String(dirPath || '')
      .replace(/^\/+|\/+$/g, '')
      .split('/')
      .filter(Boolean)
    let current = ''
    for (const part of parts) {
      current = current ? `${current}/${part}` : part
      const cacheKey = `${this.baseUrl}::${current}`
      if (!force && ensuredDirCache.has(cacheKey)) {
        continue
      }
      // 201 Created, 405 Method Not Allowed (already exists), 301/409
      await this.request('MKCOL', `${current}/`, {
        allowStatuses: [200, 201, 204, 301, 405]
      })
      ensuredDirCache.add(cacheKey)
    }
  }

  invalidateDirCache(dirPath) {
    const clean = String(dirPath || '').replace(/^\/+|\/+$/g, '')
    if (!clean) return
    const prefix = `${this.baseUrl}::${clean}`
    for (const key of Array.from(ensuredDirCache)) {
      if (key === prefix || key.startsWith(`${prefix}/`)) {
        ensuredDirCache.delete(key)
      }
    }
  }

  async getJson(relPath, { ifNoneMatch } = {}) {
    // Request identity encoding so servers/proxies (e.g. Apache mod_deflate, Nginx gzip)
    // return the canonical strong ETag instead of a weak or "-gzip" suffixed ETag.
    const headers = { 'Accept-Encoding': 'identity' }
    const strongIfNoneMatch = normalizeStrongEtag(ifNoneMatch)
    if (strongIfNoneMatch) {
      headers['If-None-Match'] = strongIfNoneMatch
    }
    const res = await this.request('GET', relPath, {
      headers,
      allowStatuses: [304, 404]
    })
    if (res.status === 304) {
      return {
        exists: true,
        notModified: true,
        data: null,
        etag: res.headers.get('etag') || strongIfNoneMatch
      }
    }
    if (res.status === 404) {
      return { exists: false, notModified: false, data: null, etag: null }
    }
    const text = await res.text()
    const etag = res.headers.get('etag')
    if (!text.trim()) {
      return { exists: false, notModified: false, data: null, etag }
    }
    return { exists: true, notModified: false, data: JSON.parse(text), etag }
  }

  async putJson(relPath, data, { etag } = {}) {
    const headers = { 'Content-Type': 'application/json; charset=utf-8' }
    const strongEtag = normalizeStrongEtag(etag)
    if (strongEtag) {
      headers['If-Match'] = strongEtag
    }
    const body = JSON.stringify(data, null, 2)
    let res = await this.request('PUT', relPath, {
      body,
      headers,
      allowStatuses: [404, 409, 412]
    })
    if (res.status === 404 || res.status === 409) {
      const parentDir = getParentDir(relPath)
      if (parentDir && ensuredDirCache.has(`${this.baseUrl}::${parentDir}`)) {
        this.invalidateDirCache(parentDir)
        await this.ensureDir(parentDir, { force: true })
        res = await this.request('PUT', relPath, {
          body,
          headers,
          allowStatuses: [412]
        })
      } else {
        const text = await res.text().catch(() => '')
        const err = new Error(`WebDAV PUT ${relPath} failed: HTTP ${res.status} ${text.slice(0, 200)}`)
        err.status = res.status
        throw err
      }
    }
    if (res.status === 412) {
      const err = new Error('WebDAV precondition failed (ETag mismatch): 远端在同步期间已更新')
      err.code = 'ETAG_MISMATCH'
      throw err
    }
    return { etag: res.headers.get('etag') }
  }

  async listFiles(dirPath) {
    const clean = String(dirPath || '').replace(/^\/+|\/+$/g, '')
    const res = await this.request('PROPFIND', clean ? `${clean}/` : '', {
      headers: { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' },
      body: '<?xml version="1.0" encoding="utf-8"?><propfind xmlns="DAV:"><prop><displayname/></prop></propfind>',
      allowStatuses: [207, 404]
    })
    if (res.status === 404) return []
    const xml = await res.text()
    const hrefs = []
    const regex = /<(?:[a-zA-Z0-9_-]+:)?href>([^<]+)<\/(?:[a-zA-Z0-9_-]+:)?href>/gi
    let match
    while ((match = regex.exec(xml)) !== null) {
      const decoded = decodeURIComponent(match[1])
      if (decoded.endsWith('/')) continue
      const name = decoded.split('/').filter(Boolean).pop()
      if (name) hrefs.push(name)
    }
    return Array.from(new Set(hrefs))
  }

  async deleteFile(relPath) {
    await this.request('DELETE', relPath, { allowStatuses: [200, 204, 404] })
  }

  async exists(relPath) {
    const res = await this.request('HEAD', relPath, { allowStatuses: [404] })
    return res.status !== 404
  }

  async getBinary(relPath) {
    const res = await this.request('GET', relPath, { allowStatuses: [404] })
    if (res.status === 404) return null
    const ab = await res.arrayBuffer()
    return Buffer.from(ab)
  }

  async putBinary(relPath, buffer, contentType = 'application/octet-stream') {
    const headers = { 'Content-Type': contentType }
    const res = await this.request('PUT', relPath, {
      body: buffer,
      headers,
      allowStatuses: [404, 409]
    })
    if (res.status === 404 || res.status === 409) {
      const parentDir = getParentDir(relPath)
      if (parentDir && ensuredDirCache.has(`${this.baseUrl}::${parentDir}`)) {
        this.invalidateDirCache(parentDir)
        await this.ensureDir(parentDir, { force: true })
        await this.request('PUT', relPath, { body: buffer, headers })
        return
      }
      const text = await res.text().catch(() => '')
      const err = new Error(`WebDAV PUT ${relPath} failed: HTTP ${res.status} ${text.slice(0, 200)}`)
      err.status = res.status
      throw err
    }
  }
}

module.exports = { WebDAVClient, normalizeStrongEtag, ensuredDirCache }
