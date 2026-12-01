// The end of the live captions, short enough for the floating bar's drawer. Shared by the macOS
// and Windows apps: keep the two copies identical.
//
// The drawer shows about the last 280 characters. A cut there would start in the middle of a
// word ("nd the beta to..."), so the tail starts at a word: at the first sentence that begins
// inside the window when there is one, else at the first whole word, marked with an ellipsis.
// Only a single word longer than the whole window is shown cut, behind the ellipsis.
//
// Pure: no DOM. A plain script: index.html loads it before layout.js (window.FnCaptionTail)
// and the node tests require it.
'use strict'
;(function (root, factory) {
  const api = factory()
  if (typeof module === 'object' && module.exports) module.exports = api
  else root.FnCaptionTail = api
})(typeof window !== 'undefined' ? window : globalThis, function () {
  const TAIL_CHARS = 280
  const MORE = '… '

  function captionTail(text, max = TAIL_CHARS) {
    const all = String(text || '').replace(/\s+/g, ' ').trim()
    if (all.length <= max) return all
    const from = all.length - max
    // A sentence that starts inside the window: after . ! or ? and a space, at a letter or digit.
    const sentence = /[.!?]["'”’)]* (?=[\p{L}\p{N}])/gu
    sentence.lastIndex = Math.max(0, from - 4)
    for (let match = sentence.exec(all); match; match = sentence.exec(all)) {
      const start = match.index + match[0].length
      if (start >= from) return all.slice(start)
    }
    // Else the first whole word inside the window.
    if (all[from - 1] === ' ') return MORE + all.slice(from)
    const space = all.indexOf(' ', from)
    if (space >= 0 && space < all.length - 1) return MORE + all.slice(space + 1)
    return MORE + all.slice(from)
  }

  return { TAIL_CHARS, captionTail }
})
