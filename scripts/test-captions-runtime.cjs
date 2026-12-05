// Live captions in the real app (main.js and the renderer) with a throwaway userData folder.
// No network and no model: the speech engine's library (transformers.min.js) is replaced, for
// this test only, by a stand-in served in its place, so CI can run it on any machine.
// check-live-captions-engine.cjs and check-live-captions-speech.cjs check the real engine.
//
//   electron scripts/test-captions-runtime.cjs
//
// Shared by the macOS and Windows apps: keep the two copies identical. It finds out what the
// build has: Mute (Online call recordings), and call audio (Windows: the screen's audio, here a
// tone; macOS: the BlackHole path, which has no device here, so microphone only).
//
// The microphone is a 440 Hz tone (Chromium's fake device, or a tone made in the page where
// that is silent), the call audio a 1000 Hz tone made in the page. Checks that:
//   - with WebGPU absent, present with no adapter, or with only a software adapter, the panel
//     says captions are unavailable, nothing is loaded, and the recording records, segments
//     and saves as always;
//   - when the model fails to load, the panel says so in a sentence and the recording goes on,
//     segments and saves;
//   - captions listen and show text; muted, they get exact zeros from the microphone (the
//     disabled track) and still hear the call, or hear nothing without call audio;
//   - silence (muted with no call audio, or a silent microphone) is never sent to the model and
//     no words appear;
//   - Turn off stops them while the recording goes on and says where to turn them back on;
//     Settings turns them back on for the recording in hand; turned off, the next recording has
//     no panel (nor the floating bar a Captions button), and turned on again, the one after
//     has captions;
//   - muted with no call audio the state line says there is nothing to caption;
//   - words still being worked out when a recording stops never appear in the next one;
//   - Pause transcribes what has buffered instead of dropping it;
//   - what Whisper writes for sound that is not speech never reaches the panel: bracketed
//     annotations ("[Music]", "(upbeat music)") are removed, and a chunk that is only a filler
//     ("you you you", "Thank you.") is dropped, while the words around them are kept.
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
// On a Mac, the call-audio path of a current macOS whatever this machine runs.
process.env.FORGENOTES_FAKE_MACOS_VERSION = process.env.FORGENOTES_FAKE_MACOS_VERSION || '15.5'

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
    // What it says: the next of window.__captionsStub.say when the test sets some, else "words N".
    return { text: stub.say && stub.say.length ? stub.say.shift() : 'words ' + stub.calls.length }
  }
}
`

const timeout = setTimeout(() => { console.error('Captions runtime test timed out'); finish(1) }, 420000)
function finish(code) {
  clearTimeout(timeout)
  for (const window of BrowserWindow.getAllWindows()) window.destroy()
  app.exit(code)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// The shortcuts belong to the ForgeNotes installed on this computer: this test takes none.
require('electron').globalShortcut.register = () => false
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
    localStorage.setItem('fn_live_captions', 'on'); localStorage.setItem('fn_start_mic_muted', 'false'); localStorage.setItem('fn_seen_intro', '1');
    localStorage.setItem('fn_system_audio_pref', 'blackhole'); true`)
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
  // The call audio: a 1000 Hz tone, or refused (window.__noCall). The microphone is silent
  // when window.__silentMic is set. The WebGPU the page sees is set per case (window.__gpu):
  // absent, present with no adapter, present with only a software adapter, or present.
  await run(`(() => {
    // One running audio context for every tone the test hands out, each recording getting a new
    // track from it, rather than a new context per recording left running beside the page's own.
    const tones = new AudioContext({ sampleRate: 48000 })
    const sources = {}
    const tone = async (hz, gain = 0.4) => {
      if (tones.state !== 'running') await tones.resume()
      const key = hz + '/' + gain
      if (!sources[key]) {
        const osc = tones.createOscillator(); osc.frequency.value = hz
        const level = tones.createGain(); level.gain.value = gain
        osc.connect(level); osc.start()
        sources[key] = level
      }
      const out = tones.createMediaStreamDestination()
      sources[key].connect(out)
      return out.stream
    }
    const silent = () => tone(440, 0)
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
    navigator.mediaDevices.getUserMedia = async (c) => {
      if (c && c.audio && window.__silentMic) return silent()
      if (c && c.audio && !${toneHeard}) return tone(440)
      return real(c)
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
  if (await run(`Boolean(document.getElementById('first-run-dismiss')) && !document.getElementById('first-run').classList.contains('hidden')`)) await run(`document.getElementById('first-run-dismiss').click(); true`)
  await run(`document.getElementById('mode-online').click(); true`)
  await until('the call device check', () => run(`!/Checking/.test(document.getElementById('preflight-results').textContent)`))
  const hasMute = await run(`Boolean(document.getElementById('mute-btn')) && !document.getElementById('mute-btn').classList.contains('hidden')`)
  console.log(`  ..  this build ${hasMute ? 'has' : 'has no'} Mute`)

  const recordings = path.join(userData, 'recordings', 'local')
  let recordingId = null // the recording in hand, by its own id
  let withCall = false // and whether it records call audio
  async function start(title) {
    await run(`document.getElementById('title').value = ${JSON.stringify(title)}; document.getElementById('start-btn').click(); true`)
    await until(`${title}: recording`, () => run(`Boolean(rec && rec.mic) && document.body.classList.contains('is-recording')`))
    recordingId = await run('rec.localId')
    withCall = await run('Boolean(rec.systemStream)')
  }
  // Stops, and returns meta.json of that recording once it is saved.
  async function stopAndRead(title) {
    const id = recordingId
    await run(`document.getElementById('stop-btn').click(); true`)
    await until(`${title}: stopped`, () => run(`!rec && !document.body.classList.contains('is-recording')`), 30000)
    const file = path.join(recordings, id, 'meta.json')
    await until(`${title}: saved`, () => JSON.parse(fs.readFileSync(file, 'utf8')).state === 'saved')
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  }
  // The recording itself, whatever the captions did: every track, back to back, as long as it ran.
  function recordedWhole(title, meta, { segments, seconds }) {
    for (const track of withCall ? ['mic', 'system'] : ['mic']) {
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

  // ---- 3. captions listen; muted they hear the call (if any) and not the microphone
  await run(`window.__captionsStub = { load: 'ok', loads: 0, calls: [] }; true`)
  await start('Captions on')
  await until('listening', async () => (await text('live-state')) === 'listening')
  const stub = () => run('window.__captionsStub')
  assert.deepEqual((await stub()).options, { task: 'automatic-speech-recognition', model: 'onnx-community/whisper-base.en', device: 'webgpu' })
  await until('a caption', async () => /^words \d+$/.test(await text('live-text')), 12000)
  const first = (await stub()).calls[0]
  assert.ok(first.mic > 0.02, `the captions hear the microphone (${JSON.stringify(first)})`)
  if (withCall) assert.ok(first.call > 0.02, `and the call (${JSON.stringify(first)})`)
  if (hasMute) {
    await run(`document.getElementById('mute-btn').click(); true`)
    await until('muted', () => run('rec.mute.muted()'))
    const mutedFrom = (await stub()).calls.length
    if (withCall) {
      // The chunk taken next may hold the moment of muting; the one after is all muted.
      await until('two chunks since muting', async () => (await stub()).calls.length >= mutedFrom + 2, 16000)
      const muted = (await stub()).calls[mutedFrom + 1]
      assert.ok(muted.call > 0.02, `muted, the captions still hear the call (${JSON.stringify(muted)})`)
      assert.ok(muted.mic < first.mic / 50, `muted, the microphone's tone is gone from what the captions hear (${JSON.stringify(muted)})`)
      step(`captions show text; muted, they hear the call and not the microphone (440 Hz: ${first.mic.toFixed(3)} unmuted, ${muted.mic.toFixed(5)} muted)`)
    } else {
      // Muted with no call: after the chunk that may hold the moment of muting, only silence.
      await sleep(6000)
      const silentFrom = (await stub()).calls.length
      await sleep(11000)
      assert.equal((await stub()).calls.length, silentFrom, 'muted with no call audio, nothing is sent to the model')
      step('captions show text; muted with no call audio, nothing is sent to the model')
    }
    assert.equal(await text('live-state'), withCall ? 'listening' : 'muted, nothing to caption', 'the state line says whether there is anything to caption')
    await run(`document.getElementById('mute-btn').click(); true`)
    await until('unmuted', () => run('!rec.mute.muted()'))
    await until('listening again once unmuted', async () => (await text('live-state')) === 'listening', 3000)
  } else {
    step(`captions show text${withCall ? ', hearing the microphone and the call' : ' from the microphone'}`)
  }

  // ---- 4. Turn off: captions stop, the recording goes on; Settings turns them back on
  await run(`document.getElementById('live-toggle').click(); true`)
  assert.equal(await shown('live-panel'), false, 'Turn off hides the panel')
  assert.equal(await shown('live-off-note'), true, 'and a line says where to turn them back on')
  assert.equal(await text('live-off-note'), 'Live captions are off. Turn them back on in Settings, under Recording.')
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
  assert.equal(await shown('live-off-note'), false, 'the line goes once they are on')
  await until('a caption after turning back on', async () => (await stub()).calls.length > offAt, 12000)
  recordedWhole('captions on', await stopAndRead('Captions on'), { segments: hasMute ? 3 : 1, seconds: 12 }) // a new segment at the mute and at the unmute
  step('Turn off stops the captions and not the recording, and says where to turn them back on; Settings turns them back on for the recording in hand')

  // ---- 4b. off between recordings: no panel, no Captions in the floating bar; on again from Settings
  const settingsTo = (on) => run(`(() => { const box = document.getElementById('live-captions'); box.checked = ${on}; box.dispatchEvent(new Event('change')); return true })()`)
  await settingsTo(false)
  assert.equal(await run(`localStorage.getItem('fn_live_captions')`), 'off')
  assert.equal(await shown('live-off-note'), false, 'no line when no recording is running')
  const loadsBefore = (await stub()).calls.length
  await start('Captions off')
  await sleep(6500)
  assert.equal(await shown('live-panel'), false, 'turned off, a new recording shows no panel')
  assert.equal((await stub()).calls.length, loadsBefore, 'and nothing is transcribed')
  const shell = global.__forgenotesShell
  if (shell) {
    await until('the shell to hear the recording', () => shell.state().recording === true)
    assert.equal(Boolean(shell.state().captions && shell.state().captions.on), false, 'the floating bar is told there are no captions (no Captions button)')
  }
  await run(`document.getElementById('stop-btn').click(); true`)
  await until('stopped', () => run(`!rec && !document.body.classList.contains('is-recording')`), 30000)
  await settingsTo(true)
  await start('Captions on again')
  await until('listening', async () => (await shown('live-panel')) && (await text('live-state')) === 'listening')
  await until('a caption', async () => (await stub()).calls.length > loadsBefore && /^words \d+$/.test(await text('live-text')), 12000)
  if (shell) await until('the floating bar to be told there are captions', () => Boolean(shell.state().captions && shell.state().captions.on))
  await run(`document.getElementById('stop-btn').click(); true`)
  await until('stopped', () => run(`!rec && !document.body.classList.contains('is-recording')`), 30000)
  step('turned off in Settings, the next recording has no panel and no Captions in the floating bar; turned on again, the one after has captions')

  // ---- 5. silence is not sent to the model: muted with no call audio, or a silent microphone
  await run(`window.__noCall = true; window.__silentMic = ${!hasMute}; true`)
  if (hasMute) {
    await run(`document.getElementById('mute-btn').click(); true`) // the next recording starts muted
    await until('armed to start muted', () => run(`document.getElementById('mute-btn').getAttribute('aria-pressed') === 'true'`))
  }
  await start(hasMute ? 'Muted, no call' : 'Silent microphone')
  assert.equal(withCall, false, 'no call audio')
  if (hasMute) assert.equal(await run('rec.mute.muted()'), true)
  await until(hasMute ? 'the state line to say there is nothing to caption' : 'listening', async () => (await text('live-state')) === (hasMute ? 'muted, nothing to caption' : 'listening'))
  const silentFrom = (await stub()).calls.length
  await sleep(11500)
  assert.equal((await stub()).calls.length, silentFrom, 'nothing is transcribed from silence')
  assert.equal(await text('live-text'), '', 'and no words appear')
  if (hasMute) {
    await run(`document.getElementById('mute-btn').click(); true`)
    await until('unmuted', () => run('!rec.mute.muted()'))
    assert.equal(await text('live-state'), 'listening')
    await until('the microphone captioned once unmuted', async () => (await stub()).calls.length > silentFrom, 12000)
  }
  await run(`document.getElementById('stop-btn').click(); true`)
  await until('stopped', () => run(`!rec && !document.body.classList.contains('is-recording')`), 30000)
  step(hasMute ? 'muted with no call audio, nothing is transcribed and no words appear; unmuted, the microphone is captioned' : 'a silent microphone is not transcribed and no words appear')

  // ---- 6. a chunk still being transcribed at Stop: its words go nowhere
  await run(`window.__noCall = false; window.__silentMic = false; window.__captionsStub.delayMs = 6000; true`)
  if (hasMute) await until('the next recording to start unmuted (each starts from the setting)', () => run(`document.getElementById('mute-btn').getAttribute('aria-pressed') === 'false'`))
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

  // ---- 7. Pause transcribes what has buffered, rather than dropping it
  await start('Paused early')
  await until('listening', async () => (await text('live-state')) === 'listening')
  const beforePause = (await stub()).calls.length
  await sleep(2600) // under the 5-second stride: nothing transcribed yet
  assert.equal((await stub()).calls.length, beforePause)
  await run(`document.getElementById('pause-btn').click(); true`)
  await until('the buffered audio transcribed at Pause', async () => (await stub()).calls.length > beforePause, 4000)
  const flushed = (await stub()).calls[beforePause]
  assert.ok(flushed.seconds > 1.5 && flushed.peak > 0.02, `Pause transcribed the ${flushed.seconds.toFixed(1)} s before it, with sound in it (${JSON.stringify(flushed)})`)
  await until('its words shown while paused', async () => (await text('live-state')) === 'paused' && /^words \d+$/.test(await text('live-text')))
  await run(`document.getElementById('pause-btn').click(); true`)
  await until('listening after Resume', async () => (await text('live-state')) === 'listening')
  await run(`document.getElementById('stop-btn').click(); true`)
  await until('stopped', () => run(`!rec && !document.body.classList.contains('is-recording')`), 30000)
  step(`Pause transcribes the ${flushed.seconds.toFixed(1)} s buffered before it instead of dropping them`)

  // ---- 8. what Whisper writes for sound that is not speech never reaches the panel
  await run(`window.__captionsStub.say = ['[Music] (gentle music) (bell chimes)', 'you you you', 'you you you Hello there. (upbeat music)', '(guitar music) (upbeat music)', 'Thank you.', '[Music] The launch moves to Thursday. (music)', '.', 'okay okay okay', 'We will meet again next week. you you']; true`)
  await start('Not speech')
  await until('listening', async () => (await text('live-state')) === 'listening')
  await until('every answer given', () => run('window.__captionsStub.say.length === 0'), 60000)
  await sleep(500)
  assert.equal(await text('live-text'), 'Hello there. The launch moves to Thursday. We will meet again next week.')
  await run(`document.getElementById('stop-btn').click(); true`)
  await until('stopped', () => run(`!rec && !document.body.classList.contains('is-recording')`), 30000)
  step('annotations and fillers are left out, and the words around them kept')

  console.log(JSON.stringify({ electron: process.versions.electron, platform: process.platform, toneHeard, hasMute, callAudio: withCall, ok: true }))
  finish(0)
}).catch((error) => {
  console.error(error && error.stack ? error.stack : error)
  finish(1)
})
