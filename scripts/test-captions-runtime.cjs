// Live captions in the real app (main.js and the renderer) with a throwaway userData folder.
// No network and no model: the speech engine's library (transformers.min.js) is replaced, for
// this test only, by a stand-in served in its place, so CI can run it on any machine.
// check-live-captions-engine.cjs and check-live-captions-speech.cjs check the real engine.
//
//   electron scripts/test-captions-runtime.cjs
//
// The microphone is a 440 Hz tone (Chromium's fake device, or a tone made in the page where
// that is silent), the call audio a 1000 Hz tone made in the page. Checks that:
//   - with WebGPU absent, or present with no adapter, the panel says captions are unavailable,
//     nothing is loaded, and the recording records, segments and saves as always;
//   - when the model fails to load, the panel says so in a sentence and the recording goes on,
//     segments and saves;
//   - captions listen and show text; muted, they get exact zeros from the microphone (the
//     disabled track) and still hear the call; muted with no call audio, nothing is
//     transcribed at all (silence is not sent to the model);
//   - Turn off stops them while the recording goes on, and Settings turns them back on for the
//     recording in hand;
//   - words still being worked out when a recording stops never appear in the next one.
const { app, BrowserWindow, protocol, net } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const userData = path.join(os.tmpdir(), 'forgenotes-captions-runtime-test')
fs.rmSync(userData, { recursive: true, force: true })
fs.mkdirSync(userData, { recursive: true })
app.setPath('userData', userData)
fs.writeFileSync(path.join(userData, 'config.json'), JSON.stringify({ supabaseUrl: 'https://captions-test.invalid', supabaseAnonKey: 'sb_publishable_captions_test', forgenotesHost: 'https://captions-test.invalid' }))
fs.writeFileSync(path.join(userData, 'tray-notice-shown'), '1')

// Two seconds of a 440 Hz tone at about -8 dBFS, looped by Chromium as the microphone.
function toneWav(file) {
  const rate = 48000
  const frames = rate * 2
  const data = Buffer.alloc(frames * 2)
  for (let i = 0; i < frames; i++) data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 13000), i * 2)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0); header.writeUInt32LE(36 + data.length, 4); header.write('WAVE', 8)
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22)
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34)
  header.write('data', 36); header.writeUInt32LE(data.length, 40)
  fs.writeFileSync(file, Buffer.concat([header, data]))
}
const wav = path.join(userData, 'tone.wav')
toneWav(wav)
app.commandLine.appendSwitch('use-fake-device-for-media-stream')
app.commandLine.appendSwitch('use-fake-ui-for-media-stream')
app.commandLine.appendSwitch('use-file-for-fake-audio-capture', wav)
app.commandLine.appendSwitch('mute-audio')
if (app.dock) app.dock.hide()
app.on('browser-window-created', (_event, window) => {
  window.hide()
  window.webContents.setBackgroundThrottling(false)
})

// The stand-in for the speech engine's library. It loads (or refuses to, as the page asks)
// and, for each chunk it is given, notes how loud it is at 440 Hz (the microphone) and at
// 1000 Hz (the call), then answers with a few words.
const ENGINE = path.join(__dirname, '..', 'node_modules', '@huggingface', 'transformers', 'dist', 'transformers.min.js')
const STAND_IN = `
const goertzel = (audio, hz) => {
  const k = 2 * Math.cos((2 * Math.PI * hz) / 16000)
  let a = 0; let b = 0
  for (let i = 0; i < audio.length; i++) { const c = audio[i] + k * a - b; b = a; a = c }
  return Math.sqrt(Math.max(0, a * a + b * b - k * a * b)) / audio.length
}
export const env = { allowLocalModels: true, backends: { onnx: { wasm: {} } } }
export async function pipeline(task, model, options) {
  const stub = (window.__captionsStub ||= { load: 'ok', loads: 0, calls: [] })
  stub.loads += 1
  stub.options = { task, model, device: options && options.device }
  if (stub.load === 'reject') throw new Error('the test refused to load it')
  return async (audio) => {
    if (stub.delayMs) await new Promise((r) => setTimeout(r, stub.delayMs))
    let peak = 0
    for (let i = 0; i < audio.length; i++) peak = Math.max(peak, Math.abs(audio[i]))
    stub.calls.push({ at: performance.now(), seconds: audio.length / 16000, peak, mic: goertzel(audio, 440), call: goertzel(audio, 1000) })
    return { text: 'words ' + stub.calls.length }
  }
}
`

const timeout = setTimeout(() => { console.error('Captions runtime test timed out'); finish(1) }, 240000)
function finish(code) {
  clearTimeout(timeout)
  for (const window of BrowserWindow.getAllWindows()) window.destroy()
  app.exit(code)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

require('../main.js')

app.whenReady().then(async () => {
  const engineUrl = pathToFileURL(ENGINE).href.toLowerCase()
  protocol.handle('file', (request) => {
    if (decodeURIComponent(request.url).toLowerCase() === decodeURIComponent(engineUrl)) {
      return new Response(STAND_IN, { headers: { 'content-type': 'text/javascript' } })
    }
    return net.fetch(request, { bypassCustomProtocolHandlers: true })
  })

  let win = null
  for (let i = 0; i < 200 && !win; i++) { win = BrowserWindow.getAllWindows()[0] || null; if (!win) await sleep(50) }
  assert.ok(win, 'the recorder window opened')
  if (win.webContents.isLoading()) await new Promise((resolve) => win.webContents.once('did-finish-load', resolve))
  const run = (code) => win.webContents.executeJavaScript(code, true)
  const shown = (id) => run(`!document.getElementById(${JSON.stringify(id)}).classList.contains('hidden')`)
  const text = (id) => run(`document.getElementById(${JSON.stringify(id)}).textContent`)
  async function until(what, check, ms = 15000) {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      try { if (await check()) return } catch { /* not yet */ }
      await sleep(100)
    }
    throw new Error(`timed out waiting for: ${what}`)
  }
  const step = (name) => console.log(`  ok  ${name}`)

  await run(`localStorage.setItem('forgenotes_capture_profile', 'remote_dual_track'); localStorage.setItem('fn_announce_recording', 'false');
    localStorage.setItem('fn_live_captions', 'on'); localStorage.setItem('fn_start_mic_muted', 'false'); true`)
  win.webContents.reload() // now through the stand-in
  await new Promise((resolve) => win.webContents.once('did-finish-load', resolve))
  await until('the sign-in view', () => shown('login-view'))
  await until('the captions engine', () => run(`Boolean(window.fnLive)`))
  assert.equal(await run(`window.__captionsStub === undefined`), true, 'nothing is loaded before a recording')

  // The microphone: the fake device's tone where it is heard, else a tone made in the page.
  const toneHeard = await run(`(async () => {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    const ctx = new AudioContext({ sampleRate: 48000 }); await ctx.resume()
    const analyser = ctx.createAnalyser(); analyser.fftSize = 8192
    ctx.createMediaStreamSource(stream).connect(analyser)
    await new Promise((r) => setTimeout(r, 600))
    const buf = new Float32Array(analyser.fftSize); analyser.getFloatTimeDomainData(buf)
    let peak = 0; for (const v of buf) peak = Math.max(peak, Math.abs(v))
    stream.getTracks().forEach((t) => t.stop()); await ctx.close()
    return peak > 0.05
  })()`)
  // The call audio: a 1000 Hz tone, or refused (window.__noCall). The WebGPU the page sees is
  // set per case (window.__gpu): absent, present with no adapter, or present.
  await run(`(() => {
    const tone = async (hz) => {
      const ctx = new AudioContext({ sampleRate: 48000 }); await ctx.resume()
      const osc = ctx.createOscillator(); osc.frequency.value = hz
      const level = ctx.createGain(); level.gain.value = 0.4
      const out = ctx.createMediaStreamDestination()
      osc.connect(level); level.connect(out); osc.start()
      return out.stream
    }
    if (!${toneHeard}) {
      const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
      navigator.mediaDevices.getUserMedia = async (c) => (c && c.audio ? tone(440) : real(c))
    }
    navigator.mediaDevices.getDisplayMedia = async () => {
      if (window.__noCall) throw new DOMException('refused for this test', 'NotAllowedError')
      return tone(1000)
    }
    window.__gpu = 'present'
    const adapters = { present: {}, fallback: { info: { isFallbackAdapter: true } }, 'no-adapter': null }
    Object.defineProperty(Navigator.prototype, 'gpu', { configurable: true, get: () => window.__gpu === 'absent' ? undefined : { requestAdapter: async () => adapters[window.__gpu] } })
    window.__captionsStub = undefined
    return true
  })()`)
  console.log(`  ..  the microphone is ${toneHeard ? "Chromium's fake device playing the tone file" : 'a tone made in the page'}`)

  await run(`document.getElementById('local-record-btn').click(); true`)
  await until('the device check', () => run(`document.getElementById('pf-mic') && !/Checking/.test(document.getElementById('pf-mic').textContent)`))
  await run(`document.getElementById('mode-online').click(); true`)

  const recordings = path.join(userData, 'recordings')
  const saved = new Set()
  async function start(title) {
    await run(`document.getElementById('title').value = ${JSON.stringify(title)}; document.getElementById('start-btn').click(); true`)
    await until(`${title}: recording`, () => run(`Boolean(rec && rec.mic) && document.body.classList.contains('is-recording')`))
  }
  // Stops, and returns meta.json of the recording just saved.
  async function stopAndRead(title) {
    await run(`document.getElementById('stop-btn').click(); true`)
    await until(`${title}: stopped`, () => run(`!rec && !document.body.classList.contains('is-recording')`), 30000)
    let id = null
    await until(`${title}: saved`, () => {
      id = fs.readdirSync(recordings).find((x) => !saved.has(x)) || null
      return id && JSON.parse(fs.readFileSync(path.join(recordings, id, 'meta.json'), 'utf8')).state === 'saved'
    })
    saved.add(id)
    return JSON.parse(fs.readFileSync(path.join(recordings, id, 'meta.json'), 'utf8'))
  }
  // The recording itself, whatever the captions did: both tracks, back to back, as long as it ran.
  function recordedWhole(title, meta, { segments, seconds }) {
    for (const track of ['mic', 'system']) {
      const list = meta.segments.filter((s) => s.track === track).sort((a, b) => a.seq - b.seq)
      assert.equal(list.length, segments, `${title}: ${segments} ${track} segment(s) (${JSON.stringify(meta.segments)})`)
      const total = list.reduce((sum, s) => sum + s.durationMs, 0)
      assert.ok(total > (seconds - 1.5) * 1000, `${title}: the ${track} track holds about ${seconds} s (${total} ms)`)
      for (let i = 1; i < list.length; i++) {
        const gap = list[i].startOffsetMs - (list[i - 1].startOffsetMs + list[i - 1].durationMs)
        assert.ok(Math.abs(gap) < 200, `${title}: ${track} segments are back to back (gap ${gap} ms)`)
      }
    }
  }

  // ---- 1. no WebGPU: unavailable, said in words; nothing loaded; the recording as always
  for (const [gpu, what] of [['absent', 'WebGPU absent'], ['no-adapter', 'WebGPU with no adapter'], ['fallback', 'WebGPU with only a software adapter']]) {
    await run(`window.__gpu = ${JSON.stringify(gpu)}; true`)
    await start(what)
    await until(`${what}: the panel`, () => shown('live-panel'))
    assert.equal(await text('live-state'), 'unavailable on this machine')
    assert.equal(await text('live-text'), 'Live captions need WebGPU, which this machine does not offer. Recording is unaffected.')
    assert.equal(await run(`window.__captionsStub === undefined`), true, `${what}: nothing is loaded`)
    await sleep(2500)
    await run('rotate(); true') // a new segment, as every minute
    await sleep(2000)
    assert.equal(await run(`document.body.classList.contains('is-recording') && Boolean(rec.mic)`), true)
    recordedWhole(what, await stopAndRead(what), { segments: 2, seconds: 4.5 })
    assert.equal(await shown('live-panel'), false, `${what}: the panel goes with the recording`)
    assert.match(await text('status'), /Saved on this device/)
    step(`${what}: the panel says captions are unavailable, nothing loads, and the recording segments and saves`)
  }

  // ---- 2. the model does not load: said in a sentence; the recording goes on
  await run(`window.__gpu = 'present'; window.__captionsStub = { load: 'reject', loads: 0, calls: [] }; true`)
  await start('Model refused')
  await until('the failure sentence', async () => (await text('live-state')) === 'stopped')
  assert.equal(await text('live-text'), "Couldn't load the caption model: the test refused to load it")
  assert.equal(await shown('live-panel'), true)
  assert.equal(await run('window.__captionsStub.loads'), 1)
  await sleep(2500)
  await run('rotate(); true')
  await sleep(2000)
  assert.equal(await run(`document.body.classList.contains('is-recording') && Boolean(rec.mic)`), true, 'the recording goes on')
  recordedWhole('model refused', await stopAndRead('Model refused'), { segments: 2, seconds: 4.5 })
  assert.match(await text('status'), /Saved on this device/)
  step('the model fails to load: the panel says so in a sentence, and the recording segments and saves')

  // ---- 3. captions listen; muted they hear the call and not the microphone
  await run(`window.__captionsStub = { load: 'ok', loads: 0, calls: [] }; true`)
  await start('Captions on')
  await until('listening', async () => (await text('live-state')) === 'listening')
  const stub = () => run('window.__captionsStub')
  assert.deepEqual((await stub()).options, { task: 'automatic-speech-recognition', model: 'onnx-community/whisper-base.en', device: 'webgpu' })
  await until('a caption', async () => /^words \d+$/.test(await text('live-text')), 12000)
  const first = (await stub()).calls[0]
  assert.ok(first.mic > 0.02 && first.call > 0.02, `unmuted, the captions hear the microphone and the call (${JSON.stringify(first)})`)
  await run(`document.getElementById('mute-btn').click(); true`)
  await until('muted', () => run('rec.mute.muted()'))
  const mutedFrom = (await stub()).calls.length
  // The chunk taken next may hold the moment of muting; the one after is all muted.
  await until('two chunks since muting', async () => (await stub()).calls.length >= mutedFrom + 2, 16000)
  const muted = (await stub()).calls[mutedFrom + 1]
  assert.ok(muted.call > 0.02, `muted, the captions still hear the call (${JSON.stringify(muted)})`)
  assert.ok(muted.mic < first.mic / 50, `muted, the microphone's tone is gone from what the captions hear (${JSON.stringify(muted)})`)
  assert.equal(await run(`document.getElementById('live-state').textContent`), 'listening')
  step(`captions show text; muted, they hear the call and not the microphone (440 Hz: ${first.mic.toFixed(3)} unmuted, ${muted.mic.toFixed(5)} muted)`)

  // ---- 4. Turn off: captions stop, the recording goes on; Settings turns them back on
  await run(`document.getElementById('live-toggle').click(); true`)
  assert.equal(await shown('live-panel'), false, 'Turn off hides the panel')
  assert.equal(await run(`localStorage.getItem('fn_live_captions')`), 'off')
  assert.equal(await run(`document.getElementById('live-captions').checked`), false, 'Settings says they are off')
  const offAt = (await stub()).calls.length
  const clockBefore = await text('rec-timer')
  await sleep(7000)
  assert.equal((await stub()).calls.length, offAt, 'nothing is transcribed once captions are off')
  assert.equal(await run(`document.body.classList.contains('is-recording')`), true, 'the recording goes on')
  assert.notEqual(await text('rec-timer'), clockBefore)
  await run(`(() => { const box = document.getElementById('live-captions'); box.checked = true; box.dispatchEvent(new Event('change')); return true })()`)
  await until('listening again', async () => (await shown('live-panel')) && (await text('live-state')) === 'listening')
  assert.equal(await run(`localStorage.getItem('fn_live_captions')`), 'on')
  await until('a caption after turning back on', async () => (await stub()).calls.length > offAt, 12000)
  recordedWhole('captions on', await stopAndRead('Captions on'), { segments: 2, seconds: 20 }) // one more segment at the mute
  step('Turn off stops the captions and not the recording; Settings turns them back on for the recording in hand')

  // ---- 5. muted with no call audio: silence is not sent to the model, and no words appear
  await run(`window.__noCall = true; true`)
  await run(`document.getElementById('mute-btn').click(); true`) // the next recording starts muted
  await until('armed to start muted', () => run(`document.getElementById('mute-btn').getAttribute('aria-pressed') === 'true'`))
  await start('Muted, no call')
  assert.equal(await run('rec.mute.muted() && !callAudioLive(rec)'), true)
  await until('listening', async () => (await text('live-state')) === 'listening')
  const silentFrom = (await stub()).calls.length
  await sleep(11500)
  assert.equal((await stub()).calls.length, silentFrom, 'nothing is transcribed from silence')
  assert.equal(await text('live-text'), '', 'and no words appear')
  await run(`document.getElementById('mute-btn').click(); true`)
  await until('unmuted', () => run('!rec.mute.muted()'))
  await until('the microphone captioned once unmuted', async () => (await stub()).calls.length > silentFrom, 12000)
  await run(`document.getElementById('stop-btn').click(); true`)
  await until('stopped', () => run(`!rec && !document.body.classList.contains('is-recording')`), 30000)
  step('muted with no call audio, nothing is transcribed and no words appear; unmuted, the microphone is captioned')

  // ---- 6. a chunk still being transcribed at Stop: its words go nowhere
  await run(`window.__noCall = false; window.__captionsStub.delayMs = 6000; true`)
  await until('the next recording to start unmuted (each starts from the setting)', () => run(`document.getElementById('mute-btn').getAttribute('aria-pressed') === 'false'`))
  await start('Stopped mid-chunk')
  await until('listening', async () => (await text('live-state')) === 'listening')
  const before6 = (await stub()).calls.length
  await sleep(6000) // the first tick (5 s) has started a 6-second transcription
  await run(`document.getElementById('stop-btn').click(); true`)
  await until('stopped', () => run(`!rec && !document.body.classList.contains('is-recording')`), 30000)
  // Every caption shown from here on (the slow chunk is the next call the stand-in finishes).
  const slow = `words ${before6 + 1}`
  await run(`window.__captionsStub.delayMs = 0; window.__shown = []; window.addEventListener('fn-live', (e) => { if (e.detail && e.detail.type === 'text') window.__shown.push(e.detail.text) }); true`)
  await start('After the stop')
  await until('listening', async () => (await text('live-state')) === 'listening')
  await until('the slow chunk to finish', async () => (await stub()).calls.length > before6, 15000)
  await until('the new recording captioned', async () => (await stub()).calls.length > before6 + 1 && /^words \d+$/.test(await text('live-text')), 15000)
  const shown6 = await run('window.__shown')
  assert.equal(shown6.includes(slow), false, `the stopped recording's words ("${slow}") do not appear in the next one (shown: ${JSON.stringify(shown6)})`)
  assert.ok(shown6.length >= 1)
  await run(`document.getElementById('stop-btn').click(); true`)
  await until('stopped', () => run(`!rec && !document.body.classList.contains('is-recording')`), 30000)
  step('words still being worked out at Stop never appear in the next recording')

  console.log(JSON.stringify({ electron: process.versions.electron, platform: process.platform, toneHeard, ok: true }))
  finish(0)
}).catch((error) => {
  console.error(error && error.stack ? error.stack : error)
  finish(1)
})
