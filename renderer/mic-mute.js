// Mute my microphone, for the desktop recorders. Shared by the macOS and Windows apps: keep
// the two copies identical.
//
// Only an Online call recording can be muted: it records two tracks, the microphone and the
// call audio, and muting stops the microphone being recorded while the call audio goes on.
// An In person recording has one microphone and nothing else, so it offers no mute (Pause is
// there for that).
//
// How a recording is muted (app.js): the microphone's MediaStreamTrack is disabled. The
// device stays open and the track keeps delivering audio on the recording's clock, but every
// sample is a digital zero (the W3C rule for a disabled track), so the microphone track keeps
// its segments, its offsets and its uploads, and nothing the microphone hears is written.
// Both tracks also start a new segment at the moment of muting and of unmuting, so the
// encoder of a muted stretch is never handed the sound from before it.
//
// What is kept: the muted stretches, as [{ start_ms, end_ms }] on the recording's clock
// (capture-clock.js: paused and asleep time is not counted), from the start of the recording.
// A stretch still running has end_ms null. They are kept in meta.json with the recording
// (micMutedSpans), so a recording recovered after a crash keeps them, and they are sent as
// mic_muted_spans with forgenotes-finalize-session: always, as [] when never muted.
//
// Pure: no DOM, no Electron. A plain script: index.html loads it before app.js
// (window.FnMicMute) and the node tests require it.
'use strict'
;(function (root, factory) {
  const api = factory()
  if (typeof module === 'object' && module.exports) module.exports = api
  else root.FnMicMute = api
})(typeof window !== 'undefined' ? window : globalThis, function () {
  // localStorage: 'true' = every Online call recording starts with the microphone muted.
  const START_MUTED_KEY = 'fn_start_mic_muted'
  const MAX_SPANS = 5000

  const MUTED_CALL = 'Microphone muted. Call audio is still recording.'
  // An Online call recording without call audio (it could not be captured): muted, nothing
  // at all is being recorded.
  const MUTED_NOTHING = 'Microphone muted. Nothing is being recorded.'
  // Call audio asked for and not settled yet (macOS, the first seconds after Start): no claim.
  const MUTED_STARTING = 'Microphone muted.'

  // A sample this small is a digital zero: the Opus decoder gives back values around 1e-34
  // for input that was all zeros, and anything under 1e-20 is hundreds of dB below the
  // quietest sound a 24-bit file can hold.
  const DIGITAL_ZERO = 1e-20

  function canMute(profile) {
    return profile === 'remote_dual_track'
  }

  // The setting "Start with my microphone muted". Off unless chosen; unreadable is off.
  function readStartMuted(storage) {
    try {
      return Boolean(storage) && storage.getItem(START_MUTED_KEY) === 'true'
    } catch {
      return false
    }
  }

  function saveStartMuted(on, storage) {
    try {
      storage.setItem(START_MUTED_KEY, on ? 'true' : 'false')
    } catch { /* storage blocked: the choice applies until the app closes */ }
  }

  // What the window, the floating bar, the popover and the tray say while muted. callAudio:
  // true or 'live' (being recorded), 'starting' (asked for, no answer yet: no claim either
  // way), anything else (none).
  function mutedSentence(callAudio) {
    if (callAudio === 'starting') return MUTED_STARTING
    return callAudio === true || callAudio === 'live' ? MUTED_CALL : MUTED_NOTHING
  }

  // Said before Start when the next recording will begin muted. callAudio: true (the device
  // check has it), 'checking' (no answer yet: no claim), anything else (none).
  function armedSentence(callAudio) {
    if (callAudio === 'checking') return 'Your microphone starts muted.'
    return callAudio === true
      ? 'Your microphone starts muted. Call audio still records.'
      : 'Your microphone starts muted. Nothing is recorded until you unmute.'
  }

  // The same, in one line, for the popover before Start (it keeps one line of room for it).
  function armedShort(callAudio) {
    if (callAudio === 'checking') return 'Starts muted.'
    return callAudio === true ? 'Starts muted. Call audio still records.' : 'Starts muted. Nothing is recorded.'
  }

  function wholeMs(value) {
    if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null
    const n = Number(value)
    return Number.isFinite(n) && n >= 0 ? Math.round(n) : null
  }

  // Well-formed stretches only, in order. end_ms null is a stretch still running.
  function cleanSpans(raw) {
    if (!Array.isArray(raw)) return []
    const out = []
    for (const span of raw.slice(0, MAX_SPANS)) {
      if (!span || typeof span !== 'object') continue
      const start = wholeMs(span.start_ms)
      if (start === null) continue
      const open = span.end_ms === null || span.end_ms === undefined
      const end = open ? null : wholeMs(span.end_ms)
      if (!open && (end === null || end < start)) continue
      out.push({ start_ms: start, end_ms: end })
    }
    return out.sort((a, b) => a.start_ms - b.start_ms)
  }

  // Every stretch closed: one still running ends at endMs (the end of the recording). Cut to
  // [0, endMs] when the end is known; empty stretches dropped, overlapping ones merged.
  function closeSpans(raw, endMs) {
    const end = wholeMs(endMs)
    const list = []
    for (const span of cleanSpans(raw)) {
      let from = span.start_ms
      let to = span.end_ms === null ? (end === null ? span.start_ms : Math.max(end, span.start_ms)) : span.end_ms
      if (end !== null) {
        from = Math.min(from, end)
        to = Math.min(to, end)
      }
      if (to > from) list.push({ start_ms: from, end_ms: to })
    }
    const merged = []
    for (const span of list) {
      const last = merged[merged.length - 1]
      if (last && span.start_ms <= last.end_ms) last.end_ms = Math.max(last.end_ms, span.end_ms)
      else merged.push({ ...span })
    }
    return merged
  }

  // One recording's muted stretches. `saved`: what meta.json held, to carry on from.
  function createMuteSpans(saved) {
    // Only the last stretch can still be running: an earlier one with no end is dropped.
    const spans = cleanSpans(saved).filter((span, i, all) => span.end_ms !== null ? span.end_ms > span.start_ms : i === all.length - 1)
    let open = spans.length && spans[spans.length - 1].end_ms === null ? spans[spans.length - 1] : null

    function finish(atMs) {
      if (!open) return false
      const at = wholeMs(atMs)
      open.end_ms = Math.max(open.start_ms, at === null ? open.start_ms : at)
      if (open.end_ms === open.start_ms) spans.splice(spans.indexOf(open), 1)
      open = null
      return true
    }

    return {
      muted: () => open !== null,
      // Muted at atMs on the recording clock. False when it already was.
      mute(atMs) {
        if (open) return false
        const at = wholeMs(atMs) ?? 0
        const last = spans[spans.length - 1]
        // Muted again where the last stretch ended (no time in between): one stretch.
        if (last && last.end_ms === at) { last.end_ms = null; open = last; return true }
        open = { start_ms: Math.max(at, last ? last.end_ms : 0), end_ms: null }
        spans.push(open)
        return true
      },
      // Unmuted at atMs. False when it was not muted.
      unmute: finish,
      // The recording stopped while muted: the stretch ends with it.
      close: finish,
      spans: () => spans.map((span) => ({ ...span })),
      // Muted milliseconds up to `nowMs` (for the running stretch).
      mutedMs(nowMs) {
        return spans.reduce((sum, span) => sum + Math.max(0, (span.end_ms === null ? (wholeMs(nowMs) ?? span.start_ms) : span.end_ms) - span.start_ms), 0)
      },
    }
  }

  // Where a saved recording ends on its clock: the end of its last segment, else durationSec.
  function recordingEndMs(meta, files) {
    const list = Array.isArray(files) && files.length ? files : (meta && Array.isArray(meta.segments) ? meta.segments : [])
    let end = null
    for (const segment of list) {
      const start = Number(segment && segment.startOffsetMs)
      const length = Number(segment && segment.durationMs)
      if (Number.isFinite(start) && Number.isFinite(length)) end = Math.max(end ?? 0, start + length)
    }
    if (end !== null) return Math.round(end)
    const seconds = Number(meta && meta.durationSec)
    return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : null
  }

  // mic_muted_spans for forgenotes-finalize-session: always an array; [] for an In person
  // recording and for one never muted. A stretch left running by a crash ends where the
  // recording ends.
  function finalizeMutedSpans(meta, files) {
    if (!meta || meta.capture_profile === 'room_single_mic') return []
    return closeSpans(meta.micMutedSpans, recordingEndMs(meta, files))
  }

  // Muted milliseconds in kept stretches, closed at endMs.
  function mutedMsOf(spans, endMs) {
    return closeSpans(spans, endMs).reduce((sum, span) => sum + span.end_ms - span.start_ms, 0)
  }

  // "3 minutes", "1 minute", "45 seconds", "1 hour 5 minutes": a length in words.
  function lengthInWords(ms) {
    const seconds = Math.max(0, Math.round(ms / 1000))
    if (seconds < 60) return `${seconds} second${seconds === 1 ? '' : 's'}`
    const minutes = Math.round(seconds / 60)
    if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'}`
    const hours = Math.floor(minutes / 60)
    const rest = minutes % 60
    return `${hours} hour${hours === 1 ? '' : 's'}${rest ? ` ${rest} minute${rest === 1 ? '' : 's'}` : ''}`
  }

  // The first sentence said after Stop about a recording that has no call audio, from its kept
  // muted stretches: null when it was never muted (the app's own sentence stands). Muted
  // throughout (to within a quarter of a second), nothing at all was recorded, and that is said plainly.
  function noCallAudioHead({ mutedMs = 0, lengthMs = 0 } = {}) {
    if (!(mutedMs > 0)) return null
    if (mutedMs >= lengthMs - 250) return 'Nothing was recorded: your microphone was muted for the whole recording and there was no call audio.'
    return `This recording has no call audio, and your microphone was muted for ${lengthInWords(mutedMs)} of it. Only the time it was unmuted was recorded.`
  }

  // ---- what is said about call audio while muted ---------------------------------------
  // Muted with no call audio being recorded, nothing is being recorded: a sentence that says
  // the microphone is, is not true then. These are the apps' own sentences that say so (the
  // Windows and macOS warnings about missing call audio); each loses that claim and keeps the
  // rest, what went wrong and what to do. Anything else is left as it is.
  const MIC_CLAIM = /only your microphone|microphone only|mic only|microphone is still being recorded|as your microphone/i
  function withoutMicClaim(text) {
    return String(text || '')
      .replace(/,? so only your microphone is being recorded\./g, '.')
      .replace(/\s*Only your microphone is being recorded so far\.\s*/g, ' ')
      .replace(/\s*Recording the microphone only\.\s*/g, ' ')
      .replace(/; your microphone is still being recorded\./g, '.')
      .replace(/, so it is recorded once, as your microphone\./g, '.')
      .replace(/, mic only$/, '')
      .replace(/\s+/g, ' ')
      .trim()
  }

  // ---- stop on silence ----------------------------------------------------------------
  // While muted, the microphone is left out of the readings: it carries zeros, and the call
  // alone says whether anyone is talking. Null when nothing is left to read.
  function silenceLevels(levels, { muted = false } = {}) {
    if (!levels || !muted) return levels
    const rest = {}
    for (const [track, level] of Object.entries(levels)) if (track !== 'mic') rest[track] = level
    return Object.keys(rest).length ? rest : null
  }

  // The silence timer stands still while paused, and while muted with no call audio being
  // recorded: a deliberate mute is not silence, and with nothing recorded there is nothing
  // to judge.
  function silenceHold({ paused = false, muted = false, callAudio = false } = {}) {
    return Boolean(paused) || (Boolean(muted) && !callAudio)
  }

  // ---- checking what was written --------------------------------------------------------
  // samples: one channel of decoded audio. Looks at [fromMs, toMs) and says whether every
  // sample in it is a digital zero, and if not where the first one that is not is.
  function silentStretch(samples, sampleRate, fromMs, toMs) {
    const rate = sampleRate || 48000
    const from = Math.max(0, Math.ceil((fromMs * rate) / 1000))
    const to = Math.min(samples.length, Math.floor((toMs * rate) / 1000))
    let loud = 0
    let first = -1
    let maxAbs = 0
    for (let i = from; i < to; i++) {
      const value = Math.abs(samples[i])
      if (value > maxAbs) maxAbs = value
      if (value > DIGITAL_ZERO || Number.isNaN(value)) {
        loud += 1
        if (first < 0) first = i
      }
    }
    const count = Math.max(0, to - from)
    return { samples: count, loud, maxAbs, firstLoudMs: first < 0 ? null : (first * 1000) / rate, silent: count > 0 && loud === 0 }
  }

  return {
    START_MUTED_KEY,
    MUTED_CALL,
    MUTED_NOTHING,
    MUTED_STARTING,
    DIGITAL_ZERO,
    canMute,
    readStartMuted,
    saveStartMuted,
    mutedSentence,
    armedSentence,
    armedShort,
    cleanSpans,
    closeSpans,
    createMuteSpans,
    recordingEndMs,
    finalizeMutedSpans,
    mutedMsOf,
    lengthInWords,
    noCallAudioHead,
    MIC_CLAIM,
    withoutMicClaim,
    silenceLevels,
    silenceHold,
    silentStretch,
  }
})
