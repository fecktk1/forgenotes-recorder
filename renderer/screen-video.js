// Screen video for Online call recordings, for the desktop recorders. Shared by the macOS and
// Windows apps: keep the two copies identical.
//
// Off unless the person turns on "Record video" (Settings, Online call), and only on a paid
// plan (forgenotes_plan_features: screen_video, server migration 20261203150000). Before each
// recording with video on, the person picks the ONE window or screen to record; nothing else on
// the computer is captured. The video is a third track beside the microphone and the call
// audio: the same segments (cut at the same moments, so each part plays on its own and carries
// its place on the recording's clock), the same local copy, the same upload, as track 'video'.
// The server's transcription worker builds the meeting's video from the parts afterwards.
//
// Sized for a meeting, not a film: at most 1280x720, 10 frames a second, about 600 kbit/s
// (roughly 270 MB an hour). Enough to read a shared slide and see who is talking.
//
// Pure: no DOM, no Electron. A plain script: index.html loads it before app.js
// (window.FnScreenVideo) and the node tests require it.
'use strict'
;(function (root, factory) {
  const api = factory()
  if (typeof module === 'object' && module.exports) module.exports = api
  else root.FnScreenVideo = api
})(typeof window !== 'undefined' ? window : globalThis, function () {
  const TRACK = 'video'
  const MAX_WIDTH = 1280
  const MAX_HEIGHT = 720
  const FRAME_RATE = 10
  const BITS_PER_SECOND = 600_000
  const PREFERENCE_KEY = 'forgenotes_screen_video'

  /** The constraints applied to the captured video track. */
  function trackConstraints() {
    return { width: { max: MAX_WIDTH }, height: { max: MAX_HEIGHT }, frameRate: { max: FRAME_RATE } }
  }

  /** The video type to record, the first the recorder supports; '' when none is. */
  function pickVideoMime(isTypeSupported) {
    for (const m of ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']) {
      try { if (isTypeSupported(m)) return m } catch { /* not this one */ }
    }
    return ''
  }

  /** MediaRecorder options for the video track. */
  function recorderOptions(mime) {
    return { ...(mime ? { mimeType: mime } : {}), videoBitsPerSecond: BITS_PER_SECOND }
  }

  /**
   * Whether this account may record video, from forgenotes_plan_features. 'unknown' when the
   * plan could not be read: the switch is then offered and the server has the last word (it
   * refuses video parts from a plan without the feature, and the recording keeps its audio).
   */
  function planAllows(planFeatures) {
    if (!planFeatures || typeof planFeatures !== 'object') return 'unknown'
    const flag = planFeatures.features && planFeatures.features.screen_video
    if (typeof flag === 'boolean') return flag
    if (typeof planFeatures.level === 'number') return planFeatures.level >= 1
    return 'unknown'
  }

  /** The person's choice, kept on this computer. Off unless turned on. */
  function readPreference(storage) {
    try { return storage.getItem(PREFERENCE_KEY) === 'on' } catch { return false }
  }
  function writePreference(storage, on) {
    try { storage.setItem(PREFERENCE_KEY, on ? 'on' : 'off') } catch { /* private storage */ }
  }

  /** Sources for the picker: windows first (the call's window is the usual pick), then screens,
   *  without this app's own windows. */
  function pickerSources(sources, ownTitles = []) {
    const own = new Set(ownTitles.map((t) => String(t || '').trim()).filter(Boolean))
    const list = (sources || []).filter((s) => s && s.id && !own.has(String(s.name || '').trim()))
    const kind = (s) => (String(s.id).startsWith('screen:') ? 1 : 0)
    return list.sort((a, b) => kind(a) - kind(b))
  }

  /** The upload's file type for a segment of this track. */
  function segmentType(track) {
    return track === TRACK ? 'video/webm' : 'audio/webm'
  }

  /** An upload refusal that should drop the rest of the video and keep the meeting going. */
  function dropsVideo(httpStatus) {
    return httpStatus >= 400 && httpStatus < 500
  }

  /** The upload order: every audio segment first, in its own order, then the video by part
   *  number. The meeting's audio is safe on the server before the video starts going up. */
  function audioFirst(segments) {
    const list = segments || []
    const audio = list.filter((s) => s.track !== TRACK)
    const video = list.filter((s) => s.track === TRACK).sort((a, b) => a.seq - b.seq)
    return [...audio, ...video]
  }

  return {
    TRACK, MAX_WIDTH, MAX_HEIGHT, FRAME_RATE, BITS_PER_SECOND,
    trackConstraints, pickVideoMime, recorderOptions, planAllows, readPreference, writePreference,
    pickerSources, segmentType, dropsVideo, audioFirst,
  }
})
