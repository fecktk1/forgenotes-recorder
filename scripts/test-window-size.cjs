// The recorder window's size (window-size.js). Shared by the macOS and Windows apps: keep the
// two copies identical.
//
//   node --test scripts/test-window-size.cjs
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { WINDOW_DEFAULT, WINDOW_MIN, openingSize } = require('../window-size')

test('the default is never smaller than the minimum', () => {
  assert.ok(WINDOW_DEFAULT.width >= WINDOW_MIN.width && WINDOW_DEFAULT.height >= WINDOW_MIN.height)
  assert.deepEqual(WINDOW_MIN, { width: 380, height: 680 })
})

test('a saved size below the minimum is raised to it, not thrown away', () => {
  // The Mac tester's window, left at 860 x 520 by an earlier version.
  assert.deepEqual(openingSize({ width: 860, height: 520 }), { width: 860, height: WINDOW_MIN.height })
  assert.deepEqual(openingSize({ width: 300, height: 900 }), { width: WINDOW_MIN.width, height: 900 })
  assert.deepEqual(openingSize({ width: 1200, height: 800 }), { width: 1200, height: 800 })
})

test('nothing saved, or nonsense, opens at the default', () => {
  for (const saved of [null, undefined, {}, { width: 'wide' }, { width: 860, height: -1 }, { width: 9000, height: 600 }, 'x']) {
    assert.deepEqual(openingSize(saved), WINDOW_DEFAULT, JSON.stringify(saved))
  }
})
