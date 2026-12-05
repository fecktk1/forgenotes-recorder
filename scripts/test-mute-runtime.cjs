// Mute my microphone, in the real app (main.js and the renderer) with a throwaway userData
// folder. Shared by the macOS and Windows apps: keep the two copies identical.
//
//   electron scripts/test-mute-runtime.cjs
//
// The microphone is Chromium's fake device playing a steady 440 Hz tone, so anything it hears
// is loud. In the Online call setup:
//   - Mute is offered before Start and chooses how the recording starts; In person offers none;
//   - a recording is muted for a few seconds and unmuted: the window says so in words, the
//     microphone's own samples are exact zeros while muted (read from the same track the
//     recorder encodes), and every microphone segment saved inside the muted stretch decodes
//     to digital silence while the ones around it carry the tone;
//   - both tracks keep the same segment boundaries on the recording clock, back to back;
//   - meta.json keeps the stretch, and an upload sends it as mic_muted_spans with
//     forgenotes-finalize-session (and in no other request);
//   - "Start with my microphone muted" starts the next recording muted from its first sample.
// A server is stood in for inside the page (fetch is replaced); nothing leaves the computer.
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const userData = path.join(os.tmpdir(), 'forgenotes-mute-test')
fs.rmSync(userData, { recursive: true, force: true })
fs.mkdirSync(userData, { recursive: true })
app.setPath('userData', userData)
fs.writeFileSync(path.join(userData, 'config.json'), JSON.stringify({ supabaseUrl: 'https://mute-test.invalid', supabaseAnonKey: 'sb_publishable_mute_test', forgenotesHost: 'https://mute-test.invalid' }))
fs.writeFileSync(path.join(userData, 'tray-notice-shown'), '1')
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

const timeout = setTimeout(() => { console.error('Mute runtime test timed out'); finish(1) }, 180000)
function finish(code) {
  clearTimeout(timeout)
  for (const window of BrowserWindow.getAllWindows()) window.destroy()
  app.exit(code)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

require('../main.js')

app.whenReady().then(async () => {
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
    localStorage.setItem('fn_live_captions', 'off'); localStorage.setItem('fn_seen_intro', '1'); localStorage.setItem('fn_system_audio_pref', 'blackhole'); true`)
  win.webContents.reload()
  await new Promise((resolve) => win.webContents.once('did-finish-load', resolve))
  await until('the sign-in view', () => shown('login-view'))
  // On macOS the audio service's sandbox keeps the fake device from reading the tone file, and
  // it records digital silence, which would prove nothing. Where the fake microphone is silent,
  // the page's microphone is a 440 Hz tone made in the page instead: still a MediaStreamTrack
  // the recorder records and disables like any other.
  // FORGENOTES_PAGE_TONE=1 takes the page tone anywhere, to try the macOS path on another system.
  const toneHeard = process.env.FORGENOTES_PAGE_TONE !== '1' && await run(`(async () => {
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
  if (!toneHeard) {
    await run(`(() => {
      const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
      navigator.mediaDevices.getUserMedia = async (constraints) => {
        if (!constraints || !constraints.audio) return real(constraints)
        const ctx = new AudioContext({ sampleRate: 48000 })
        await ctx.resume()
        const tone = ctx.createOscillator(); tone.frequency.value = 440
        const level = ctx.createGain(); level.gain.value = 0.4
        const out = ctx.createMediaStreamDestination()
        tone.connect(level); level.connect(out); tone.start()
        return out.stream
      }
      return true
    })()`)
  }
  console.log(`  ..  the microphone is ${toneHeard ? "Chromium's fake device playing the tone file" : 'a tone made in the page'}`)
  await run(`document.getElementById('local-record-btn').click(); true`)
  await until('the device check', () => run(`document.getElementById('pf-mic') && !/Checking/.test(document.getElementById('pf-mic').textContent)`))
  if (await run(`Boolean(document.getElementById('first-run-dismiss')) && !document.getElementById('first-run').classList.contains('hidden')`)) await run(`document.getElementById('first-run-dismiss').click(); true`)

  // ---- before Start: offered for an Online call only, and it chooses how the recording starts
  assert.equal(await shown('mute-btn'), true, 'Mute is offered before an Online call')
  assert.equal(await run(`document.getElementById('mute-btn').getAttribute('aria-pressed')`), 'false')
  await run(`document.getElementById('mute-btn').click(); true`)
  assert.equal(await run(`document.getElementById('mute-btn').getAttribute('aria-pressed')`), 'true')
  assert.match(await text('mute-state'), /^Your microphone starts muted\./)
  await run(`document.getElementById('mode-room').click(); true`)
  assert.equal(await shown('mute-btn'), false, 'In person offers no mute')
  assert.equal(await shown('mute-state'), false)
  await run(`document.getElementById('mode-online').click(); true`)
  await run(`document.getElementById('mute-btn').click(); true`)
  assert.equal(await run(`document.getElementById('mute-btn').getAttribute('aria-pressed')`), 'false')
  assert.equal(await shown('mute-state'), false)
  step('Mute is offered before an Online call, not for In person, and is one click either way')

  // ---- a recording, muted in the middle
  await run(`document.getElementById('title').value = 'Mute runtime test'; document.getElementById('start-btn').click(); true`)
  await until('recording to start', () => run(`Boolean(rec && rec.mic) && document.body.classList.contains('is-recording')`))
  await sleep(3000)
  await run(`document.getElementById('mute-btn').click(); true`)
  await until('the muted state', () => run(`rec.mute.muted()`))
  const callAudio = await run('callAudioLive(rec)')
  assert.equal(await text('mute-state'), callAudio ? 'Microphone muted. Call audio is still recording.' : 'Microphone muted. Nothing is being recorded.')
  assert.equal(await text('cap-mic'), 'Microphone muted')
  assert.equal(await text('mute-btn'), 'Unmute microphone')
  assert.equal(await run(`document.querySelector('#meters .meter-row.muted') !== null`), true, 'the meter says muted instead of drawing a flat line')
  // The samples the recorder is handed: read from the very track it encodes.
  const tapped = await run(`(async () => {
    const ctx = new AudioContext({ sampleRate: 48000 })
    const source = ctx.createMediaStreamSource(rec.micStream)
    const analyser = ctx.createAnalyser(); analyser.fftSize = 8192
    source.connect(analyser)
    await new Promise((r) => setTimeout(r, 400))
    const buf = new Float32Array(analyser.fftSize)
    let read = 0; let loud = 0
    for (let i = 0; i < 8; i++) { analyser.getFloatTimeDomainData(buf); for (const v of buf) { read += 1; if (v !== 0) loud += 1 } await new Promise((r) => setTimeout(r, 150)) }
    await ctx.close()
    return { read, loud, enabled: rec.micStream.getAudioTracks().map((t) => t.enabled), live: rec.micStream.getAudioTracks().map((t) => t.readyState) }
  })()`)
  assert.equal(tapped.loud, 0, `every microphone sample handed over while muted is 0 (${tapped.loud} of ${tapped.read} were not)`)
  assert.deepEqual(tapped.enabled, [false])
  assert.deepEqual(tapped.live, ['live'], 'the device stays open: the track is disabled, not closed')
  step(`muted: said in words (${callAudio ? 'call audio recording' : 'no call audio'}), and the microphone track carries exact zeros`)
  await sleep(4000)
  await run(`document.getElementById('mute-btn').click(); true`)
  await until('unmuted', () => run(`!rec.mute.muted()`))
  assert.equal(await shown('mute-state'), false)
  assert.equal(await text('cap-mic'), 'You')
  await sleep(3000)
  await run(`document.getElementById('stop-btn').click(); true`)
  await until('the recording to be saved', () => run(`!rec && !document.body.classList.contains('is-recording')`), 30000)

  const recordings = path.join(userData, 'recordings', 'local')
  const [localId] = fs.readdirSync(recordings)
  const readMeta = (id) => JSON.parse(fs.readFileSync(path.join(recordings, id, 'meta.json'), 'utf8'))
  await until('meta.json to say saved', () => readMeta(localId).state === 'saved')
  const meta = readMeta(localId)
  assert.equal(meta.micMutedSpans.length, 1)
  const [span] = meta.micMutedSpans
  assert.ok(span.start_ms > 2500 && span.start_ms < 4500, `muted about 3 s in (${span.start_ms} ms)`)
  assert.ok(span.end_ms - span.start_ms > 3500 && span.end_ms - span.start_ms < 6500, `for about 4.5 s (${span.end_ms - span.start_ms} ms)`)

  // ---- what was written
  const mic = meta.segments.filter((s) => s.track === 'mic').sort((a, b) => a.seq - b.seq)
  const system = meta.segments.filter((s) => s.track === 'system').sort((a, b) => a.seq - b.seq)
  for (let i = 1; i < mic.length; i++) {
    const gap = mic[i].startOffsetMs - (mic[i - 1].startOffsetMs + mic[i - 1].durationMs)
    assert.ok(Math.abs(gap) < 200, `microphone segments are back to back on the recording clock (gap ${gap} ms)`)
  }
  if (system.length) {
    assert.equal(system.length, mic.length, 'both tracks have the same segments')
    system.forEach((s, i) => assert.ok(Math.abs(s.startOffsetMs - mic[i].startOffsetMs) < 50, `both tracks start segment ${i} at the same point (${s.startOffsetMs} and ${mic[i].startOffsetMs} ms)`))
  }
  const inside = (s) => s.startOffsetMs >= span.start_ms - 150 && s.startOffsetMs + s.durationMs <= span.end_ms + 150
  const outside = (s) => s.startOffsetMs + s.durationMs <= span.start_ms + 150 || s.startOffsetMs >= span.end_ms - 150
  for (const s of mic) assert.ok(inside(s) || outside(s), `segment ${s.seq} (${s.startOffsetMs}+${s.durationMs}) does not straddle the mute`)
  assert.ok(mic.some(inside), 'a microphone segment covers the muted stretch')
  const decoded = await run(`(async () => {
    const out = []
    for (const s of ${JSON.stringify(mic)}) {
      const ctx = new AudioContext({ sampleRate: 48000 })
      const audio = await ctx.decodeAudioData(await window.desktop.readSegment(${JSON.stringify(localId)}, s))
      const channels = []
      for (let c = 0; c < audio.numberOfChannels; c++) channels.push(FnMicMute.silentStretch(audio.getChannelData(c), audio.sampleRate, 0, audio.duration * 1000))
      await ctx.close()
      out.push({ seq: s.seq, seconds: audio.duration, channels })
    }
    return out
  })()`)
  for (const seg of decoded) {
    const meta = mic.find((s) => s.seq === seg.seq)
    const silent = seg.channels.every((c) => c.silent)
    if (inside(meta)) assert.equal(silent, true, `muted segment ${seg.seq} is digital silence (${JSON.stringify(seg.channels)})`)
    else if (meta.durationMs > 600) assert.ok(seg.channels.every((c) => c.maxAbs > 0.05), `segment ${seg.seq} outside the mute carries the tone (${JSON.stringify(seg.channels)})`)
  }
  step(`the muted stretch is digital silence in ${mic.filter(inside).length} microphone segment(s); the segments around it carry the tone; boundaries match`)

  // ---- the upload: finalize carries mic_muted_spans, nothing else does
  const calls = await run(`(async () => {
    const calls = []
    window.fetch = async (url, init) => {
      const name = String(url).split('/').pop()
      let body = null
      try { body = typeof init.body === 'string' ? JSON.parse(init.body) : '(form)' } catch { body = '(unreadable)' }
      calls.push({ name, body })
      const answer = name === 'forgenotes-create-session' ? { session: { id: 'mute-test-session', status: 'created' }, chunks: [] } : { ok: true }
      return new Response(JSON.stringify(answer), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    auth = { user_id: '11111111-2222-4333-8444-555555555555', access_token: 'test-access', refresh_token: 'test-refresh', expires_at: Date.now() + 3600000, email: '', mfaVerified: true }
    const button = document.createElement('button')
    await retryPending(${JSON.stringify(localId)}, button)
    return calls
  })()`)
  const finalize = calls.find((c) => c.name === 'forgenotes-finalize-session')
  assert.ok(finalize, `finalize was called (${calls.map((c) => c.name).join(', ')})`)
  const expected = [{ start_ms: span.start_ms, end_ms: span.end_ms }]
  assert.deepEqual(finalize.body.mic_muted_spans, expected)
  for (const call of calls.filter((c) => c !== finalize)) assert.equal(JSON.stringify(call.body).includes('mic_muted_spans'), false, `${call.name} is unchanged`)
  step('finalize carries mic_muted_spans; create-session and the uploads do not')

  // ---- "Start with my microphone muted": the next recording is muted from its first sample
  await run(`(() => { const box = document.getElementById('start-muted'); box.checked = true; box.dispatchEvent(new Event('change')); return true })()`)
  assert.equal(await run(`localStorage.getItem('fn_start_mic_muted')`), 'true')
  assert.equal(await run(`document.getElementById('mute-btn').getAttribute('aria-pressed')`), 'true')
  // Started the way the calendar starts a meeting where the page does that itself (Windows;
  // the macOS app's test-calendar-ui.cjs covers its own), else with Start.
  const viaCalendar = await run(`typeof recordFromCalendar === 'function'`)
  if (viaCalendar) await run(`recordFromCalendar({ key: 'mute-test-meeting', title: 'Calendar meeting', source: '' }); true`)
  else await run(`document.getElementById('start-btn').click(); true`)
  await until('the second recording', () => run(`Boolean(rec && rec.mic) && document.body.classList.contains('is-recording')`))
  assert.equal(await run('rec.mute.muted()'), true)
  assert.deepEqual(await run('rec.meta.micMutedSpans'), [{ start_ms: 0, end_ms: null }])
  await sleep(2500)
  await run(`document.getElementById('stop-btn').click(); true`)
  await until('the second recording to be saved', () => run(`!rec && !document.body.classList.contains('is-recording')`), 30000)
  let second = null
  await until('the second meta.json to say saved', () => {
    second = fs.readdirSync(recordings).find((id) => id !== localId) || null
    return second && readMeta(second).state === 'saved'
  })
  const meta2 = readMeta(second)
  assert.equal(meta2.micMutedSpans.length, 1)
  assert.equal(meta2.micMutedSpans[0].start_ms, 0)
  assert.ok(meta2.micMutedSpans[0].end_ms > 1500, 'the stretch ends at Stop')
  const firstMic = meta2.segments.find((s) => s.track === 'mic' && s.seq === 0)
  const allSilent = await run(`(async () => {
    const ctx = new AudioContext({ sampleRate: 48000 })
    const audio = await ctx.decodeAudioData(await window.desktop.readSegment(${JSON.stringify(second)}, ${JSON.stringify(firstMic)}))
    const result = []
    for (let c = 0; c < audio.numberOfChannels; c++) result.push(FnMicMute.silentStretch(audio.getChannelData(c), audio.sampleRate, 0, audio.duration * 1000).silent)
    await ctx.close()
    return result.every(Boolean)
  })()`)
  assert.equal(allSilent, true, 'a recording that starts muted holds no microphone sound from its first sample')
  // Each recording starts from the setting: the button is back to it after Stop.
  assert.equal(await run(`document.getElementById('mute-btn').getAttribute('aria-pressed')`), 'true')
  step(`"Start with my microphone muted" starts the recording muted from its first sample (${viaCalendar ? 'started by the calendar' : 'started with Start'})`)

  // ---- no call audio: muted, nothing is recorded, and no warning says the microphone is
  // (Windows: the call-audio capture is refused; the macOS app here has none on this setup).
  const MIC_CLAIM = /only your microphone|microphone only|mic only|microphone is still being recorded|as your microphone/i
  await run(`navigator.mediaDevices.getDisplayMedia = async () => { throw new DOMException('refused for this test', 'NotAllowedError') }; true`)
  await run(`document.getElementById('start-btn').click(); true`)
  await until('the recording with no call audio', () => run(`Boolean(rec && rec.mic) && document.body.classList.contains('is-recording')`))
  await sleep(1500)
  assert.equal(await run('callAudioLive(rec)'), false, 'no call audio is being recorded')
  assert.equal(await run('rec.mute.muted()'), true, 'it starts muted (the setting is still on)')
  assert.equal(await text('mute-state'), 'Microphone muted. Nothing is being recorded.')
  const mutedWords = await run('document.body.innerText')
  assert.doesNotMatch(mutedWords, MIC_CLAIM, 'while muted with no call audio, nothing on the window says the microphone is recorded')
  const shellState = global.__forgenotesShell ? global.__forgenotesShell.state() : {}
  for (const said of [shellState.callAudio && shellState.callAudio.text, shellState.status && shellState.status.text, shellState.mute && shellState.mute.text]) {
    if (said) assert.doesNotMatch(said, MIC_CLAIM, `the surfaces are told: ${said}`)
  }
  await run(`document.getElementById('mute-btn').click(); true`)
  await until('unmuted with no call audio', () => run('!rec.mute.muted()'))
  assert.match(await run('document.body.innerText'), MIC_CLAIM, 'unmuted, the warning says again that only the microphone is recorded')
  await sleep(1500) // a stretch unmuted before Stop
  await run(`document.getElementById('stop-btn').click(); true`)
  await until('the recording with no call audio to stop', () => run(`!rec && !document.body.classList.contains('is-recording')`), 30000)
  step('muted with no call audio: every word agrees that nothing is recorded; unmuted, the warning is back')
  // After Stop, where the app sums up a recording with no call audio (macOS), it counts the
  // muted stretch and never says the microphone was recorded for the muted part.
  const readSummary = () => run(`document.getElementById('capture-note') ? document.getElementById('capture-note').textContent : ''`)
  await until('the saved state after Stop', () => run(`/Saved on this device/.test(document.getElementById('status').textContent)`), 15000)
  const summary = await readSummary()
  if (/no call audio|Nothing was recorded/i.test(summary)) {
    assert.match(summary, /muted for \d+ seconds? of it/, `the summary counts the muted stretch: ${summary}`)
    assert.doesNotMatch(summary, /only your microphone was recorded/i)
    step('after Stop, the summary says how long the microphone was muted')
  }

  // ---- before Start, the line follows the device check's call-audio state
  const callRow = await run(`document.getElementById('pf-output') ? 'output' : 'system'`)
  // On macOS, call audio recorded by macOS itself (the path where the check decides).
  await run(`localStorage.setItem('fn_system_audio_pref', 'auto'); true`)
  await run(`setPreflightRow(${JSON.stringify(callRow)}, 'warn', 'Call audio', 'Not available for this test.'); true`)
  assert.equal(await text('mute-state'), 'Your microphone starts muted. Nothing is recorded until you unmute.', 'no promise of call audio the device check says is missing')
  await run(`setPreflightRow(${JSON.stringify(callRow)}, 'ok', 'Call audio', 'Available for this test.'); true`)
  // Can this setup carry call audio at all? (The macOS app away from a Mac has no macOS path.)
  const canCarry = await run('callAudioExpected() === true')
  if (canCarry) {
    assert.equal(await text('mute-state'), 'Your microphone starts muted. Call audio still records.', 'call audio is promised once the check has it')
    // The check still running: no claim about call audio either way.
    await run(`setPreflightRow(${JSON.stringify(callRow)}, 'checking', 'Call audio', 'Checking…'); true`)
    assert.equal(await text('mute-state'), 'Your microphone starts muted.', 'no claim while the call-audio check is running')
    await run(`setPreflightRow(${JSON.stringify(callRow)}, 'ok', 'Call audio', 'Available for this test.'); true`)
    step('before Start, the muted line promises call audio only when the device check has it, and nothing while it is checking')
  } else {
    console.log('  ..  this setup has no call-audio path here, so the check-pending sentence is left to a run on its own system')
  }
  const nativePath = await run(`typeof systemAudioChoice === 'function' && systemAudioChoice().path === 'native'`)
  await run(`localStorage.setItem('fn_system_audio_pref', 'blackhole'); true`)

  // ---- after Start, call audio still starting (macOS asks for it after the microphone is
  // already recording): "Microphone muted." only, until it settles either way.
  if (nativePath) {
    await run(`(() => {
      localStorage.setItem('fn_system_audio_pref', 'auto')
      localStorage.setItem('fn_native_audio_asked', '1')
      window.__releaseCall = null
      // macOS holds the request: it answers only when the test says so.
      navigator.mediaDevices.getDisplayMedia = () => new Promise((resolve) => {
        window.__releaseCall = () => {
          const ctx = new AudioContext({ sampleRate: 48000 })
          const tone = ctx.createOscillator(); const out = ctx.createMediaStreamDestination()
          tone.connect(out); tone.start(); resolve(out.stream)
        }
      })
      return true
    })()`)
    await run(`document.getElementById('start-btn').click(); true`)
    await until('a recording waiting for call audio', () => run(`Boolean(rec && rec.mic) && rec.systemOpening === true && rec.mute.muted()`))
    await sleep(600)
    assert.equal(await text('mute-state'), 'Microphone muted.', 'no claim about call audio while it is starting')
    assert.doesNotMatch(await run('document.body.innerText'), /Nothing is being recorded|Call audio is still recording/)
    await run('window.__releaseCall(); true')
    await until('call audio to settle', () => run('!rec.systemOpening'), 15000)
    await until('the whole sentence', async () => /^Microphone muted\. (Call audio is still recording|Nothing is being recorded)\.$/.test(await text('mute-state')))
    await run(`document.getElementById('stop-btn').click(); true`)
    await until('the waiting recording to stop', () => run(`!rec && !document.body.classList.contains('is-recording')`), 30000)
    await run(`localStorage.setItem('fn_system_audio_pref', 'blackhole'); true`)
    step('after Start, while call audio is starting, the window says only "Microphone muted."')
  }

  // ---- the sentence before Start belongs beside the record controls, never the sign-in screen
  await run(`document.getElementById('settings-open').click(); document.getElementById('signout-btn').click(); true`)
  await until('the sign-in screen', () => shown('login-view'))
  assert.equal(await run(`localStorage.getItem('fn_start_mic_muted')`), 'true', 'the setting is still on')
  assert.equal(await run(`document.getElementById('mute-state').getClientRects().length`), 0, 'no mute sentence on the sign-in screen')
  assert.doesNotMatch(await run('document.body.innerText'), /starts muted|Microphone muted/, 'nothing about the microphone on the sign-in screen')
  step('signed out, the sign-in screen says nothing about the microphone starting muted')

  console.log(JSON.stringify({ electron: process.versions.electron, platform: process.platform, callAudio, span, segments: mic.map((s) => ({ seq: s.seq, startOffsetMs: s.startOffsetMs, durationMs: s.durationMs, muted: inside(s) })), ok: true }))
  finish(0)
}).catch((error) => {
  console.error(error && error.stack ? error.stack : error)
  finish(1)
})
