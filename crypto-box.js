'use strict'

const crypto = require('crypto')

const SCHEMA_VERSION = 1

function deriveKey(password, salt) {
  return crypto.scryptSync(String(password), salt, 32)
}

function encryptJson(payload, password) {
  if (!password) throw new Error('加密密码不能为空')
  const salt = crypto.randomBytes(16)
  const iv = crypto.randomBytes(12)
  const key = deriveKey(password, salt)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf-8')
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()

  return {
    schemaVersion: SCHEMA_VERSION,
    alg: 'aes-256-gcm',
    kdf: 'scrypt',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    updatedAt: new Date().toISOString()
  }
}

function decryptJson(envelope, password) {
  if (!envelope || envelope.alg !== 'aes-256-gcm') {
    throw new Error('不支持的加密配置格式')
  }
  if (!password) throw new Error('解密密码不能为空')
  const salt = Buffer.from(envelope.salt, 'base64')
  const iv = Buffer.from(envelope.iv, 'base64')
  const tag = Buffer.from(envelope.tag, 'base64')
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64')

  const key = deriveKey(password, salt)
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  return JSON.parse(plaintext.toString('utf-8'))
}

/**
 * Merge local collected plugin configs with decrypted remote plugin configs.
 * Per pluginId: pick the newer updatedAt; if one side has empty accessToken and
 * the other has a non-empty accessToken, prefer the one with a token.
 */
function mergePluginConfigs(localMap, remoteMap) {
  const merged = {}
  const allIds = new Set([...Object.keys(localMap || {}), ...Object.keys(remoteMap || {})])
  let remoteNeedsUpload = false

  for (const id of allIds) {
    const loc = localMap?.[id] || null
    const rem = remoteMap?.[id] || null

    if (loc && !rem) {
      merged[id] = loc
      remoteNeedsUpload = true
    } else if (!loc && rem) {
      merged[id] = rem
    } else if (loc && rem) {
      const locTs = Date.parse(loc.updatedAt || '') || 0
      const remTs = Date.parse(rem.updatedAt || '') || 0
      const locHasToken = Boolean(loc.data?.accessToken)
      const remHasToken = Boolean(rem.data?.accessToken)

      if (!locHasToken && remHasToken) {
        merged[id] = rem
      } else if (locHasToken && !remHasToken) {
        merged[id] = loc
        remoteNeedsUpload = true
      } else if (locTs > remTs) {
        merged[id] = loc
        if (JSON.stringify(loc.data) !== JSON.stringify(rem.data)) {
          remoteNeedsUpload = true
        }
      } else {
        merged[id] = rem
      }
    }
  }

  return { merged, remoteNeedsUpload }
}

module.exports = {
  encryptJson,
  decryptJson,
  mergePluginConfigs
}
