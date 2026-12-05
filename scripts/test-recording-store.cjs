const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { recordingStore, normalizeRecordingScope, recordingScopeDir } = require('../recording-store')

const USER_A = '11111111-1111-4111-8111-111111111111'
const USER_B = '22222222-2222-4222-8222-222222222222'

test('checkpoints survive restart, concurrent tracks, upload, and conflicts', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'forgenotes-store-test-'))
  try {
    const store = recordingStore(root)
    const segment = (track, seq) => ({ track, seq, startOffsetMs: seq*60000, durationMs: 60000, data: new Uint8Array([1,2,3,seq]).buffer })
    await Promise.all(['mic','system'].flatMap(track => [0,1].map(seq => store.checkpoint('recording1',{title:'Test'},segment(track,seq)))))
    const restarted = recordingStore(root)
    assert.equal((await restarted.playback('recording1')).files.length,4)
    assert.equal((await restarted.metadata('recording1')).durationSec,120,'dual tracks count once')
    await restarted.checkpoint('recording1',{},segment('mic',0))
    assert.equal((await restarted.metadata('recording1')).segments.length,4,'retry is idempotent')
    await assert.rejects(()=>restarted.checkpoint('recording1',{}, {...segment('mic',0),data:new Uint8Array([9]).buffer}),/checkpoint_conflict/)
    await restarted.update('recording1',{state:'uploaded',sessionId:'server1'})
    assert.equal((await restarted.playback('recording1')).files.length,4,'upload retains local audio')
    await fs.writeFile(path.join(root,'recording1','mic-0001.webm'),new Uint8Array([1]))
    await assert.rejects(()=>restarted.playback('recording1'),/segment_incomplete/)
    assert.throws(()=>restarted.directory('../escape'),/invalid_local_id/)
    await fs.writeFile(path.join(root,'recording1','meta.json'),'{broken')
    await assert.rejects(()=>restarted.metadata('recording1'),SyntaxError)
  } finally {
    assert.ok(root.startsWith(path.resolve(os.tmpdir())+path.sep+'forgenotes-store-test-'))
    await fs.rm(root,{recursive:true,force:true})
  }
})

test('F-24: atomic write uses unique temp files, retries transient Windows rename locks, and cleans up on permanent failure', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'forgenotes-store-retry-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))

  let attempts = 0
  const seenTemps = new Set()
  const flakyStore = recordingStore(root, {
    renameRetryDelaysMs: [1, 1, 1],
    sleep: async () => {},
    rename: async (src, dst) => {
      seenTemps.add(path.basename(src))
      attempts += 1
      if (attempts <= 2) {
        const err = new Error('locked by scanner')
        err.code = attempts === 1 ? 'EPERM' : 'EBUSY'
        throw err
      }
      return fs.rename(src, dst)
    },
  })

  await flakyStore.checkpoint('rec_retry', { title: 'Retry test' }, {
    track: 'mic', seq: 0, startOffsetMs: 0, durationMs: 5000, data: new Uint8Array([4, 5, 6]).buffer,
  })
  assert.ok(attempts >= 3, 'transient EPERM/EBUSY retried and succeeded')
  for (const name of seenTemps) {
    assert.match(name, /\.\d+\.[a-f0-9]{12}\.partial$/, 'temp file name is unique per write')
  }
  const files = await fs.readdir(path.join(root, 'rec_retry'))
  assert.equal(files.some((f) => f.endsWith('.partial')), false, 'no partial temp files left behind')

  // Permanent failure cleans up its temp file.
  const brokenStore = recordingStore(root, {
    renameRetryDelaysMs: [1],
    sleep: async () => {},
    rename: async () => {
      const err = new Error('permanent lock')
      err.code = 'EPERM'
      throw err
    },
  })
  await assert.rejects(() => brokenStore.finish('rec_retry', { stopReason: 'manual' }), /permanent lock/)
  const afterFail = await fs.readdir(path.join(root, 'rec_retry'))
  assert.equal(afterFail.some((f) => f.endsWith('.partial')), false, 'failed rename cleans up partial temp file')
})

test('F-23: recordings are strictly isolated per user ID and legacy unscoped directories do not leak', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'forgenotes-store-scope-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))

  assert.equal(normalizeRecordingScope(null), null)
  assert.equal(normalizeRecordingScope('../escape'), null)
  assert.equal(normalizeRecordingScope('local'), 'local')
  assert.equal(normalizeRecordingScope(USER_A.toUpperCase()), USER_A)
  assert.throws(() => recordingScopeDir(root, '../escape'), /invalid_recording_scope/)

  // Legacy unscoped recording directly under recordings/rec_legacy.
  const legacyDir = path.join(root, 'rec_legacy')
  await fs.mkdir(legacyDir, { recursive: true })
  await fs.writeFile(path.join(legacyDir, 'meta.json'), JSON.stringify({ title: 'Legacy secret', state: 'saved' }))

  const storeA = recordingStore(recordingScopeDir(root, USER_A))
  const storeB = recordingStore(recordingScopeDir(root, USER_B))
  const storeLocal = recordingStore(recordingScopeDir(root, 'local'))

  await storeA.checkpoint('rec_a', { title: 'User A call', createdAt: '2026-12-01T10:00:00Z' }, {
    track: 'mic', seq: 0, startOffsetMs: 0, durationMs: 3000, data: new Uint8Array([1, 2]).buffer,
  })
  await storeB.checkpoint('rec_b', { title: 'User B call', createdAt: '2026-12-01T11:00:00Z' }, {
    track: 'mic', seq: 0, startOffsetMs: 0, durationMs: 3000, data: new Uint8Array([3, 4]).buffer,
  })

  assert.deepEqual((await storeA.list()).map((r) => r.localId), ['rec_a'])
  assert.deepEqual((await storeB.list()).map((r) => r.localId), ['rec_b'])
  assert.deepEqual(await storeLocal.list(), [], 'local mode sees neither users nor legacy unscoped recordings')
})
