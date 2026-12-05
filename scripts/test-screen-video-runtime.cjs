// Runtime test of Record video with the real app (main.js and the renderer), a fake, silent
// microphone, a throwaway userData folder and a REAL screen of this computer (desktopCapturer):
//   - with Record video on (an Online call, a paid plan), Start opens the picker; the windows
//     and screens are listed with pictures, without this app's own window;
//   - the pick is recorded as a third track beside the microphone and the call audio, cut into
//     the same segments (one rotation is waited for), each part a webm the size the settings ask
//     for, saved on this computer with the audio;
//   - the status says what is being recorded; Cancel in the picker does not start a recording.
// Needs ffprobe on the PATH (it reads the saved parts). Uploading is the server's test.
//   npx electron scripts/test-screen-video-runtime.cjs
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const userData = path.join(os.tmpdir(), 'forgenotes-screen-video-test')
fs.rmSync(userData, { recursive: true, force: true })
fs.mkdirSync(userData, { recursive: true })
app.setPath('userData', userData)
fs.writeFileSync(path.join(userData, 'config.json'), JSON.stringify({ supabaseUrl: '', supabaseAnonKey: '', forgenotesHost: '' }))

function silentWav(file) {
  const rate = 48000
  const data = Buffer.alloc(rate * 2)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0); header.writeUInt32LE(36 + data.length, 4); header.write('WAVE', 8)
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22)
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34)
  header.write('data', 36); header.writeUInt32LE(data.length, 40)
  fs.writeFileSync(file, Buffer.concat([header, data]))
}
const wav = path.join(userData, 'silence.wav')
silentWav(wav)
app.commandLine.appendSwitch('use-fake-device-for-media-stream')
app.commandLine.appendSwitch('use-file-for-fake-audio-capture', wav)
app.commandLine.appendSwitch('mute-audio')

const timeout = setTimeout(() => { console.error('Screen video runtime test timed out'); app.exit(1) }, 240000)
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function until(label, check, ms) {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await delay(200)
  }
}

require('../main.js')

app.whenReady().then(async () => {
  let win
  for (let i = 0; i < 100 && !win; i++) { [win] = BrowserWindow.getAllWindows(); if (!win) await delay(50) }
  if (win.webContents.isLoading()) await new Promise((r) => win.webContents.once('did-finish-load', r))
  const run = (js) => win.webContents.executeJavaScript(js, true)
  const visible = (id) => run(`!document.getElementById(${JSON.stringify(id)}).classList.contains('hidden')`)

  await run(`localStorage.setItem('forgenotes_capture_profile', 'remote_dual_track');
    localStorage.setItem('fn_announce_recording', 'false'); localStorage.setItem('fn_live_captions', 'off');
    localStorage.setItem('forgenotes_screen_video', 'on'); true`)
  win.webContents.reload()
  await new Promise((r) => win.webContents.once('did-finish-load', r))
  await run(`document.getElementById('local-record-btn').click(); true`)
  await until('the recorder view', () => visible('recorder-view'), 10000)
  // Recording locally has no account, so no plan to read: stand in for a paid account's answer.
  await run(`screenVideoPlan = true; document.getElementById('screen-video').checked = true; true`)

  // Cancel does not start a recording.
  await run(`document.getElementById('start-btn').click(); true`)
  await until('the picker', () => visible('screen-picker'), 10000)
  await until('the sources', () => run(`document.querySelectorAll('#screen-picker-list .screen-tile').length > 0`), 15000)
  const names = await run(`[...document.querySelectorAll('#screen-picker-list .screen-tile span')].map((s) => s.textContent)`)
  assert.ok(!names.includes(win.getTitle()), 'the app’s own window is not offered')
  await run(`document.getElementById('screen-picker-cancel').click(); true`)
  await delay(500)
  assert.equal(await visible('stop-btn'), false, 'Cancel did not start a recording')

  // A pick that is gone by the time the capture starts is reported as not honoured, so the
  // renderer records no video (main still answers with a screen, for the call audio only).
  const gone = await run(`(async () => {
    await window.desktop.chooseScreenSource('window:999999:0')
    const d = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true })
    d.getTracks().forEach((t) => t.stop())
    return window.desktop.screenGrant()
  })()`)
  assert.deepEqual(gone, { chosen: true, honoured: false })

  // Start, pick the first screen.
  await run(`document.getElementById('start-btn').click(); true`)
  await until('the sources again', () => run(`document.querySelectorAll('#screen-picker-list .screen-tile').length > 0`), 15000)
  const picked = await run(`(() => { const tiles = [...document.querySelectorAll('#screen-picker-list .screen-tile')];
    const tile = tiles.find((t) => /screen/i.test(t.textContent)) || tiles[tiles.length - 1]; tile.click(); return tile.textContent })()`)
  await until('recording to start', () => visible('stop-btn'), 15000)
  const line = await run(`document.getElementById('cap-video').textContent`)
  assert.equal(line, `Recording video: ${picked}`)
  console.log(`recording video of "${picked}"`)

  // Past one rotation (60 s), then Stop.
  await delay(66000)
  await run(`document.getElementById('stop-btn').click(); true`)
  await until('the recording to be saved', () => run(`document.getElementById('start-btn') && !document.getElementById('start-btn').classList.contains('hidden')`), 30000)

  const recordings = path.join(userData, 'recordings', 'local')
  const [dir] = fs.readdirSync(recordings)
  const readMeta = () => JSON.parse(fs.readFileSync(path.join(recordings, dir, 'meta.json'), 'utf8'))
  // The last segment of every track is written after Stop returns the controls.
  await until('the last segments on disk', () => {
    const m = readMeta()
    return ['mic', 'system', 'video'].every((t) => m.segments.some((s) => s.track === t && s.seq === 1)) && m
  }, 20000)
  const meta = readMeta()
  const byTrack = (t) => meta.segments.filter((s) => s.track === t).sort((a, b) => a.seq - b.seq)
  const video = byTrack('video')
  console.log('tracks:', meta.tracks, 'segments:', meta.segments.map((s) => `${s.track}${s.seq}@${s.startOffsetMs}+${s.durationMs}`).join(' '))
  assert.ok(byTrack('mic').length >= 2, 'the microphone rotated')
  assert.equal(video.length, byTrack('mic').length, 'one video part per audio segment')
  for (let i = 0; i < video.length; i++) {
    assert.equal(video[i].seq, i)
    assert.ok(Math.abs(video[i].startOffsetMs - byTrack('mic')[i].startOffsetMs) < 1500, 'cut at the same moments as the audio')
  }
  assert.deepEqual(meta.video, { name: picked })
  for (const part of video) {
    const file = path.join(recordings, dir, `video-${String(part.seq).padStart(4, '0')}.webm`)
    const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { encoding: 'utf8' }))
    const stream = probe.streams.find((s) => s.codec_type === 'video')
    assert.ok(stream, `part ${part.seq} has a video stream`)
    assert.ok(['vp9', 'vp8'].includes(stream.codec_name), stream.codec_name)
    assert.ok(stream.width <= 1280 && stream.height <= 720, `${stream.width}x${stream.height}`)
    const bytes = fs.statSync(file).size
    const seconds = part.durationMs / 1000
    console.log(`video part ${part.seq}: ${stream.codec_name} ${stream.width}x${stream.height}, ${seconds.toFixed(1)} s, ${(bytes / 1e6).toFixed(2)} MB (${Math.round(bytes * 8 / seconds / 1000)} kbit/s)`)
    assert.ok(bytes * 8 / Math.max(1, seconds) < 1_500_000, 'about the bit rate asked for')
  }
  console.log('Screen video runtime test passed.')
  clearTimeout(timeout)
  app.exit(0)
}).catch((e) => {
  console.error(e)
  clearTimeout(timeout)
  app.exit(1)
})
