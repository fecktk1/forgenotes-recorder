// Live captions for the desktop recorder — Whisper running entirely on this machine.
//
// The same posture as the iPhone's live preview, arrived at differently: iOS has an OS
// recognizer, so here Whisper (base.en, ONNX) runs in-process on WebGPU via transformers.js.
// The properties that matter are identical:
//
//   * ON-DEVICE. Audio never leaves the machine for captioning. The one network touch is
//     downloading the model itself (~80 MB from huggingface.co, once, cached after) — bytes
//     in, never audio out. The privacy page's claims survive unchanged.
//   * PREVIEW-ONLY. Nothing here is stored or uploaded; the server transcript, produced
//     after upload, stays authoritative.
//   * UNABLE TO HURT THE RECORDING. This module taps a merged copy of the streams through
//     its own AudioContext. Every failure — no WebGPU, download refused, inference dying —
//     degrades to "no captions", never to "no audio".
//
// Chunked rather than truly streaming: buffered PCM is transcribed every few seconds, each
// chunk independently, ending at the quietest moment near the end of what has buffered so
// that words are rarely cut in two, and skipped when it is silence. For glanceable
// reassurance that the meeting is being heard, that is the right trade. Pausing transcribes
// what has buffered so far, so the words just before Pause are not lost.
//
// Whisper writes things that were never said when it hears no speech: "[Music]", "(upbeat
// music)", "you you you", "Thank you." for a quiet room or a song. Three guards keep them out:
// its own judgement that a chunk holds no speech (read from its logits, see watchScores),
// bracketed annotations removed, and a chunk that is only a known filler dropped. On machines without WebGPU the
// feature reports itself unsupported and stays out of the way — WASM-only inference cannot
// keep up with real time, and captions that lag a minute behind are worse than none.
//
// Talks to the classic-script app via window.fnLive (control) and 'fn-live' CustomEvents
// (state/text/progress out). app.js stays free of module machinery.

import { pipeline, env } from '../node_modules/@huggingface/transformers/dist/transformers.min.js'

// Models come from the HF hub and cache in the profile's Cache Storage; nothing is bundled.
env.allowLocalModels = false

// The speech engine's own files (ONNX Runtime's .mjs and .wasm) ship inside the app, next to
// transformers.min.js. Without this the library fetches them from cdn.jsdelivr.net, which the
// page's Content-Security-Policy refuses, and captions fail with "no available backend found".
env.backends.onnx.wasm.wasmPaths = new URL('../node_modules/@huggingface/transformers/dist/', import.meta.url).href

const MODEL_ID = 'onnx-community/whisper-base.en'
// Pinned to verified Hugging Face commit SHA for onnx-community/whisper-base.en.
const MODEL_REVISION = '51eefc0af78b103839eda9e7e4f4186acc6517fe'
/// Transcribe whatever has buffered every this-many ms. If inference is still running when
/// the tick fires, the buffer simply keeps growing and the next run takes a bigger bite —
/// self-pacing on slower GPUs.
const STRIDE_MS = 5_000
/// Whisper's window is 30 s. Older buffered audio beyond this is dropped with a marker —
/// falling progressively further behind live is the one thing captions must never do.
const MAX_CHUNK_SECONDS = 28
const SAMPLE_RATE = 16_000
/// Keep roughly what the iOS preview keeps.
const MAX_TEXT_CHARS = 12_000

const state = {
  asr: null,
  loading: null,
  ctx: null,
  sources: [],
  workletNode: null,
  buffered: [],
  bufferedSamples: 0,
  timer: null,
  paused: false,
  running: false,
  transcribing: false,
  text: '',
  failures: 0,
  generation: 0, // which start() owns the running captions
  scorer: null, // Whisper's own judgement of each chunk (watchScores)
  flushAfter: false, // Pause came while a chunk was being transcribed: transcribe the rest after it
}

function emit(detail) {
  window.dispatchEvent(new CustomEvent('fn-live', { detail }))
}

function enabled() {
  try { return localStorage.getItem('fn_live_captions') !== 'off' } catch { return true }
}

function setEnabled(on) {
  try { localStorage.setItem('fn_live_captions', on ? 'on' : 'off') } catch { /* private mode */ }
  if (!on) stop()
  emit({ type: 'enabled', enabled: on })
}

function supported() {
  return typeof navigator !== 'undefined' && !!navigator.gpu
}

/// navigator.gpu is there even where no graphics adapter is offered to it (a driver Chromium
/// blocks, a virtual machine, Remote Desktop on Windows). Asked before anything is
/// downloaded, so such a machine says "unavailable" instead of fetching the model and failing.
/// A software (fallback) adapter counts as none: it runs Whisper about ten times slower than
/// real time, and captions that lag minutes behind are worse than none.
async function adapterOffered() {
  try {
    const adapter = await navigator.gpu.requestAdapter()
    return Boolean(adapter) && !(adapter.info && adapter.info.isFallbackAdapter)
  } catch {
    return false
  }
}

async function ensureModel() {
  if (state.asr) return state.asr
  if (!state.loading) {
    emit({ type: 'state', state: 'loading' })
    state.loading = pipeline('automatic-speech-recognition', MODEL_ID, {
      device: 'webgpu',
      revision: MODEL_REVISION,
      progress_callback: (p) => {
        if (p.status === 'progress' && p.total) {
          emit({ type: 'progress', file: p.file, progress: Math.round((p.loaded / p.total) * 100) })
        }
      },
    }).then((asr) => {
      state.asr = asr
      state.scorer = watchScores(asr)
      return asr
    }).catch((error) => {
      state.loading = null
      throw error
    })
  }
  return state.loading
}

/// Begin captioning a recording. `streams` carries the live MediaStreams; mic and system are
/// merged, because on a call the meeting is both sides of it.
async function start({ micStream, systemStream }) {
  if (!enabled() || state.running) return
  if (!supported()) {
    emit({ type: 'state', state: 'unsupported' })
    return
  }

  state.running = true
  const generation = ++state.generation
  const current = () => state.running && state.generation === generation // not stopped (or restarted) meanwhile
  state.paused = false
  state.text = ''
  state.failures = 0
  state.buffered = []
  state.bufferedSamples = 0

  if (!(await adapterOffered())) {
    if (current()) {
      state.running = false
      emit({ type: 'state', state: 'unsupported' })
    }
    return
  }
  if (!current()) return

  // The audio is tapped first and buffered while the model loads, so the first words of the
  // first recording are captioned too (the newest MAX_CHUNK_SECONDS of it, if loading is slow).
  try {
    // Constructed AT 16 kHz: Chromium resamples the sources into the graph, so the worklet
    // sees exactly what Whisper wants and no resampler is written by hand.
    const ctx = new AudioContext({ sampleRate: SAMPLE_RATE })
    state.ctx = ctx
    await ctx.audioWorklet.addModule('pcm-worklet.js')
    if (!current()) return // stopped meanwhile: stop() closed the context
    const node = new AudioWorkletNode(ctx, 'fn-pcm-tap', { numberOfOutputs: 0 })
    node.port.onmessage = (event) => {
      if (state.paused || !state.running) return
      state.buffered.push(event.data)
      state.bufferedSamples += event.data.length
      if (!state.asr) {
        while (state.bufferedSamples > MAX_CHUNK_SECONDS * SAMPLE_RATE && state.buffered.length > 1) state.bufferedSamples -= state.buffered.shift().length
      }
    }

    for (const stream of [micStream, systemStream]) {
      if (!stream) continue
      const source = ctx.createMediaStreamSource(stream)
      const gain = ctx.createGain()
      gain.gain.value = 0.5 // two live sources sum; halving keeps the mix out of clipping
      source.connect(gain)
      gain.connect(node)
      state.sources.push(source, gain)
    }
    state.workletNode = node
  } catch (error) {
    if (!current()) return
    teardown()
    state.running = false
    emit({ type: 'state', state: 'failed', message: `Captions couldn't start: ${error.message}` })
    return
  }

  try {
    await ensureModel()
  } catch (error) {
    if (!current()) return // stopped while the model downloaded
    teardown()
    state.running = false
    emit({ type: 'state', state: 'failed', message: `Couldn't load the caption model: ${error.message}` })
    return
  }
  if (!current()) return // stopped while the model downloaded

  state.timer = setInterval(tick, STRIDE_MS)
  emit({ type: 'state', state: state.paused ? 'paused' : 'listening' })
}

/// Quieter than this all through (about -60 dBFS), a chunk is not transcribed: Whisper
/// invents words ("you") for silence, and a muted microphone with a quiet call is exactly that.
const SILENCE_RMS = 0.001
/// Each chunk ends at the quietest moment of its last stretch, not wherever the timer fell, and
/// the rest waits for the next chunk: a word cut in half is a word Whisper guesses at.
const CUT_SEARCH_SECONDS = 1.5
const CUT_FRAME = SAMPLE_RATE / 50 // 20 ms

/// A chunk the model itself judges not to be speech, and whose words it is unsure of, is
/// dropped: the probability of "no speech" over 0.6 and an average log-probability under -1,
/// the thresholds of OpenAI's Whisper. transformers.js 3.8.1 returns neither score, so they are
/// read from the decoder's logits as it runs: the "no speech" token's probability at the start
/// of the transcript, and the log-probability of each token chosen after it.
const NO_SPEECH_THRESHOLD = 0.6
const LOGPROB_THRESHOLD = -1

function logSoftmax(data, offset, size) {
  let max = -Infinity
  for (let i = 0; i < size; i++) if (data[offset + i] > max) max = data[offset + i]
  let sum = 0
  for (let i = 0; i < size; i++) sum += Math.exp(data[offset + i] - max)
  const lse = max + Math.log(sum)
  const out = new Float32Array(size)
  for (let i = 0; i < size; i++) out[i] = data[offset + i] - lse
  return out
}

/// Wraps the model's forward pass to read the scores. Returns null (and changes nothing) when the
/// model is not one it understands; the other guards still apply then.
function watchScores(asr) {
  const model = asr && asr.model
  const ids = asr && asr.tokenizer && asr.tokenizer.model && asr.tokenizer.model.tokens_to_ids
  const noSpeechId = ids && typeof ids.get === 'function' ? (ids.get('<|nospeech|>') ?? ids.get('<|nocaptions|>')) : undefined
  if (!model || typeof model.forward !== 'function' || noSpeechId === undefined) return null
  const forward = model.forward.bind(model)
  let current = null
  model.forward = async (inputs) => {
    const out = await forward(inputs)
    try {
      const logits = out && out.logits
      const tokens = inputs && inputs.decoder_input_ids
      if (current && logits && tokens && logits.dims.length === 3) {
        const [, length, size] = logits.dims
        const data = logits.type === 'float32' ? logits.data : Float32Array.from(logits.data)
        if (current.last === null) {
          // The first pass reads the whole prompt; its first position follows <|startoftranscript|>.
          current.noSpeech = Math.exp(logSoftmax(data, 0, size)[noSpeechId])
        } else {
          current.sum += current.last[Number(tokens.data[tokens.data.length - 1])]
          current.count += 1
        }
        current.last = logSoftmax(data, (length - 1) * size, size)
      }
    } catch {
      current = null // unreadable: this chunk is judged by the other guards
    }
    return out
  }
  return {
    begin() { current = { noSpeech: null, sum: 0, count: 0, last: null } },
    end() {
      const scores = current && current.noSpeech !== null ? { noSpeech: current.noSpeech, avgLogprob: current.count ? current.sum / current.count : 0 } : null
      current = null
      return scores
    },
  }
}

/// Whole bracketed or parenthesised groups ("[Music]", "(bell chimes)", "[BLANK_AUDIO]") are
/// how Whisper labels sound that is not speech; nothing outside them is touched. So is a run of
/// "you you" at either end of a chunk, its word for a quiet stretch.
function withoutAnnotations(text) {
  return text
    .replace(/\[[^\[\]]*\]|\([^()]*\)/g, ' ')
    .replace(/^(\s*you\b[.,!?]?){2,}\s*/i, ' ')
    .replace(/([.!?])(\s+you\b[.,!?]?){2,}\s*$/i, '$1')
    .replace(/\s+([.,!?])/g, '$1').replace(/\s+/g, ' ').trim()
}

/// What Whisper says to a quiet room or to music, when that is all a chunk says.
const FILLERS = new Set(['you', 'thank you', 'thanks for watching', 'thank you for watching', 'thank you very much', 'bye'])
function onlyFiller(text) {
  const words = text.toLowerCase().replace(/[^\p{L}\p{N}'\s]/gu, ' ').split(/\s+/).filter(Boolean)
  if (!words.length) return true // punctuation alone, e.g. "."
  if (FILLERS.has(words.join(' '))) return true
  if (words.every((w) => w === 'you')) return true
  return words.length >= 3 && words.every((w) => w === words[0]) // one word over and over
}

function rms(audio, from = 0, to = audio.length) {
  let sum = 0
  for (let i = from; i < to; i++) sum += audio[i] * audio[i]
  return to > from ? Math.sqrt(sum / (to - from)) : 0
}

function quietestCut(audio) {
  const searchFrom = Math.max(SAMPLE_RATE, audio.length - CUT_SEARCH_SECONDS * SAMPLE_RATE)
  let best = audio.length
  let bestLevel = Infinity
  for (let at = audio.length - CUT_FRAME; at >= searchFrom; at -= CUT_FRAME) {
    const level = rms(audio, at, at + CUT_FRAME)
    if (level < bestLevel) { bestLevel = level; best = at + CUT_FRAME / 2 }
  }
  return Math.round(best)
}

/// flush: transcribe everything buffered, even while paused (Pause calls it, so that the words
/// just before Pause are captioned rather than lost or glued to the words after Resume).
async function tick({ flush = false } = {}) {
  if (!state.running || (state.paused && !flush)) return
  if (state.transcribing) { if (flush) state.flushAfter = true; return }
  if (state.bufferedSamples < SAMPLE_RATE) return // under a second of audio: nothing to say

  // Take everything buffered; keep only the newest window if we've fallen behind.
  let chunks = state.buffered
  let total = state.bufferedSamples
  state.buffered = []
  state.bufferedSamples = 0

  const cap = MAX_CHUNK_SECONDS * SAMPLE_RATE
  let dropped = false
  while (total > cap && chunks.length > 1) {
    total -= chunks.shift().length
    dropped = true
  }

  const whole = new Float32Array(total)
  let offset = 0
  for (const chunk of chunks) { whole.set(chunk, offset); offset += chunk.length }
  const cut = flush ? whole.length : quietestCut(whole)
  const audio = whole.subarray(0, cut)
  if (cut < whole.length) {
    // Put back ahead of whatever arrived meanwhile.
    state.buffered.unshift(whole.slice(cut))
    state.bufferedSamples += whole.length - cut
  }
  if (rms(audio) < SILENCE_RMS) return

  state.transcribing = true
  const generation = state.generation
  try {
    if (state.scorer) state.scorer.begin()
    const result = await state.asr(audio)
    const scores = state.scorer ? state.scorer.end() : null
    // Stopped (or a new recording started) while this ran: its words belong to no recording.
    if (!state.running || state.generation !== generation) return
    const heard = String(result?.text || '').trim()
    const notSpeech = Boolean(scores) && scores.noSpeech > NO_SPEECH_THRESHOLD && scores.avgLogprob < LOGPROB_THRESHOLD
    const cleaned = withoutAnnotations(heard)
    const addition = notSpeech || onlyFiller(cleaned) ? '' : cleaned
    // For the by-hand checks: what the model said and what was kept (the panel ignores it).
    emit({ type: 'chunk', seconds: audio.length / SAMPLE_RATE, flush, heard, kept: addition, scores })
    if (addition) {
      state.text = state.text
        ? `${state.text}${dropped ? ' …' : ''} ${addition}`
        : addition
      if (state.text.length > MAX_TEXT_CHARS) {
        const tail = state.text.slice(-MAX_TEXT_CHARS + 1_000)
        state.text = tail.slice(tail.indexOf(' ') + 1)
      }
      emit({ type: 'text', text: state.text })
    }
    state.failures = 0
  } catch (error) {
    if (!state.running || state.generation !== generation) return
    // A bad chunk is survivable; three in a row means the GPU path is genuinely unwell on
    // this machine, and captions bow out while the recording carries on untouched.
    state.failures += 1
    if (state.failures >= 3) {
      const message = `Captions stopped (${error.message}). The recording is unaffected.`
      stop()
      emit({ type: 'state', state: 'failed', message })
    }
  } finally {
    state.transcribing = false
    if (state.flushAfter) {
      state.flushAfter = false
      if (state.paused && state.running && state.generation === generation) tick({ flush: true })
    }
  }
}

function setPaused(paused) {
  const pausing = paused && !state.paused
  state.paused = paused
  if (state.running) emit({ type: 'state', state: paused ? 'paused' : 'listening' })
  if (pausing && state.running && state.asr) tick({ flush: true })
}

function teardown() {
  if (state.timer) { clearInterval(state.timer); state.timer = null }
  state.flushAfter = false
  state.buffered = []
  state.bufferedSamples = 0
  for (const nodeRef of state.sources) { try { nodeRef.disconnect() } catch { /* torn down */ } }
  state.sources = []
  if (state.workletNode) { try { state.workletNode.disconnect() } catch { /* torn down */ } state.workletNode = null }
  if (state.ctx) { state.ctx.close().catch(() => {}); state.ctx = null }
}

function stop() {
  teardown()
  state.running = false
  state.paused = false
  emit({ type: 'state', state: 'idle' })
}

window.fnLive = { start, stop, setPaused, setEnabled, enabled, supported }
emit({ type: 'ready' })
