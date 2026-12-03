// node --test scripts/test-stop-button.cjs
// The Stop button must work on every recording. The upload that follows a recording was once
// handed the Stop button and left it disabled, so on the next recording Stop (and the tray's
// Stop and Save, the floating bar's Stop and Stop and Quit, which all press it) did nothing.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const app = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8')

function body(name) {
  const start = app.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `${name} not found`)
  const open = app.indexOf('{', start)
  let depth = 0
  for (let i = open; i < app.length; i++) {
    if (app[i] === '{') depth++
    else if (app[i] === '}' && --depth === 0) return app.slice(open, i + 1)
  }
  throw new Error(`${name} has no end`)
}

test('the upload after Stop is not given the Stop button', () => {
  const stop = body('stopRecording')
  assert.doesNotMatch(stop, /retryPending\([^)]*stop-btn/)
  assert.match(stop, /retryPending\(localId, null\)/)
})

test('an upload without a button of its own touches no button', () => {
  const retry = body('retryPending')
  assert.match(retry, /if \(btn\) \{\s*btn\.disabled = true/)
  assert.match(retry, /if \(btn\) \{\s*btn\.disabled = false/)
})

test('Start brings the Stop button back enabled, whatever happened before', () => {
  const start = body('startRecording')
  assert.match(start, /\$\('stop-btn'\)\.disabled = false/)
  assert.match(start, /\$\('stop-btn'\)\.textContent = 'Stop and save'/)
})
