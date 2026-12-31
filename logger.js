'use strict'

const fs = require('fs')
const path = require('path')

const MAX_LOG_LINES = 2000
const LINE_RE = /^\[([^\]]+)\]\s+\[([A-Z]+)\]\s?(.*)$/

function formatDateTime(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function formatLogLine(level, message, date = new Date()) {
  const lv = String(level || 'INFO').toUpperCase()
  const cleanMsg = String(message ?? '').replace(/\r?\n/g, ' | ')
  return `[${formatDateTime(date)}] [${lv}] ${cleanMsg}`
}

function parseLogLine(line) {
  const raw = String(line || '')
  const m = raw.match(LINE_RE)
  if (!m) {
    return { timestamp: '', level: 'INFO', message: raw, raw }
  }
  return {
    timestamp: m[1],
    level: m[2],
    message: m[3],
    raw
  }
}

class FileLogger {
  constructor(filePath, maxLines = MAX_LOG_LINES) {
    this.filePath = filePath
    this.maxLines = maxLines
  }

  ensureDir() {
    const dir = path.dirname(this.filePath)
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
    }
  }

  readEntries() {
    if (!fs.existsSync(this.filePath)) return []
    const content = fs.readFileSync(this.filePath, 'utf-8')
    if (!content.trim()) return []
    return content
      .split(/\r?\n/)
      .filter((l) => l.length > 0)
      .map(parseLogLine)
  }

  append(level, message, date = new Date()) {
    this.ensureDir()
    const raw = formatLogLine(level, message, date)
    fs.appendFileSync(this.filePath, raw + '\n', 'utf-8')
    this.trimIfNeeded()
    return parseLogLine(raw)
  }

  trimIfNeeded() {
    try {
      const content = fs.readFileSync(this.filePath, 'utf-8')
      const lines = content.split(/\r?\n/).filter((l) => l.length > 0)
      if (lines.length > this.maxLines) {
        const kept = lines.slice(-this.maxLines).join('\n') + '\n'
        fs.writeFileSync(this.filePath, kept, 'utf-8')
      }
    } catch {
      // ignore trim error
    }
  }

  clear() {
    this.ensureDir()
    fs.writeFileSync(this.filePath, '', 'utf-8')
  }
}

module.exports = {
  MAX_LOG_LINES,
  formatDateTime,
  formatLogLine,
  parseLogLine,
  FileLogger
}
