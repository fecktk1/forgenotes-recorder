// node --test scripts/test-screen-video.cjs
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const V = require('../renderer/screen-video.js')

test('sized for a meeting: 720p, 10 frames a second, about 600 kbit/s', () => {
  assert.deepEqual(V.trackConstraints(), { width: { max: 1280 }, height: { max: 720 }, frameRate: { max: 10 } })
  assert.deepEqual(V.recorderOptions('video/webm;codecs=vp9'), { mimeType: 'video/webm;codecs=vp9', videoBitsPerSecond: 600000 })
  assert.deepEqual(V.recorderOptions(''), { videoBitsPerSecond: 600000 })
})

test('records VP9 where it can, VP8 or plain webm otherwise', () => {
  assert.equal(V.pickVideoMime(() => true), 'video/webm;codecs=vp9')
  assert.equal(V.pickVideoMime((m) => m !== 'video/webm;codecs=vp9'), 'video/webm;codecs=vp8')
  assert.equal(V.pickVideoMime(() => false), '')
  assert.equal(V.pickVideoMime(() => { throw new Error('no') }), '')
})

test('offered on a paid plan; unknown when the plan cannot be read', () => {
  assert.equal(V.planAllows({ level: 0, features: { screen_video: false } }), false)
  assert.equal(V.planAllows({ level: 1, features: { screen_video: true } }), true)
  assert.equal(V.planAllows({ level: 0, features: {} }), false) // a server without the key yet
  assert.equal(V.planAllows({ level: 2, features: {} }), true)
  assert.equal(V.planAllows(null), 'unknown')
  assert.equal(V.planAllows({}), 'unknown')
})

test('off unless turned on, and remembered', () => {
  const store = new Map()
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) }
  assert.equal(V.readPreference(storage), false)
  V.writePreference(storage, true)
  assert.equal(V.readPreference(storage), true)
  V.writePreference(storage, false)
  assert.equal(V.readPreference(storage), false)
  assert.equal(V.readPreference({ getItem: () => { throw new Error('denied') } }), false)
})

test('the picker lists windows before screens and leaves out the app itself', () => {
  const list = V.pickerSources([
    { id: 'screen:0:0', name: 'Entire screen' },
    { id: 'window:1:0', name: 'Zoom Meeting' },
    { id: 'window:2:0', name: 'ForgeNotes Recorder' },
    { id: '', name: 'broken' },
  ], ['ForgeNotes Recorder'])
  assert.deepEqual(list.map((s) => s.id), ['window:1:0', 'screen:0:0'])
})

test('uploads audio first, then the video by part number; video parts go up as video', () => {
  const order = V.audioFirst([
    { track: 'video', seq: 1 }, { track: 'mic', seq: 0 }, { track: 'video', seq: 0 }, { track: 'system', seq: 0 }, { track: 'mic', seq: 1 },
  ])
  assert.deepEqual(order.map((s) => `${s.track}${s.seq}`), ['mic0', 'system0', 'mic1', 'video0', 'video1'])
  assert.equal(V.segmentType('video'), 'video/webm')
  assert.equal(V.segmentType('mic'), 'audio/webm')
  assert.equal(V.dropsVideo(403), true)
  assert.equal(V.dropsVideo(413), true)
  assert.equal(V.dropsVideo(500), false)
})
