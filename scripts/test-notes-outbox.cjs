// Notes waiting to upload (notes-outbox.js). Shared by the macOS and Windows apps: keep the
// two copies identical.
//
//   node --test scripts/test-notes-outbox.cjs
//
// A quick note is on disk before anything is sent and leaves only when the server has it:
// it survives a restart, a note written under one account is not offered to another, and a
// damaged file is set aside instead of being overwritten.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createOutbox, cleanText, TEXT_MAX, HOLD_MAX } = require('../notes-outbox.js')

const A = '00000000-0000-0000-0000-00000000000a'
const B = '00000000-0000-0000-0000-00000000000b'

function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgenotes-outbox-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('text is stored the way the server stores it', () => {
  assert.equal(cleanText('  one\r\ntwo\rthree \u0007 '), 'one\ntwo\nthree')
  assert.equal(cleanText('\ttabs stay\tinside'), 'tabs stay\tinside')
  assert.equal(cleanText(42), '')
  assert.equal(cleanText(null), '')
})

test('a note is on disk as soon as it is added, and survives a restart', (t) => {
  const file = path.join(folder(t), 'nested', 'notes-outbox.json')
  const box = createOutbox(file)
  assert.equal(box.count(), 0)
  const kept = box.add('  An idea\r\nsecond line  ', A)
  assert.equal(kept.ok, true)
  assert.match(kept.ref, /^[a-f0-9]{32}$/)
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(onDisk.map((row) => [row.ref, row.text, row.account]), [[kept.ref, 'An idea\nsecond line', A]])
  assert.equal(fs.readdirSync(path.dirname(file)).length, 1, 'no temporary file is left behind')

  const again = createOutbox(file)
  assert.equal(again.count(), 1)
  assert.equal(again.next(A).ref, kept.ref)
})

test('refuses what cannot be kept, and says why', (t) => {
  const box = createOutbox(path.join(folder(t), 'notes-outbox.json'))
  assert.deepEqual(box.add('   \n ', A), { ok: false, reason: 'empty' })
  assert.deepEqual(box.add(undefined, A), { ok: false, reason: 'empty' })
  assert.deepEqual(box.add('x'.repeat(TEXT_MAX + 1), A), { ok: false, reason: 'too_long' })
  assert.equal(box.add('x'.repeat(TEXT_MAX), A).ok, true)
  assert.equal(box.count(), 1)
})

test('stops at the hold limit and keeps what it has', (t) => {
  const box = createOutbox(path.join(folder(t), 'notes-outbox.json'))
  for (let i = 0; i < HOLD_MAX; i++) assert.equal(box.add(`note ${i}`, null).ok, true)
  assert.deepEqual(box.add('one more', null), { ok: false, reason: 'full' })
  assert.equal(box.count(), HOLD_MAX)
})

test('oldest first, strictly per account, and legacy unscoped notes never leak to another account', (t) => {
  const box = createOutbox(path.join(folder(t), 'notes-outbox.json'))
  const mine = box.add('mine', A).ref
  const theirs = box.add('theirs', B).ref
  const legacy = box.add('legacy unscoped', null).ref
  assert.equal(box.next(A).ref, mine)
  assert.equal(box.next(B).ref, theirs)
  assert.equal(box.next(null), null, 'signed out gets no notes')
  assert.equal(box.count(A), 1)
  assert.equal(box.count(B), 1)
  assert.equal(box.count(null), 0)
  assert.equal(box.list(A).length, 1)
  assert.equal(box.list(B).length, 1)
  assert.equal(box.remove(mine), true)
  assert.equal(box.next(A), null, 'legacy unscoped note must never be handed to account A')
  assert.equal(box.next(B).ref, theirs)
  assert.equal(box.remove(theirs), true)
  assert.equal(box.next(B), null, 'legacy unscoped note must never be handed to account B')
  assert.equal(box.count(), 1, 'legacy unscoped note remains untouched on disk')
  assert.equal(box.remove(legacy), true)
  assert.equal(box.count(), 0)
  assert.equal(box.remove('not-a-ref'), false)
})

test('a file that cannot be read is set aside, not overwritten', (t) => {
  const dir = folder(t)
  const file = path.join(dir, 'notes-outbox.json')
  fs.writeFileSync(file, '[{"ref":"abc","text":"half a no')
  const box = createOutbox(file)
  assert.equal(box.count(), 0)
  const aside = fs.readdirSync(dir).filter((name) => name.startsWith('notes-outbox.json.unreadable-'))
  assert.equal(aside.length, 1)
  assert.equal(fs.readFileSync(path.join(dir, aside[0]), 'utf8'), '[{"ref":"abc","text":"half a no')
  assert.equal(box.add('a new note', A).ok, true)
})

test('rows that are not notes are ignored on load', (t) => {
  const file = path.join(folder(t), 'notes-outbox.json')
  const good = 'a'.repeat(32)
  fs.writeFileSync(file, JSON.stringify([
    { ref: good, text: 'kept', at: 5, account: A },
    { ref: 'short', text: 'bad ref' },
    { ref: 'b'.repeat(32), text: '   ' },
    null,
    'text',
  ]))
  const box = createOutbox(file)
  assert.deepEqual(box.list(), [{ ref: good, text: 'kept', at: 5, account: A }])
})

test('when the disk refuses the write, the note is not reported as kept', (t) => {
  const dir = folder(t)
  // The folder the file belongs in cannot be made: a file has its name.
  fs.writeFileSync(path.join(dir, 'in-the-way'), '')
  const box = createOutbox(path.join(dir, 'in-the-way', 'notes-outbox.json'))
  assert.deepEqual(box.add('cannot be written', A), { ok: false, reason: 'disk' })
  assert.equal(box.count(), 0)
})
