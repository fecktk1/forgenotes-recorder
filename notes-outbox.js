// Notes waiting to upload. Shared by the macOS and Windows apps: keep the two copies
// identical.
//
// A quick note is written here the moment Enter is pressed, before anything is sent, so it
// survives a dropped connection, being signed out, a crash or a quit. The recorder page
// uploads each one and it is removed only when the server has it. Nothing is ever dropped
// because an upload failed: a note leaves this file by being stored, and no other way.
//
// One small JSON file in the app's own data folder, replaced whole (written beside itself,
// then renamed) so a crash mid-write leaves the last good copy.
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const TEXT_MAX = 20000 // the server's limit for one entry
const HOLD_MAX = 500 // notes kept waiting; reaching it means uploads have failed for a long time

// One newline style, no control characters, no space at either end: what the server stores.
function cleanText(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim()
}

function createOutbox(file) {
  let items = null

  function load() {
    if (items) return items
    items = []
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (Array.isArray(parsed)) {
        for (const row of parsed) {
          if (!row || typeof row.ref !== 'string' || !/^[a-f0-9]{32}$/.test(row.ref)) continue
          const text = cleanText(row.text)
          if (!text) continue
          items.push({
            ref: row.ref,
            text: text.slice(0, TEXT_MAX),
            at: Number.isFinite(row.at) ? row.at : Date.now(),
            account: typeof row.account === 'string' && row.account ? row.account : null,
          })
        }
      }
    } catch (e) {
      // No file yet. A file that cannot be read is set aside, never overwritten: it may
      // hold notes, and a person can still open it.
      if (e && e.code !== 'ENOENT') {
        try { fs.renameSync(file, `${file}.unreadable-${Date.now()}`) } catch { /* left where it is */ }
      }
    }
    return items
  }

  function save() {
    const temp = `${file}.${process.pid}.tmp`
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(temp, JSON.stringify(items), { mode: 0o600 })
    fs.renameSync(temp, file)
  }

  return {
    // Keeps the note and answers { ok: true, ref }, or says why not:
    // 'empty', 'too_long' (over the server's limit), 'full', 'disk' (could not be written).
    add(value, account) {
      const text = cleanText(value)
      if (!text) return { ok: false, reason: 'empty' }
      if (text.length > TEXT_MAX) return { ok: false, reason: 'too_long' }
      const list = load()
      if (list.length >= HOLD_MAX) return { ok: false, reason: 'full' }
      const item = { ref: crypto.randomBytes(16).toString('hex'), text, at: Date.now(), account: typeof account === 'string' && account ? account : null }
      list.push(item)
      try {
        save()
      } catch {
        list.pop()
        return { ok: false, reason: 'disk' }
      }
      return { ok: true, ref: item.ref }
    },
    // The server has it.
    remove(ref) {
      const list = load()
      const index = list.findIndex((item) => item.ref === ref)
      if (index < 0) return false
      const [gone] = list.splice(index, 1)
      try {
        save()
      } catch {
        // Still on disk: it is sent again next time, and the server stores a note once per ref.
        list.splice(index, 0, gone)
        return false
      }
      return true
    },
    // The oldest note this account may upload: its own, or one written while signed out.
    next(account, skip) {
      return load().find((item) => (!item.account || item.account === account) && !(skip && skip.has(item.ref))) || null
    },
    count: () => load().length,
    list: () => load().map((item) => ({ ...item })),
  }
}

module.exports = { createOutbox, cleanText, TEXT_MAX, HOLD_MAX }
