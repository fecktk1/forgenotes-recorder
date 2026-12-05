// Dual-channel local playback alignment (shared between renderer and Node unit tests).
// Keeps tracks with differing startOffsetMs aligned to a single recording timeline instead
// of starting late tracks at t=0 or looping backward when sibling tracks end.
(function initFnPlaybackSync(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory()
  } else {
    root.FnPlaybackSync = factory()
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildFnPlaybackSync() {
  'use strict'

  const EPSILON_SEC = 0.05

  function sortTrackFiles(files, track) {
    return (files || [])
      .filter((f) => f && f.track === track)
      .sort((a, b) => a.startOffsetMs - b.startOffsetMs || (a.seq || 0) - (b.seq || 0))
  }

  function covers(file, seconds) {
    const start = file.startOffsetMs / 1000
    const end = (file.startOffsetMs + file.durationMs) / 1000
    return start <= seconds + 0.001 && end > seconds + 0.001
  }

  // Given saved segment files, selected tracks, and a requested timeline position in seconds:
  //   - effectiveSec: where playback actually starts (jumps over empty gaps to the earliest next segment)
  //   - active: segments covering effectiveSec, each with its exact seek offsetSec
  //   - upcoming: tracks that start strictly after effectiveSec, with delayMs until they should join
  //   - master: the active segment whose end is latest
  function planPlaybackStep(files, selectedTracks, atSeconds) {
    const requested = Math.max(0, Number(atSeconds) || 0)
    const byTrack = new Map()
    for (const track of selectedTracks || []) {
      byTrack.set(track, sortTrackFiles(files, track))
    }

    const findCovering = (sec) => {
      const list = []
      for (const [track, trackFiles] of byTrack.entries()) {
        const hit = [...trackFiles].reverse().find((f) => covers(f, sec))
        if (hit) list.push({ track, file: hit })
      }
      return list
    }

    let effectiveSec = requested
    let activePairs = findCovering(effectiveSec)
    if (!activePairs.length) {
      let earliest = Infinity
      for (const trackFiles of byTrack.values()) {
        const next = trackFiles.find((f) => f.startOffsetMs / 1000 > requested - 0.001 && f.durationMs > 0)
        if (next && next.startOffsetMs / 1000 < earliest) earliest = next.startOffsetMs / 1000
      }
      if (!Number.isFinite(earliest)) {
        return { effectiveSec: null, active: [], upcoming: [], master: null }
      }
      effectiveSec = earliest
      activePairs = findCovering(effectiveSec)
    }

    const activeTracks = new Set(activePairs.map((p) => p.track))
    const active = activePairs.map(({ file }) => ({
      file,
      offsetSec: Math.max(0, effectiveSec - file.startOffsetMs / 1000),
    }))

    const master = active.reduce((best, item) => {
      if (!best) return item
      const bestEnd = best.file.startOffsetMs + best.file.durationMs
      const itemEnd = item.file.startOffsetMs + item.file.durationMs
      return itemEnd > bestEnd ? item : best
    }, null)

    const masterEndSec = master ? (master.file.startOffsetMs + master.file.durationMs) / 1000 : effectiveSec
    const upcoming = []
    for (const [track, trackFiles] of byTrack.entries()) {
      if (activeTracks.has(track)) continue
      const next = trackFiles.find((f) => f.startOffsetMs / 1000 > effectiveSec + 0.001 && f.startOffsetMs / 1000 < masterEndSec - EPSILON_SEC && f.durationMs > 0)
      if (next) {
        upcoming.push({
          file: next,
          delayMs: Math.max(0, Math.round((next.startOffsetMs / 1000 - effectiveSec) * 1000)),
        })
      }
    }

    return {
      effectiveSec,
      active,
      upcoming,
      master: master ? master.file : null,
    }
  }

  // Next timeline position after a master segment finishes at `afterEndSec`.
  // Never jumps backward to an earlier-started sibling segment.
  function nextPlaybackSeconds(files, selectedTracks, afterEndSec) {
    const wanted = new Set(selectedTracks || [])
    const candidates = (files || [])
      .filter((f) => f && wanted.has(f.track) && (f.startOffsetMs + f.durationMs) / 1000 > afterEndSec + EPSILON_SEC)
      .map((f) => Math.max(f.startOffsetMs / 1000, afterEndSec))
      .sort((a, b) => a - b)
    return candidates.length ? candidates[0] : null
  }

  return {
    planPlaybackStep,
    nextPlaybackSeconds,
  }
})
