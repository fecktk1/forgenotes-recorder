'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { planPlaybackStep, nextPlaybackSeconds } = require('../renderer/playback-sync')

test('F-29: late-starting system track is scheduled at its startOffsetMs rather than playing early at t=0', () => {
  const files = [
    { track: 'mic', seq: 0, startOffsetMs: 0, durationMs: 60000, url: 'file:///mic-0.webm' },
    { track: 'system', seq: 0, startOffsetMs: 5000, durationMs: 55000, url: 'file:///sys-0.webm' },
  ]
  const step0 = planPlaybackStep(files, ['mic', 'system'], 0)
  assert.equal(step0.effectiveSec, 0)
  assert.equal(step0.active.length, 1)
  assert.equal(step0.active[0].file.track, 'mic')
  assert.equal(step0.active[0].offsetSec, 0)
  assert.equal(step0.upcoming.length, 1)
  assert.equal(step0.upcoming[0].file.track, 'system')
  assert.equal(step0.upcoming[0].delayMs, 5000)

  // Seeking into the overlap aligns each track by its own startOffsetMs.
  const step20 = planPlaybackStep(files, ['mic', 'system'], 20)
  assert.equal(step20.effectiveSec, 20)
  assert.equal(step20.active.length, 2)
  assert.equal(step20.active.find((a) => a.file.track === 'mic').offsetSec, 20)
  assert.equal(step20.active.find((a) => a.file.track === 'system').offsetSec, 15)
  assert.deepEqual(step20.upcoming, [])
})

test('F-29: nextPlaybackSeconds never loops backward when dual-channel startOffsetMs differs slightly', () => {
  const files = [
    { track: 'mic', seq: 0, startOffsetMs: 0, durationMs: 60000 },
    { track: 'system', seq: 0, startOffsetMs: 25, durationMs: 59975 },
    { track: 'mic', seq: 1, startOffsetMs: 60000, durationMs: 30000 },
    { track: 'system', seq: 1, startOffsetMs: 60020, durationMs: 29980 },
  ]
  // After segment 0 ends at 60s, must advance to 60s (seq 1), NEVER jump back to system seq 0 at 0.025s.
  assert.equal(nextPlaybackSeconds(files, ['mic', 'system'], 60), 60)
  assert.equal(nextPlaybackSeconds(files, ['mic', 'system'], 90), null)
})

test('F-29: seeking into a pause/sleep gap jumps cleanly to the next segment', () => {
  const files = [
    { track: 'mic', seq: 0, startOffsetMs: 0, durationMs: 10000 },
    { track: 'mic', seq: 1, startOffsetMs: 25000, durationMs: 15000 },
  ]
  const step = planPlaybackStep(files, ['mic'], 12)
  assert.equal(step.effectiveSec, 25)
  assert.equal(step.active.length, 1)
  assert.equal(step.active[0].file.seq, 1)
  assert.equal(step.active[0].offsetSec, 0)
})
