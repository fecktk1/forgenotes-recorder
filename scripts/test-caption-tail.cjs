// The end of the live captions for the floating bar (renderer/caption-tail.js). Shared by the
// macOS and Windows apps: keep the two copies identical.
//
//   node --test scripts/test-caption-tail.cjs
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { captionTail, TAIL_CHARS } = require('../renderer/caption-tail.js')

const WORDS = 'beta launch planning review with design and support teams about onboarding pricing and the release notes for customers'.split(' ')
function speech(length, { sentences }) {
  let out = ''
  for (let i = 0; out.length < length; i++) {
    const word = WORDS[i % WORDS.length]
    out += (out ? ' ' : '') + (sentences && i % 9 === 0 ? word[0].toUpperCase() + word.slice(1) : word)
    if (sentences && i % 9 === 8) out += '.'
  }
  return out.slice(0, length)
}

// The tail without its ellipsis, and where it starts in the original.
function placed(original, tail) {
  const body = tail.replace(/^… /, '')
  const at = original.lastIndexOf(body)
  assert.ok(at >= 0, 'the tail is the end of the captions')
  assert.equal(at + body.length, original.length, 'it ends where the captions end')
  return { body, at }
}

for (const length of [200, 281, 400, 2000]) {
  for (const sentences of [true, false]) {
    test(`${length} characters, ${sentences ? 'with' : 'without'} sentences: never starts mid-word`, () => {
      const text = speech(length, { sentences })
      const tail = captionTail(text)
      if (text.length <= TAIL_CHARS) { assert.equal(tail, text); return }
      const { body, at } = placed(text, tail)
      assert.ok(at > 0 && text[at - 1] === ' ', `starts at a word: "${body.slice(0, 20)}"`)
      assert.ok(body.length <= TAIL_CHARS, 'no longer than the drawer allows')
      assert.ok(body.length >= TAIL_CHARS * 0.5, 'not much shorter either')
      if (sentences) {
        // A sentence begins inside the window: the tail starts at the first such sentence.
        assert.match(body, /^[A-Z]/, `starts at a sentence: "${body.slice(0, 20)}"`)
        assert.ok(/[.!?] $/.test(text.slice(at - 2, at)), 'right after the end of the sentence before it')
        assert.equal(tail, body, 'no ellipsis before a whole sentence')
        assert.ok(!/[.!?] [A-Z]/.test(text.slice(text.length - TAIL_CHARS, at - 1)), 'the first sentence in the window, not a later one')
      } else {
        assert.ok(tail.startsWith('… '), 'a cut sentence is marked')
      }
    })
  }
}

test('the cut itself lands mid-word: the tail starts at the next word', () => {
  const text = 'x'.repeat(100) + ' ' + 'abcdefghij '.repeat(30)
  const tail = captionTail(text, 280)
  assert.match(tail, /^… abcdefghij /)
})

test('short captions, spaces and nothing are left as they are', () => {
  assert.equal(captionTail('Hello there.'), 'Hello there.')
  assert.equal(captionTail('  many   spaces  '), 'many spaces')
  assert.equal(captionTail(''), '')
  assert.equal(captionTail(null), '')
})

test('one word longer than the window is the only thing ever shown cut, behind the ellipsis', () => {
  const tail = captionTail('y'.repeat(400), 280)
  assert.equal(tail, '… ' + 'y'.repeat(280))
})
