// A by-hand check of what live captions SAY, not part of `npm test`: it needs the network the
// first time (the caption model, about 80 MB from huggingface.co) and a machine with WebGPU.
// check-live-captions-engine.cjs proves only that the engine and the model load (on a tone);
// this one plays real speech with known words through the real recorder window and compares
// the caption text with the script.
//
//   npm run check:live-captions-speech
//
// Shared by the macOS and Windows apps: keep the two copies identical. The speech is the
// system's own text to speech (make-caption-speech.cjs: Windows System.Speech, macOS `say`),
// made in a temporary folder, or taken from FORGENOTES_SPEECH_DIR. speech-mic.wav (and .json:
// the script, and when each word is spoken) is the microphone, speech-call.wav the call audio.
// Both are played into the page as the recording's tracks (getUserMedia and getDisplayMedia
// answer with them), so the recorder, the mute and the pause are the real ones. On macOS the
// call audio reaches the recorder only on the BlackHole path with a BlackHole device; without
// call audio, or in a build without Mute, part 3 is skipped and says so.
//
// Three recordings:
//   1. accuracy: the microphone speech alone. Prints the caption text the panel shows, the
//      word error rate against the script (lowercased, punctuation stripped) and how far the
//      captions ran behind the audio. Passes at 15% or lower with "Thursday", "Maria" and
//      "forty two thousand" (or 42,000) in the text.
//   2. pause and resume in the middle: the words just before Pause and after Resume are
//      captioned, and nothing spoken while paused is.
//   3. muted microphone with call audio (where the build has Mute): the call is captioned,
//      nothing said into the muted microphone is, and after Unmute the microphone is captioned
//      again.
//   4. sound that is not speech, made in the page (there is no microphone to record it): 20 s
//      of quiet room tone (filtered noise and mains hum, about -48 dBFS) and 24 s of
//      instrumental music (chords, a melody, a kick and a hi-hat) must give no caption text;
//      the microphone speech over that music, about 12 dB under it, must still be captioned
//      (the key words, and its word error rate is printed). What the model said for each chunk,
//      and what was kept, is printed too.
// Then the real-time factor: seconds of inference for each 5-second chunk, measured with a
// second copy of the same model on the same adapter.
//
// Extra Chromium switches can be given after the script, e.g. a software WebGPU adapter:
//   electron scripts/check-live-captions-speech.cjs --enable-unsafe-webgpu --enable-unsafe-swiftshader --use-webgpu-adapter=swiftshader
const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const speechDir = process.env.FORGENOTES_SPEECH_DIR || require('./make-caption-speech.cjs').makeSpeech(path.join(os.tmpdir(), 'forgenotes-caption-speech'))
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''))
const mic = readJson(path.join(speechDir, 'speech-mic.json'))
const call = readJson(path.join(speechDir, 'speech-call.json'))
const wavB64 = (name) => fs.readFileSync(path.join(speechDir, `${name}.wav`)).toString('base64')
// How sure the word times are: told by Windows as each word is spoken, or spread over each
// sentence by length on macOS. A word counts as said inside a stretch only this far inside it.
const MARGIN = mic.timing === 'estimated' ? 1 : 0.5

// The model is kept between runs (the same folder as check-live-captions-engine.cjs); the
// recordings are not.
const userData = path.join(os.tmpdir(), 'forgenotes-live-captions-check')
fs.mkdirSync(userData, { recursive: true })
fs.rmSync(path.join(userData, 'recordings'), { recursive: true, force: true })
app.setPath('userData', userData)
fs.writeFileSync(path.join(userData, 'config.json'), JSON.stringify({ supabaseUrl: 'https://captions-check.invalid', supabaseAnonKey: 'sb_publishable_captions_check', forgenotesHost: 'https://captions-check.invalid' }))
fs.writeFileSync(path.join(userData, 'tray-notice-shown'), '1')
app.commandLine.appendSwitch('use-fake-ui-for-media-stream')
app.commandLine.appendSwitch('mute-audio')
app.on('browser-window-created', (_event, window) => {
  window.hide()
  window.webContents.setBackgroundThrottling(false)
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const timeout = setTimeout(() => { console.error('Speech check timed out'); finish(1) }, 15 * 60 * 1000)
function finish(code) {
  clearTimeout(timeout)
  for (const window of BrowserWindow.getAllWindows()) window.destroy()
  app.exit(code)
}

// ---- text
const normalize = (text) => String(text).toLowerCase().replace(/-/g, ' ').replace(/[^\p{L}\p{N}'\s]/gu, '').split(/\s+/).filter(Boolean)
function wordErrors(reference, hypothesis) {
  const r = normalize(reference)
  const h = normalize(hypothesis)
  const d = Array.from({ length: r.length + 1 }, (_, i) => [i, ...new Array(h.length).fill(0)])
  for (let j = 1; j <= h.length; j++) d[0][j] = j
  for (let i = 1; i <= r.length; i++) {
    for (let j = 1; j <= h.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (r[i - 1] === h[j - 1] ? 0 : 1))
  }
  return { errors: d[r.length][h.length], words: r.length, rate: d[r.length][h.length] / r.length }
}
const has = (text, word) => normalize(text).includes(word.toLowerCase())
// Words said once in a script, long enough to mean something: the ones whose presence or
// absence in the captions says which stretch of audio was heard.
function distinctWords(script) {
  const words = script.words.map((w, i) => ({ word: normalize(w.word)[0], at: w.at, end: i + 1 < script.words.length ? script.words[i + 1].at : script.seconds }))
  return words.filter((w) => w.word && w.word.length >= 5 && words.filter((x) => x.word === w.word).length === 1)
}

// The shortcuts belong to the ForgeNotes installed on this computer: this test takes none.
require('electron').globalShortcut.register = () => false
require('../main.js')

app.whenReady().then(async () => {
  let win = null
  for (let i = 0; i < 200 && !win; i++) { win = BrowserWindow.getAllWindows()[0] || null; if (!win) await sleep(50) }
  if (!win) throw new Error('the recorder window did not open')
  if (win.webContents.isLoading()) await new Promise((resolve) => win.webContents.once('did-finish-load', resolve))
  const run = (code) => win.webContents.executeJavaScript(code, true)
  async function until(what, check, ms = 30000) {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      try { if (await check()) return } catch { /* not yet */ }
      await sleep(100)
    }
    throw new Error(`timed out waiting for: ${what}`)
  }

  await run(`localStorage.setItem('forgenotes_capture_profile', 'remote_dual_track'); localStorage.setItem('fn_announce_recording', 'false');
    localStorage.setItem('fn_live_captions', 'on'); localStorage.setItem('fn_start_mic_muted', 'false'); localStorage.setItem('fn_seen_intro', '1');
    localStorage.setItem('fn_system_audio_pref', 'blackhole'); true`)
  win.webContents.reload()
  await new Promise((resolve) => win.webContents.once('did-finish-load', resolve))
  const adapter = await run(`(async () => { try { const a = await navigator.gpu.requestAdapter(); return a ? [a.info.vendor, a.info.architecture, a.info.description, a.info.isFallbackAdapter ? '(fallback)' : ''].filter(Boolean).join(' ') : 'none' } catch (e) { return 'none (' + e.message + ')' } })()`)
  console.log(`WebGPU adapter: ${adapter}`)

  // The speech, decoded in the page. getUserMedia and getDisplayMedia answer with it when a
  // recording asks (the device check before Start gets silence). Every caption is noted with
  // the time it appeared, on the same clock as the speech.
  await run(`(async () => {
    const ctx = new AudioContext({ sampleRate: 48000 })
    await ctx.resume()
    const decode = async (b64) => ctx.decodeAudioData(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer)
    const buffers = { 'speech-mic': await decode(${JSON.stringify(wavB64('speech-mic'))}), 'speech-call': await decode(${JSON.stringify(wavB64('speech-call'))}) }
    const speech = { ctx, buffers, next: null, started: {}, captions: [], states: [], chunks: [] }
    // Room tone: noise low-passed to below 1.5 kHz, with 60 Hz mains hum, about -48 dBFS.
    {
      const rate = ctx.sampleRate; const n = rate * 20; const room = ctx.createBuffer(1, n, rate); const d = room.getChannelData(0)
      let lp = 0; const a = Math.exp(-2 * Math.PI * 1500 / rate)
      for (let i = 0; i < n; i++) { lp = a * lp + (1 - a) * (Math.random() * 2 - 1); d[i] = lp * 0.012 + Math.sin(2 * Math.PI * 60 * i / rate) * 0.002 }
      buffers.room = room
    }
    // Music: four chords a bar (C, A minor, F, G), a melody over them, a kick on each beat and a
    // hi-hat between, 120 beats a minute.
    {
      const rate = ctx.sampleRate; const n = rate * 24; const music = ctx.createBuffer(1, n, rate); const d = music.getChannelData(0)
      const chords = [[130.8, 164.8, 196.0, 261.6], [110.0, 130.8, 164.8, 220.0], [87.3, 130.8, 174.6, 220.0], [98.0, 123.5, 146.8, 196.0]]
      const melody = [523.3, 587.3, 659.3, 587.3, 523.3, 440.0, 392.0, 440.0, 523.3, 659.3, 784.0, 659.3, 587.3, 523.3, 493.9, 523.3]
      for (let i = 0; i < n; i++) {
        const t = i / rate; const beat = t * 2; const inBeat = (beat % 1) / 2
        const chord = chords[Math.floor(t / 2) % 4]
        let v = 0
        for (const f of chord) for (let h = 1; h <= 5; h++) v += Math.sin(2 * Math.PI * f * h * t) / (h * h * 1.6)
        v *= 0.05
        const note = melody[Math.floor(beat) % melody.length]
        v += Math.sin(2 * Math.PI * note * t + 0.4 * Math.sin(2 * Math.PI * 5 * t)) * 0.08 * Math.exp(-inBeat * 3)
        v += Math.sin(2 * Math.PI * (60 + 90 * Math.exp(-inBeat * 30)) * inBeat) * 0.25 * Math.exp(-inBeat * 12)
        const off = ((beat + 0.5) % 1) / 2
        v += (Math.random() * 2 - 1) * 0.04 * Math.exp(-off * 60)
        d[i] = v
      }
      buffers.music = music
    }
    // The microphone speech with that music under it (the music about 12 dB down).
    {
      const sp = buffers['speech-mic']; const rate = sp.sampleRate; const out = ctx.createBuffer(1, sp.length, rate)
      const a = sp.getChannelData(0); const m = buffers.music.getChannelData(0); const d = out.getChannelData(0)
      for (let i = 0; i < sp.length; i++) d[i] = a[i] + m[i % m.length] * 0.3
      buffers['speech-music'] = out
    }
    window.__speech = speech
    const silent = () => { const out = ctx.createMediaStreamDestination(); const g = ctx.createGain(); g.gain.value = 0; const o = ctx.createOscillator(); o.connect(g); g.connect(out); o.start(); return out.stream }
    const play = (name) => {
      if (!name) return silent()
      const out = ctx.createMediaStreamDestination()
      const source = ctx.createBufferSource()
      source.buffer = buffers[name]
      source.connect(out)
      source.start()
      speech.started[name] = performance.now()
      return out.stream
    }
    // The first device a recording opens is the microphone; the next (BlackHole on macOS, or
    // the screen's audio on Windows) is the call.
    const answer = () => {
      const n = speech.next
      if (!n) return silent()
      if (!n.micTaken) { speech.next = { ...n, micTaken: true }; return play(n.mic) }
      speech.next = null
      return play(n.call)
    }
    navigator.mediaDevices.getUserMedia = async () => answer()
    navigator.mediaDevices.getDisplayMedia = async () => answer()
    window.addEventListener('fn-live', (event) => {
      const d = event.detail || {}
      if (d.type === 'text') speech.captions.push({ t: performance.now(), text: d.text })
      if (d.type === 'state') speech.states.push({ t: performance.now(), state: d.state, message: d.message || '' })
      if (d.type === 'chunk') speech.chunks.push({ seconds: Math.round(d.seconds * 10) / 10, flush: d.flush, heard: d.heard, kept: d.kept, scores: d.scores })
    })
    return true
  })()`)

  await run(`document.getElementById('local-record-btn').click(); true`)
  await until('the device check', () => run(`document.getElementById('pf-mic') && !/Checking/.test(document.getElementById('pf-mic').textContent)`))
  if (await run(`Boolean(document.getElementById('first-run-dismiss')) && !document.getElementById('first-run').classList.contains('hidden')`)) await run(`document.getElementById('first-run-dismiss').click(); true`)
  await run(`document.getElementById('mode-online').click(); true`)
  await until('the Online call setup', () => run(`!/Checking/.test(document.getElementById('preflight-results').textContent)`))
  const hasMute = await run(`Boolean(document.getElementById('mute-btn')) && !document.getElementById('mute-btn').classList.contains('hidden')`)

  // Starts a recording with these sounds and waits for the captions to listen. Returns when
  // the speech started (page clock).
  async function record(title, sounds) {
    await run(`window.__speech.next = ${JSON.stringify(sounds)}; window.__speech.captions = []; window.__speech.states = []; window.__speech.chunks = []; window.__speech.started = {};
      document.getElementById('title').value = ${JSON.stringify(title)}; document.getElementById('start-btn').click(); true`)
    await until(`${title}: recording`, () => run(`Boolean(rec && rec.mic) && document.body.classList.contains('is-recording')`))
    await until(`${title}: captions listening`, () => run(`window.__speech.states.some((s) => s.state === 'listening' || s.state === 'failed' || s.state === 'unsupported')`), 10 * 60 * 1000)
    const failed = await run(`window.__speech.states.find((s) => s.state !== 'listening' && s.state !== 'loading') || null`)
    if (failed) throw new Error(`${title}: captions ${failed.state} ${failed.message}`)
    return run('window.__speech.started')
  }
  const audioNow = (name) => run(`(performance.now() - window.__speech.started[${JSON.stringify(name)}]) / 1000`)
  async function untilAudio(name, seconds) { while ((await audioNow(name)) < seconds) await sleep(100) }
  const panelText = () => run(`document.getElementById('live-text').textContent`)
  async function stop(title) {
    await run(`document.getElementById('stop-btn').click(); true`)
    await until(`${title}: saved`, () => run(`!rec && !document.body.classList.contains('is-recording')`), 60000)
  }
  const results = { ok: true }
  const verdict = (name, pass, detail) => { results.ok = results.ok && pass; console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `: ${detail}` : ''}`) }

  // ---- 1. accuracy, and how far behind
  console.log(`\n1. Accuracy. The script (${mic.seconds} s, ${mic.voice}):\n   ${mic.text}`)
  const started1 = await record('Captions speech check', { mic: 'speech-mic', call: null })
  const listenedAfter = Math.round((await run(`window.__speech.states.find((s) => s.state === 'listening').t`) - started1['speech-mic'])) / 1000
  await untilAudio('speech-mic', mic.seconds + 12)
  const text1 = await panelText()
  const captions1 = await run('window.__speech.captions')
  await stop('accuracy')
  const wer = wordErrors(mic.text, text1)
  console.log(`   Captions listening ${listenedAfter} s after the speech began. Caption text (${captions1.length} updates):\n   ${text1}`)
  const keys = { Thursday: has(text1, 'thursday'), Maria: has(text1, 'maria'), 'forty two thousand': /forty[\s-]two thousand|42,?000/i.test(text1) }
  verdict('word error rate', wer.rate <= 0.15, `${(wer.rate * 100).toFixed(1)}% (${wer.errors} errors in ${wer.words} words)`)
  verdict('key words', Object.values(keys).every(Boolean), Object.entries(keys).map(([k, v]) => `${k} ${v ? 'present' : 'MISSING'}`).join(', '))
  // Behind: for every distinct word, when it first appeared in the captions after it was said.
  const lags = []
  for (const w of distinctWords(mic)) {
    const first = captions1.find((c) => has(c.text, w.word))
    if (first) lags.push({ word: w.word, behind: Math.round((first.t - started1['speech-mic']) / 100) / 10 - w.end })
  }
  lags.forEach((l) => { l.behind = Math.round(l.behind * 10) / 10 })
  const sorted = lags.map((l) => l.behind).sort((a, b) => a - b)
  console.log(`   Behind the audio (from the end of the word to the caption showing it), ${lags.length} words: median ${sorted[Math.floor(sorted.length / 2)]} s, least ${sorted[0]} s, most ${sorted[sorted.length - 1]} s`)
  console.log(`   ${lags.map((l) => `${l.word} ${l.behind}`).join(', ')}`)
  results.accuracy = { text: text1, wer: wer.rate, keys, lags, listenedAfter }

  // ---- 2. pause and resume with speech
  const pauseAt = 7
  const resumeAt = 14
  console.log(`\n2. Pause at ${pauseAt} s of the speech, Resume at ${resumeAt} s`)
  await record('Captions pause check', { mic: 'speech-mic', call: null })
  await untilAudio('speech-mic', pauseAt)
  await run(`document.getElementById('pause-btn').click(); true`)
  await until('paused', () => run(`document.getElementById('live-state').textContent === 'paused'`), 5000)
  await untilAudio('speech-mic', resumeAt)
  await run(`document.getElementById('pause-btn').click(); true`)
  await until('listening again', () => run(`document.getElementById('live-state').textContent === 'listening'`), 5000)
  const updatesAtResume = await run('window.__speech.captions.length')
  await untilAudio('speech-mic', mic.seconds + 12)
  const text2 = await panelText()
  const updatesAfter = (await run('window.__speech.captions.length')) - updatesAtResume
  await stop('pause')
  const words = distinctWords(mic)
  const during = words.filter((w) => w.at >= pauseAt + MARGIN && w.end <= resumeAt - MARGIN)
  const after = words.filter((w) => w.at >= resumeAt + MARGIN)
  const justBefore = words.filter((w) => w.at >= pauseAt - 3 && w.end <= pauseAt - MARGIN / 2)
  const justAfter = words.filter((w) => w.at >= resumeAt + MARGIN / 2 && w.end <= resumeAt + 4)
  const heardDuring = during.filter((w) => has(text2, w.word)).map((w) => w.word)
  const heardAfter = after.filter((w) => has(text2, w.word)).map((w) => w.word)
  const heardJustBefore = justBefore.filter((w) => has(text2, w.word)).map((w) => w.word)
  const heardJustAfter = justAfter.filter((w) => has(text2, w.word)).map((w) => w.word)
  console.log(`   Caption text:\n   ${text2}`)
  verdict('the words just before Pause are captioned', heardJustBefore.length >= Math.ceil(justBefore.length / 2), `${heardJustBefore.length} of ${justBefore.length} (${justBefore.map((w) => w.word).join(', ')})`)
  verdict('the words just after Resume are captioned', heardJustAfter.length >= Math.ceil(justAfter.length / 2), `${heardJustAfter.length} of ${justAfter.length} (${justAfter.map((w) => w.word).join(', ')})`)
  verdict('captions go on after Resume', updatesAfter > 0 && heardAfter.length >= Math.ceil(after.length / 2), `${updatesAfter} updates after Resume; ${heardAfter.length} of ${after.length} words said after it captioned (${heardAfter.join(', ')})`)
  verdict('nothing said while paused is captioned', heardDuring.length === 0, `${heardDuring.length} of ${during.length} words said while paused captioned${heardDuring.length ? ` (${heardDuring.join(', ')})` : ''}; checked: ${during.map((w) => w.word).join(', ')}`)
  results.pause = { text: text2, heardDuring, heardAfter, heardJustBefore, heardJustAfter }

  // ---- 3. muted microphone, speech on the call (where the build has Mute)
  if (!hasMute) {
    console.log('\n3. SKIPPED: this build has no Mute')
    results.mute = 'skipped: no Mute in this build'
  } else {
    const unmuteAt = call.seconds + 1.5
    console.log(`\n3. Microphone muted from Start with the call speaking (${call.seconds} s: "${call.text}"), Unmute at ${unmuteAt.toFixed(1)} s`)
    await run(`document.getElementById('mute-btn').click(); true`)
    await until('armed to start muted', () => run(`document.getElementById('mute-btn').getAttribute('aria-pressed') === 'true'`))
    await record('Captions mute check', { mic: 'speech-mic', call: 'speech-call' })
    if (!(await run(`rec.mute.muted() && typeof callAudioLive === 'function' && callAudioLive(rec)`))) {
      console.log('SKIPPED  part 3: the recording has no call audio here (on macOS: the BlackHole path with a BlackHole device)')
      await stop('mute')
      await run(`document.getElementById('mute-btn').click(); true`)
      results.mute = 'skipped: no call audio'
    } else {
      await untilAudio('speech-mic', unmuteAt)
      await run(`document.getElementById('mute-btn').click(); true`)
      await until('unmuted', () => run('!rec.mute.muted()'))
      await untilAudio('speech-mic', mic.seconds + 12)
      const text3 = await panelText()
      await stop('mute')
      const micWords = distinctWords(mic).filter((w) => !distinctWords(call).some((c) => c.word === w.word))
      const mutedSaid = micWords.filter((w) => w.end <= unmuteAt - MARGIN)
      const unmutedSaid = micWords.filter((w) => w.at >= unmuteAt + MARGIN)
      const callWords = distinctWords(call).filter((w) => !micWords.some((m) => m.word === w.word))
      const leaked = mutedSaid.filter((w) => has(text3, w.word)).map((w) => w.word)
      const callHeard = callWords.filter((w) => has(text3, w.word)).map((w) => w.word)
      const micBack = unmutedSaid.filter((w) => has(text3, w.word)).map((w) => w.word)
      console.log(`   Caption text:\n   ${text3}`)
      verdict('nothing said into the muted microphone is captioned', leaked.length === 0, `${leaked.length} of ${mutedSaid.length} muted words captioned${leaked.length ? ` (${leaked.join(', ')})` : ''}`)
      verdict('the call is captioned while muted', callHeard.length >= Math.ceil(callWords.length / 2), `${callHeard.length} of ${callWords.length} call words (${callHeard.join(', ')})`)
      verdict('the microphone is captioned again after Unmute', micBack.length >= Math.ceil(unmutedSaid.length / 2), `${micBack.length} of ${unmutedSaid.length} words said after Unmute (${micBack.join(', ')})`)
      results.mute = { text: text3, leaked, callHeard, micBack }
    }
  }

  // ---- 4. sound that is not speech, and speech over music
  const chunkLines = async () => (await run('window.__speech.chunks')).map((c) => `     ${c.seconds} s${c.flush ? ' (Pause)' : ''}: model ${JSON.stringify(c.heard)}${c.scores ? ` (no speech ${c.scores.noSpeech.toFixed(2)}, log-prob ${c.scores.avgLogprob.toFixed(2)})` : ''} -> kept ${JSON.stringify(c.kept)}`)
  results.noise = {}
  for (const [name, what, seconds] of [['room', 'quiet room tone', 20], ['music', 'instrumental music', 24]]) {
    console.log(`\n4. ${what[0].toUpperCase()}${what.slice(1)}, ${seconds} s`)
    await record(`Captions ${what} check`, { mic: name, call: null })
    await untilAudio(name, seconds + 7)
    const said = await panelText()
    const lines = await chunkLines()
    await stop(name)
    console.log(`   Caption text: ${JSON.stringify(said)}`)
    for (const line of lines) console.log(line)
    verdict(`${what} gives no caption text`, said.trim() === '', said.trim() ? JSON.stringify(said) : '')
    results.noise[name] = { text: said, chunks: lines }
  }
  console.log('\n4. The microphone speech over the music')
  await record('Captions speech over music check', { mic: 'speech-music', call: null })
  await untilAudio('speech-music', mic.seconds + 12)
  const text4 = await panelText()
  const lines4 = await chunkLines()
  await stop('speech over music')
  const wer4 = wordErrors(mic.text, text4)
  const keys4 = { Thursday: has(text4, 'thursday'), Maria: has(text4, 'maria'), 'forty two thousand': /forty[\s-]two thousand|42,?000/i.test(text4) }
  console.log(`   Caption text:\n   ${text4}`)
  for (const line of lines4) console.log(line)
  verdict('speech over music is captioned', Object.values(keys4).every(Boolean) && wer4.rate <= 0.3, `word error rate ${(wer4.rate * 100).toFixed(1)}% (${wer4.errors} errors in ${wer4.words} words); ${Object.entries(keys4).map(([k, v]) => `${k} ${v ? 'present' : 'MISSING'}`).join(', ')}`)
  results.noise.speechMusic = { text: text4, wer: wer4.rate, keys: keys4, chunks: lines4 }

  // ---- real-time factor: a second copy of the same model on the same adapter
  const rtf = await run(`(async () => {
    const { pipeline } = await import('../node_modules/@huggingface/transformers/dist/transformers.min.js')
    const asr = await pipeline('automatic-speech-recognition', 'onnx-community/whisper-base.en', { device: 'webgpu' })
    const ctx = new OfflineAudioContext(1, Math.ceil(window.__speech.buffers['speech-mic'].duration * 16000), 16000)
    const src = ctx.createBufferSource(); src.buffer = window.__speech.buffers['speech-mic']; src.connect(ctx.destination); src.start()
    const pcm = (await ctx.startRendering()).getChannelData(0)
    const times = []
    for (let i = 0; i + 5 * 16000 <= pcm.length; i += 5 * 16000) {
      const t = performance.now(); await asr(pcm.slice(i, i + 5 * 16000)); times.push((performance.now() - t) / 1000)
    }
    return times
  })()`)
  const warm = rtf.slice(1)
  const mean = warm.reduce((a, b) => a + b, 0) / warm.length
  console.log(`\nInference per 5-second chunk: first ${rtf[0].toFixed(2)} s (warm-up), then ${warm.map((t) => t.toFixed(2)).join(', ')} s; real-time factor ${(mean / 5).toFixed(3)} (${mean.toFixed(2)} s per 5 s)`)
  results.rtf = { first: rtf[0], warm, factor: mean / 5 }

  console.log(`\n${results.ok ? 'PASS' : 'FAIL'}: live captions on speech (${adapter})`)
  if (process.env.FORGENOTES_SPEECH_RESULT) fs.writeFileSync(process.env.FORGENOTES_SPEECH_RESULT, JSON.stringify({ adapter, ...results }, null, 2))
  finish(results.ok ? 0 : 1)
}).catch((error) => {
  console.error(error && error.stack ? error.stack : error)
  finish(1)
})
