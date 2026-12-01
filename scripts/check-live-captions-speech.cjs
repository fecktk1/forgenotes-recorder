// A by-hand check of what live captions SAY, not part of `npm test`: it needs the network the
// first time (the caption model, about 80 MB from huggingface.co) and a machine with WebGPU.
// check-live-captions-engine.cjs proves only that the engine and the model load (on a tone);
// this one plays real speech with known words through the real recorder window and compares
// the caption text with the script.
//
//   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/make-caption-speech.ps1 -OutDir <folder>
//   set FORGENOTES_SPEECH_DIR=<folder>
//   npm run check:live-captions-speech
//
// The speech is Windows text to speech (make-caption-speech.ps1): <folder>/speech-mic.wav (and
// .json, the script with when each word is spoken) is the microphone, speech-call.wav the call
// audio. Both are played into the page as the recording's tracks (getUserMedia and
// getDisplayMedia answer with them), so the recorder, the mute and the pause are the real ones.
//
// Three recordings:
//   1. accuracy: the microphone speech alone. Prints the caption text the panel shows, the
//      word error rate against the script (lowercased, punctuation stripped) and how far the
//      captions ran behind the audio. Passes at 15% or lower with "Thursday", "Maria" and
//      "forty two thousand" (or 42,000) in the text.
//   2. pause and resume in the middle: the captions go on after Resume, and nothing spoken
//      while paused is captioned.
//   3. muted microphone with call audio: the call is captioned, nothing said into the muted
//      microphone is, and after Unmute the microphone is captioned again.
// Then the real-time factor: seconds of inference for each 5-second chunk, measured with a
// second copy of the same model on the same adapter.
//
// Extra Chromium switches can be given after the script, e.g. a software WebGPU adapter:
//   electron scripts/check-live-captions-speech.cjs --enable-unsafe-webgpu --enable-unsafe-swiftshader --use-webgpu-adapter=swiftshader
const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const speechDir = process.env.FORGENOTES_SPEECH_DIR
if (!speechDir || !fs.existsSync(path.join(speechDir, 'speech-mic.wav'))) {
  console.error('Set FORGENOTES_SPEECH_DIR to a folder made by scripts/make-caption-speech.ps1')
  process.exit(2)
}
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''))
const mic = readJson(path.join(speechDir, 'speech-mic.json'))
const call = readJson(path.join(speechDir, 'speech-call.json'))
const wavB64 = (name) => fs.readFileSync(path.join(speechDir, `${name}.wav`)).toString('base64')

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
    localStorage.setItem('fn_live_captions', 'on'); localStorage.setItem('fn_start_mic_muted', 'false'); true`)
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
    const speech = { ctx, buffers, next: null, started: {}, captions: [], states: [] }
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
    navigator.mediaDevices.getUserMedia = async () => { const n = speech.next; if (!n) return silent(); speech.next = { ...n, mic: undefined, used: true }; return play(n.mic) }
    navigator.mediaDevices.getDisplayMedia = async () => { const n = speech.next; speech.next = null; return play(n && n.call) }
    window.addEventListener('fn-live', (event) => {
      const d = event.detail || {}
      if (d.type === 'text') speech.captions.push({ t: performance.now(), text: d.text })
      if (d.type === 'state') speech.states.push({ t: performance.now(), state: d.state, message: d.message || '' })
    })
    return true
  })()`)

  await run(`document.getElementById('local-record-btn').click(); true`)
  await until('the device check', () => run(`document.getElementById('pf-mic') && !/Checking/.test(document.getElementById('pf-mic').textContent)`))
  await run(`document.getElementById('mode-online').click(); true`)
  await until('the Online call setup', () => run(`!document.getElementById('mute-btn').classList.contains('hidden') && !/Checking/.test(document.getElementById('preflight-results').textContent)`))

  // Starts a recording with these sounds and waits for the captions to listen. Returns when
  // the speech started (page clock).
  async function record(title, sounds) {
    await run(`window.__speech.next = ${JSON.stringify(sounds)}; window.__speech.captions = []; window.__speech.states = []; window.__speech.started = {};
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
  const during = words.filter((w) => w.at >= pauseAt + 0.5 && w.end <= resumeAt - 0.5)
  const after = words.filter((w) => w.at >= resumeAt + 0.5)
  const heardDuring = during.filter((w) => has(text2, w.word)).map((w) => w.word)
  const heardAfter = after.filter((w) => has(text2, w.word)).map((w) => w.word)
  console.log(`   Caption text:\n   ${text2}`)
  verdict('captions go on after Resume', updatesAfter > 0 && heardAfter.length >= Math.ceil(after.length / 2), `${updatesAfter} updates after Resume; ${heardAfter.length} of ${after.length} words said after it captioned (${heardAfter.join(', ')})`)
  verdict('nothing said while paused is captioned', heardDuring.length === 0, `${heardDuring.length} of ${during.length} words said while paused captioned${heardDuring.length ? ` (${heardDuring.join(', ')})` : ''}; checked: ${during.map((w) => w.word).join(', ')}`)
  results.pause = { text: text2, heardDuring, heardAfter }

  // ---- 3. muted microphone, speech on the call
  const unmuteAt = call.seconds + 1.5
  console.log(`\n3. Microphone muted from Start with the call speaking (${call.seconds} s: "${call.text}"), Unmute at ${unmuteAt.toFixed(1)} s`)
  await run(`document.getElementById('mute-btn').click(); true`)
  await until('armed to start muted', () => run(`document.getElementById('mute-btn').getAttribute('aria-pressed') === 'true'`))
  await record('Captions mute check', { mic: 'speech-mic', call: 'speech-call' })
  if (!(await run('rec.mute.muted() && callAudioLive(rec)'))) throw new Error('the recording did not start muted with call audio')
  await untilAudio('speech-mic', unmuteAt)
  await run(`document.getElementById('mute-btn').click(); true`)
  await until('unmuted', () => run('!rec.mute.muted()'))
  await untilAudio('speech-mic', mic.seconds + 12)
  const text3 = await panelText()
  await stop('mute')
  const micWords = distinctWords(mic).filter((w) => !distinctWords(call).some((c) => c.word === w.word))
  const mutedSaid = micWords.filter((w) => w.end <= unmuteAt - 0.3)
  const unmutedSaid = micWords.filter((w) => w.at >= unmuteAt + 0.5)
  const callWords = distinctWords(call).filter((w) => !micWords.some((m) => m.word === w.word))
  const leaked = mutedSaid.filter((w) => has(text3, w.word)).map((w) => w.word)
  const callHeard = callWords.filter((w) => has(text3, w.word)).map((w) => w.word)
  const micBack = unmutedSaid.filter((w) => has(text3, w.word)).map((w) => w.word)
  console.log(`   Caption text:\n   ${text3}`)
  verdict('nothing said into the muted microphone is captioned', leaked.length === 0, `${leaked.length} of ${mutedSaid.length} muted words captioned${leaked.length ? ` (${leaked.join(', ')})` : ''}`)
  verdict('the call is captioned while muted', callHeard.length >= Math.ceil(callWords.length / 2), `${callHeard.length} of ${callWords.length} call words (${callHeard.join(', ')})`)
  verdict('the microphone is captioned again after Unmute', micBack.length >= Math.ceil(unmutedSaid.length / 2), `${micBack.length} of ${unmutedSaid.length} words said after Unmute (${micBack.join(', ')})`)
  results.mute = { text: text3, leaked, callHeard, micBack }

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
