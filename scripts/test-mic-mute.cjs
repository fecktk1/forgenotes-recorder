// Mute my microphone (renderer/mic-mute.js): the muted stretches and what is sent, keeping
// them through a crash, the stop-on-silence decisions, the recording clock with a muted
// stretch in it, and the check for digital silence. Shared by the macOS and Windows apps:
// keep the two copies identical.
//
//   node --test scripts/test-mic-mute.cjs
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const M = require('../renderer/mic-mute.js')
const { createCaptureClock } = require('../renderer/capture-clock.js')
const S = require('../renderer/silence.js')
const { recordingStore, finishDetails } = require('../recording-store')

test('only an Online call recording can be muted', () => {
  assert.equal(M.canMute('remote_dual_track'), true)
  assert.equal(M.canMute('room_single_mic'), false)
  assert.equal(M.canMute(undefined), false)
})

test('the words said while muted match whether call audio is being recorded', () => {
  assert.equal(M.mutedSentence(true), 'Microphone muted. Call audio is still recording.')
  assert.equal(M.mutedSentence(false), 'Microphone muted. Nothing is being recorded.')
  assert.match(M.armedSentence(true), /starts muted\. Call audio still records\.$/)
  assert.match(M.armedSentence(false), /Nothing is recorded until you unmute\.$/)
  // Call audio not settled yet (asked for after Start, or still being checked before it): the
  // sentence makes no claim about it either way.
  assert.equal(M.mutedSentence('live'), 'Microphone muted. Call audio is still recording.')
  assert.equal(M.mutedSentence('none'), 'Microphone muted. Nothing is being recorded.')
  assert.equal(M.mutedSentence('starting'), 'Microphone muted.')
  assert.equal(M.armedSentence('checking'), 'Your microphone starts muted.')
  for (const text of [M.mutedSentence('starting'), M.armedSentence('checking')]) assert.doesNotMatch(text, /call audio|nothing/i)
  for (const text of [M.mutedSentence(true), M.mutedSentence(false), M.armedSentence(true), M.armedSentence(false)]) {
    assert.doesNotMatch(text, new RegExp('[\\u2013\\u2014]'), 'no dashes in the copy')
  }
})

test('muted with no call audio, no warning claims the microphone is being recorded', () => {
  // The sentences the two apps say about missing call audio, word for word.
  const said = [
    ['Call audio: NOT captured, mic only', 'Call audio: NOT captured'],
    ['Windows returned no call audio. Recording the microphone only. Make sure the call plays through your DEFAULT Windows output device.',
      'Windows returned no call audio. Make sure the call plays through your DEFAULT Windows output device.'],
    ['System audio was unavailable (NotAllowedError: refused). Recording the microphone only.', 'System audio was unavailable (NotAllowedError: refused).'],
    ['Call audio was not available after the computer woke up. Recording the microphone only.', 'Call audio was not available after the computer woke up.'],
    ['Only your microphone is being recorded so far. macOS has not answered yet.', 'macOS has not answered yet.'],
    ['macOS is not giving ForgeNotes the call audio, so only your microphone is being recorded. To fix it, stop this recording.', 'macOS is not giving ForgeNotes the call audio. To fix it, stop this recording.'],
    ['The BlackHole input is not delivering audio, so only your microphone is being recorded. Check that BlackHole 2ch is installed.', 'The BlackHole input is not delivering audio. Check that BlackHole 2ch is installed.'],
    ['Call audio stopped. ForgeNotes is reconnecting it; your microphone is still being recorded.', 'Call audio stopped. ForgeNotes is reconnecting it.'],
    ['The microphone and the call-audio source are both “BlackHole 2ch”, so it is recorded once, as your microphone. Pick the microphone you speak into above.',
      'The microphone and the call-audio source are both “BlackHole 2ch”. Pick the microphone you speak into above.'],
  ]
  for (const [before, after] of said) {
    assert.match(before, M.MIC_CLAIM, `the claim is recognised in: ${before}`)
    assert.equal(M.withoutMicClaim(before), after)
    assert.doesNotMatch(M.withoutMicClaim(before), M.MIC_CLAIM)
  }
  // Other words are left exactly as they are.
  for (const other of ['Call audio: capturing', 'Saved on this device. Play or upload it from Recordings.', '']) assert.equal(M.withoutMicClaim(other), other)
})

test('every sentence in this app that says only the microphone is recorded is covered', () => {
  // Read the app's own sources: a new warning that makes the claim must be taught to
  // withoutMicClaim, or listed here as one that can never be shown while muted.
  const neverWhileMuted = [
    'Room microphone only', // In person: nothing to mute
    'None (microphone only)', // a menu choice before Start
    'This recording has no call audio: only your microphone was recorded.', // after Stop
  ]
  const root = path.join(__dirname, '..', 'renderer')
  const files = ['app.js', 'system-audio.js'].map((name) => path.join(root, name)).filter((file) => require('node:fs').existsSync(file))
  let checked = 0
  for (const file of files) {
    for (const line of require('node:fs').readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (/^\s*\/\//.test(line)) continue
      for (const match of line.matchAll(/(['`])((?:\\.|(?!\1).)*)\1/g)) {
        const literal = match[2].replace(/\$\{[^}]*\}/g, 'X')
        if (!M.MIC_CLAIM.test(literal) || neverWhileMuted.some((ok) => literal.includes(ok))) continue
        checked += 1
        assert.doesNotMatch(M.withoutMicClaim(literal), M.MIC_CLAIM, `${path.basename(file)}: ${literal}`)
      }
    }
  }
  assert.ok(checked >= 3, `found the app's call-audio warnings (${checked})`)
})

test('after Stop with no call audio, the summary counts the kept muted stretches', () => {
  const spans = [{ start_ms: 0, end_ms: 150000 }, { start_ms: 160000, end_ms: null }]
  assert.equal(M.mutedMsOf(spans, 200000), 190000, 'a stretch left running ends with the recording')
  assert.equal(M.mutedMsOf([], 200000), 0)
  assert.equal(M.mutedMsOf(null, 200000), 0)
  // Never muted: the app's own sentence stands.
  assert.equal(M.noCallAudioHead({ mutedMs: 0, lengthMs: 60000 }), null)
  // Muted for part of it: how long, in words, and no claim that the microphone was recorded then.
  const part = M.noCallAudioHead({ mutedMs: 190000, lengthMs: 200000 })
  assert.equal(part, 'This recording has no call audio, and your microphone was muted for 3 minutes of it. Only the time it was unmuted was recorded.')
  assert.doesNotMatch(part, /only your microphone was recorded/i)
  assert.match(M.noCallAudioHead({ mutedMs: 45000, lengthMs: 90000 }), /muted for 45 seconds of it/)
  // Muted throughout: nothing was recorded, said plainly.
  for (const lengthMs of [200000, 200100]) {
    assert.equal(M.noCallAudioHead({ mutedMs: 200000, lengthMs }), 'Nothing was recorded: your microphone was muted for the whole recording and there was no call audio.')
  }
  assert.equal(M.lengthInWords(3725000), '1 hour 2 minutes')
  assert.equal(M.lengthInWords(1000), '1 second')
})

test('the setting is off unless chosen, and an unreadable store is off', () => {
  const store = new Map()
  const storage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) }
  assert.equal(M.readStartMuted(storage), false)
  M.saveStartMuted(true, storage)
  assert.equal(store.get(M.START_MUTED_KEY), 'true')
  assert.equal(M.readStartMuted(storage), true)
  M.saveStartMuted(false, storage)
  assert.equal(M.readStartMuted(storage), false)
  const broken = { getItem() { throw new Error('blocked') }, setItem() { throw new Error('blocked') } }
  assert.equal(M.readStartMuted(broken), false)
  assert.doesNotThrow(() => M.saveStartMuted(true, broken))
  assert.equal(M.readStartMuted(null), false)
})

test('muting and unmuting keep one stretch each, on the recording clock', () => {
  const spans = M.createMuteSpans()
  assert.equal(spans.muted(), false)
  assert.equal(spans.unmute(500), false, 'unmuting what is not muted changes nothing')
  assert.equal(spans.mute(1200.4), true)
  assert.equal(spans.mute(1500), false, 'muting twice is one stretch')
  assert.equal(spans.muted(), true)
  assert.deepEqual(spans.spans(), [{ start_ms: 1200, end_ms: null }], 'a running stretch has no end yet')
  assert.equal(spans.mutedMs(2200), 1000)
  assert.equal(spans.unmute(4000), true)
  assert.deepEqual(spans.spans(), [{ start_ms: 1200, end_ms: 4000 }])
  // Muted again where it was unmuted: still one stretch.
  spans.mute(4000)
  spans.unmute(5000)
  assert.deepEqual(spans.spans(), [{ start_ms: 1200, end_ms: 5000 }])
  // A mute and unmute at the same moment leave nothing behind.
  spans.mute(7000)
  spans.unmute(7000)
  assert.deepEqual(spans.spans(), [{ start_ms: 1200, end_ms: 5000 }])
  // Stop while muted: the stretch ends with the recording.
  spans.mute(9000)
  assert.equal(spans.close(12000), true)
  assert.equal(spans.muted(), false)
  assert.deepEqual(spans.spans(), [{ start_ms: 1200, end_ms: 5000 }, { start_ms: 9000, end_ms: 12000 }])
  assert.equal(spans.mutedMs(20000), 6800)
  // A copy: changing what was handed out changes nothing kept.
  spans.spans()[0].end_ms = 1
  assert.equal(spans.spans()[0].end_ms, 5000)
})

test('a recording that starts muted has a stretch from 0', () => {
  const spans = M.createMuteSpans()
  spans.mute(0)
  spans.unmute(30000)
  assert.deepEqual(spans.spans(), [{ start_ms: 0, end_ms: 30000 }])
})

test('stretches read back from disk are cleaned, and a running one carries on', () => {
  const restored = M.createMuteSpans([{ start_ms: 5000, end_ms: null }, { start_ms: 1000, end_ms: 2000 }, { start_ms: 'x' }, null, { start_ms: 3, end_ms: 1 }])
  assert.equal(restored.muted(), true)
  restored.unmute(8000)
  assert.deepEqual(restored.spans(), [{ start_ms: 1000, end_ms: 2000 }, { start_ms: 5000, end_ms: 8000 }])
  // Only the last stretch can be running.
  assert.deepEqual(M.createMuteSpans([{ start_ms: 1, end_ms: null }, { start_ms: 9, end_ms: 10 }]).spans(), [{ start_ms: 9, end_ms: 10 }])
  assert.deepEqual(M.cleanSpans('nope'), [])
  assert.deepEqual(M.cleanSpans([{ start_ms: -5, end_ms: 3 }, { start_ms: 2, end_ms: true }, { start_ms: 4.6, end_ms: 9.2 }]), [{ start_ms: 5, end_ms: 9 }])
})

test('mic_muted_spans: always an array, closed, cut to the recording, merged', () => {
  const files = [{ track: 'mic', startOffsetMs: 0, durationMs: 60000 }, { track: 'system', startOffsetMs: 0, durationMs: 60000 }, { track: 'mic', startOffsetMs: 60000, durationMs: 15000 }]
  const call = { capture_profile: 'remote_dual_track' }
  assert.deepEqual(M.finalizeMutedSpans({ ...call }, files), [], 'never muted: []')
  assert.deepEqual(M.finalizeMutedSpans({ ...call, micMutedSpans: [] }, files), [])
  assert.deepEqual(M.finalizeMutedSpans(null, files), [])
  assert.deepEqual(M.finalizeMutedSpans({ capture_profile: 'room_single_mic', micMutedSpans: [{ start_ms: 0, end_ms: 100 }] }, files), [], 'In person: []')
  // A crash while muted: the running stretch ends where the recording ends (75 s).
  assert.deepEqual(M.finalizeMutedSpans({ ...call, micMutedSpans: [{ start_ms: 10000, end_ms: 20000 }, { start_ms: 50000, end_ms: null }] }, files),
    [{ start_ms: 10000, end_ms: 20000 }, { start_ms: 50000, end_ms: 75000 }])
  // Overlapping and touching stretches become one; anything past the end is cut.
  assert.deepEqual(M.finalizeMutedSpans({ ...call, micMutedSpans: [{ start_ms: 0, end_ms: 5000 }, { start_ms: 4000, end_ms: 9000 }, { start_ms: 9000, end_ms: 9500 }, { start_ms: 74000, end_ms: 90000 }, { start_ms: 80000, end_ms: 85000 }] }, files),
    [{ start_ms: 0, end_ms: 9500 }, { start_ms: 74000, end_ms: 75000 }])
  // Without segment files, the segments in meta.json, else durationSec.
  assert.deepEqual(M.finalizeMutedSpans({ ...call, segments: files, micMutedSpans: [{ start_ms: 70000, end_ms: null }] }), [{ start_ms: 70000, end_ms: 75000 }])
  assert.deepEqual(M.finalizeMutedSpans({ ...call, durationSec: 30, micMutedSpans: [{ start_ms: 20000, end_ms: null }] }, []), [{ start_ms: 20000, end_ms: 30000 }])
  // A body that can be sent as JSON as it is.
  const body = JSON.parse(JSON.stringify({ mic_muted_spans: M.finalizeMutedSpans({ ...call, micMutedSpans: [{ start_ms: 1, end_ms: 2 }] }, files) }))
  assert.deepEqual(body, { mic_muted_spans: [{ start_ms: 1, end_ms: 2 }] })
})

test('the stretches are kept with the recording at once and survive a crash', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'forgenotes-mute-test-'))
  try {
    const store = recordingStore(root)
    const segment = (track, seq, durationMs = 60000) => ({ track, seq, startOffsetMs: seq * 60000, durationMs, data: new Uint8Array([1, 2, track.length, seq]).buffer })
    // Muted before the first segment reached the disk: nothing to update yet, and the first
    // checkpoint carries the stretches in its meta.
    assert.equal(await store.setMutedSpans('rec_1', [{ start_ms: 0, end_ms: null }]), false)
    await store.checkpoint('rec_1', { capture_profile: 'remote_dual_track', micMutedSpans: [{ start_ms: 0, end_ms: null }] }, segment('mic', 0))
    await store.checkpoint('rec_1', { capture_profile: 'remote_dual_track', micMutedSpans: [{ start_ms: 0, end_ms: null }] }, segment('system', 0))
    // Unmuted at 30 s, muted again at 70 s: kept at once, between checkpoints.
    assert.equal(await store.setMutedSpans('rec_1', [{ start_ms: 0, end_ms: 30000 }, { start_ms: 70000, end_ms: null }, { start_ms: 'junk' }]), true)
    await store.checkpoint('rec_1', { capture_profile: 'remote_dual_track', micMutedSpans: [{ start_ms: 0, end_ms: 30000 }, { start_ms: 70000, end_ms: null }] }, segment('mic', 1, 20000))
    // The app is gone here: no Stop. A new run reads what is on disk.
    const after = recordingStore(root)
    const meta = await after.metadata('rec_1')
    assert.equal(meta.state, 'recording')
    assert.deepEqual(meta.micMutedSpans, [{ start_ms: 0, end_ms: 30000 }, { start_ms: 70000, end_ms: null }])
    const { files } = await after.playback('rec_1')
    assert.deepEqual(M.finalizeMutedSpans(meta, files), [{ start_ms: 0, end_ms: 30000 }, { start_ms: 70000, end_ms: 80000 }], 'the running stretch ends with the last segment')
    // A Stop keeps the closed stretches; anything malformed is dropped.
    await after.finish('rec_1', { endedAt: new Date().toISOString(), stopReason: 'manual', micMutedSpans: [{ start_ms: 0, end_ms: 30000 }, { start_ms: 70000, end_ms: 80000 }, 'x'] })
    assert.deepEqual((await after.metadata('rec_1')).micMutedSpans, [{ start_ms: 0, end_ms: 30000 }, { start_ms: 70000, end_ms: 80000 }])
    assert.deepEqual(finishDetails({ micMutedSpans: 'no' }), {})
    assert.throws(() => after.directory('../x'), /invalid_local_id/)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('stop on silence: the muted microphone is left out, and the call decides', () => {
  const levels = { mic: { peak: 0, quiet: 0 }, system: { peak: 0.2, quiet: 0.001 } }
  assert.equal(M.silenceLevels(levels, { muted: false }), levels)
  assert.deepEqual(M.silenceLevels(levels, { muted: true }), { system: levels.system })
  assert.equal(M.silenceLevels({ mic: { peak: 0 } }, { muted: true }), null, 'nothing left to read')
  assert.equal(M.silenceLevels(null, { muted: true }), null)
  // The timer stands still while paused, or muted with no call audio being recorded.
  assert.equal(M.silenceHold({ paused: false, muted: false, callAudio: true }), false)
  assert.equal(M.silenceHold({ paused: false, muted: true, callAudio: true }), false)
  assert.equal(M.silenceHold({ paused: false, muted: true, callAudio: false }), true)
  assert.equal(M.silenceHold({ paused: true, muted: false, callAudio: true }), true)
  assert.equal(M.silenceHold({ paused: false, muted: false, callAudio: false }), false)
})

// A recording driven tick by tick, with stop on silence after one minute.
function silenceRun({ callAudio, systemPeak }) {
  let clock = 0
  let muted = false
  let stopped = null
  const watch = S.createSilenceWatch({
    plan: S.silencePlan(1),
    clock: () => clock,
    wall: () => clock,
    // The microphone is muted, so it carries zeros; the call carries what it carries.
    read: () => M.silenceLevels(callAudio ? { mic: { peak: muted ? 0 : 0.2, quiet: 0 }, system: { peak: systemPeak, quiet: 0 } } : { mic: { peak: muted ? 0 : 0.2, quiet: 0 } }, { muted }),
    stop: (s) => { stopped = s },
    setInterval: () => 1,
    clearInterval: () => {},
  })
  let held = false
  const sync = () => {
    const hold = M.silenceHold({ paused: false, muted, callAudio })
    if (hold === held) return
    held = hold
    if (hold) watch.pause()
    else watch.resume()
  }
  const run = (ms) => { for (let t = 0; t < ms && !stopped; t += 250) { clock += 250; watch.tick() } }
  return { watch, run, mute: (on) => { muted = on; sync() }, stopped: () => stopped, clock: () => clock }
}

test('muted on a call that is talking: the recording is never stopped for silence', () => {
  const r = silenceRun({ callAudio: true, systemPeak: 0.2 })
  r.mute(true)
  r.run(10 * 60 * 1000)
  assert.equal(r.stopped(), null)
  assert.equal(r.watch.asking(), false)
})

test('muted on a call that has gone quiet: it still asks, then stops, as it would unmuted', () => {
  const r = silenceRun({ callAudio: true, systemPeak: 0 })
  r.mute(true)
  r.run(70 * 1000)
  assert.ok(r.stopped(), 'a quiet call is silence whether or not the microphone is muted')
})

test('muted with no call audio: the silence timer stands still, and runs again on unmute', () => {
  const r = silenceRun({ callAudio: false, systemPeak: 0 })
  r.mute(true)
  r.run(10 * 60 * 1000)
  assert.equal(r.stopped(), null, 'a deliberate mute is not silence')
  assert.equal(r.watch.state().silentMs, 0)
  r.mute(false)
  r.run(60 * 1000)
  assert.equal(r.stopped(), null, 'the microphone hears the room again')
})

test('the recording clock with a muted stretch: spans and segments line up, pauses and sleep are left out', () => {
  const t0 = 1_000_000
  const clock = createCaptureClock(t0)
  const spans = M.createMuteSpans()
  const segments = [] // [start, end] on the recording clock, one list for both tracks
  let segStart = 0
  const rotate = (wall) => { const at = clock.elapsed(wall); segments.push([segStart, at]); segStart = at }
  // 0-20 s unmuted; muted at 20 s (a new segment on both tracks); paused 25-40 s wall; resumed;
  // the computer sleeps 50-80 s wall; unmuted at 95 s wall; stopped at 130 s wall.
  spans.mute(clock.elapsed(t0 + 20000)); rotate(t0 + 20000)
  clock.pause(t0 + 25000)
  clock.resume(t0 + 40000)
  clock.suspend(t0 + 50000)
  clock.wake(t0 + 80000)
  rotate(t0 + 80000) // a resume after sleep starts new segments
  spans.unmute(clock.elapsed(t0 + 95000)); rotate(t0 + 95000)
  spans.close(clock.elapsed(t0 + 130000)); rotate(t0 + 130000)
  const end = clock.elapsed(t0 + 130000)
  assert.equal(end, 130000 - 15000 - 30000, 'the clock leaves out the pause and the sleep')
  assert.deepEqual(spans.spans(), [{ start_ms: 20000, end_ms: 50000 }], 'the muted stretch is 30 s of recording, not 75 s of wall clock')
  // Each segment is wholly muted or wholly not, and the muted ones add up to the stretch.
  const muted = segments.filter(([a, b]) => a >= 20000 && b <= 50000)
  assert.deepEqual(muted, [[20000, 35000], [35000, 50000]])
  assert.equal(muted.reduce((sum, [a, b]) => sum + b - a, 0), 30000)
  for (const [a, b] of segments) assert.ok(b <= 20000 || a >= 50000 || (a >= 20000 && b <= 50000), `segment ${a}-${b} does not straddle a mute`)
  // The segments are back to back: the mute added boundaries, it did not move the clock.
  for (let i = 1; i < segments.length; i++) assert.equal(segments[i][0], segments[i - 1][1])
  assert.equal(segments[segments.length - 1][1], end)
  assert.deepEqual(M.finalizeMutedSpans({ capture_profile: 'remote_dual_track', micMutedSpans: spans.spans() }, segments.map(([a, b]) => ({ startOffsetMs: a, durationMs: b - a }))), [{ start_ms: 20000, end_ms: 50000 }])
})

test('digital silence: zeros, and the decoder\'s ~1e-34 for zeros, pass; anything audible fails', () => {
  const rate = 48000
  const samples = new Float32Array(rate * 2) // 2 s
  assert.equal(M.silentStretch(samples, rate, 0, 2000).silent, true)
  samples.fill(2.0345869483764863e-34) // what the Opus decoder returns for encoded zeros
  assert.equal(M.silentStretch(samples, rate, 0, 2000).silent, true)
  samples[rate + 480] = 3e-5 // one sample of the quietest 16-bit sound, at 1.01 s
  const found = M.silentStretch(samples, rate, 0, 2000)
  assert.equal(found.silent, false)
  assert.equal(found.loud, 1)
  assert.equal(found.firstLoudMs, 1010)
  assert.ok(found.maxAbs > 2e-5)
  assert.equal(M.silentStretch(samples, rate, 0, 1000).silent, true, 'the stretch before it is still silent')
  assert.equal(M.silentStretch(samples, rate, 1020, 2000).silent, true, 'and the stretch after it')
  samples[10] = NaN
  assert.equal(M.silentStretch(samples, rate, 0, 1).silent, false, 'a broken sample is never silence')
  assert.equal(M.silentStretch(samples, rate, 500, 500).silent, false, 'an empty stretch proves nothing')
})
