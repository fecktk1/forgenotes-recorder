// The recorder window's size. Shared by the macOS and Windows apps: keep the two copies
// identical.
//
// The window opens at the size the person last left it and, the first time, at 860 x 680: the
// list of recordings beside the pane. Narrower than 620 the two take turns behind tabs, down to
// 380 wide. Sizes are the page's own area (useContentSize).
//
// The smallest height, 680, is where the record pane at the default width shows everything at
// once in its fullest state: the record controls, the muted sentence, what to do about call
// audio that macOS refuses (with Check again), and three lines of live captions with Latest
// (scripts/test-layout.cjs measures it, with room to spare for a wider system font).
// Narrower, what does not fit waits in the pane's scroll; nothing is ever drawn over anything
// else. A window left smaller by an earlier version is raised to it at launch.
'use strict'

const WINDOW_DEFAULT = { width: 860, height: 680 }
const WINDOW_MIN = { width: 380, height: 680 }
const WINDOW_MAX = 4000

// The size to open at, from what window-state.json held (or nothing): too small is raised to
// the minimum, unreadable or absurd is the default.
function openingSize(saved) {
  const width = Math.round(Number(saved && saved.width))
  const height = Math.round(Number(saved && saved.height))
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0 || width > WINDOW_MAX || height > WINDOW_MAX) return { ...WINDOW_DEFAULT }
  return { width: Math.max(WINDOW_MIN.width, width), height: Math.max(WINDOW_MIN.height, height) }
}

module.exports = { WINDOW_DEFAULT, WINDOW_MIN, openingSize }
