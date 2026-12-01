// The live captions panel and the controls around it, in the real window (main.js, preload.js,
// renderer/) and the floating bar (shell.js). Windows suite; it measures by element id, so it
// runs as it is on the macOS app too.
//
//   electron scripts/test-captions-layout.cjs
//
// A control that moves under the pointer when a line of text appears once stopped a recording
// by accident. While an Online call records, the captions panel is made to appear, say every
// state it has (loading, downloading, listening, a long run of text, paused, a failure,
// unavailable), and go, at the default size, where the list and the pane take turns, and at
// the smallest window, also with the microphone muted. It fails when:
//   - Stop, Pause, Mute or the clock moves or changes size by more than a pixel;
//   - anything reaches past the window's edge, or the page scrolls sideways;
//   - a label or button takes more than one line, or a badge appears;
//   - the recording needs scrolling at the default size.
// In the floating bar, the Captions button appearing, opening the captions under the bar, new
// text and the button going must not move Mute, Pause or Stop.
// It also prints (and does not judge: the shared styles own it) how much of the newest caption
// line and of the Latest button can be seen at each size, without scrolling the window.
// FORGENOTES_LAYOUT_SHOTS=<folder> keeps a picture of the panel full of text and failing.
// No model and no network: the panel is fed the events transcriber.js sends ('fn-live').
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { WINDOW_DEFAULT, WINDOW_MIN } = require('../window-size')
const DEFAULT_SIZE = [WINDOW_DEFAULT.width, WINDOW_DEFAULT.height]
const TURN_SIZE = [619, WINDOW_MIN.height] // just under the width where the list sits beside the pane
const MIN_SIZE = [WINDOW_MIN.width, WINDOW_MIN.height]
const SIZES = [DEFAULT_SIZE, TURN_SIZE, MIN_SIZE]
const SENTENCE = 'Thanks everyone for joining. The launch moves to Thursday the fourteenth, and Maria will send the revised budget of forty two thousand dollars by Friday. '
const LONG_FAILURE = "Couldn't load the caption model: no available backend found. ERR: [webgpu] Error: Failed to get GPU adapter. You may need to enable flag --enable-unsafe-webgpu"

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'forgenotes-captions-layout-test-'))
app.setPath('userData', userData)
fs.writeFileSync(path.join(userData, 'config.json'), JSON.stringify({ supabaseUrl: 'https://layout-test.invalid', supabaseAnonKey: 'sb_publishable_layout_test', forgenotesHost: 'https://layout-test.invalid' }))
fs.writeFileSync(path.join(userData, 'tray-notice-shown'), '1')
process.env.FORGENOTES_FAKE_MACOS_VERSION = process.env.FORGENOTES_FAKE_MACOS_VERSION || '15.5'
app.commandLine.appendSwitch('use-fake-device-for-media-stream')
app.commandLine.appendSwitch('use-fake-ui-for-media-stream')
app.commandLine.appendSwitch('mute-audio')
if (app.dock) app.dock.hide()
app.on('browser-window-created', (_event, window) => {
  window.hide()
  window.webContents.setBackgroundThrottling(false)
})

function finish(code) {
  clearTimeout(timeout)
  for (const window of BrowserWindow.getAllWindows()) window.destroy()
  app.exit(code)
}
const timeout = setTimeout(() => { console.error('Captions layout test timed out'); finish(1) }, 180000)
process.on('exit', () => {
  if (!path.basename(userData).startsWith('forgenotes-captions-layout-test-')) return
  try { fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* left for the system */ }
})

// The shortcuts belong to the ForgeNotes installed on this computer: this test takes none.
require('electron').globalShortcut.register = () => false
require('../main.js')

// Runs in the page. What is wrong with what is on screen now (the checks of test-layout.cjs
// that concern a recording).
function probe(noScroll) {
  const problems = []
  const root = document.documentElement
  const name = (el) => `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${typeof el.className === 'string' && el.className ? `.${el.className.trim().split(/\s+/).join('.')}` : ''} "${(el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 48)}"`
  const shown = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden'
  const lines = (el) => {
    const range = document.createRange()
    range.selectNodeContents(el)
    return new Set([...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top / 4))).size
  }
  if (root.scrollWidth > root.clientWidth) problems.push(`the page scrolls sideways by ${root.scrollWidth - root.clientWidth}px`)
  for (const el of document.body.querySelectorAll('*')) {
    if (el.closest('svg') || el.tagName === 'OPTION' || el.tagName === 'SCRIPT' || !shown(el)) continue
    const box = el.getBoundingClientRect()
    if (!box.width || (box.right <= root.clientWidth + 0.5 && box.left >= -0.5)) continue
    let cut = false
    for (let up = el.parentElement; up && up !== document.body; up = up.parentElement) {
      if (getComputedStyle(up).overflowX !== 'visible' && up.getBoundingClientRect().right <= root.clientWidth + 0.5) { cut = true; break }
    }
    if (!cut) problems.push(`reaches past the window: ${name(el)}`)
  }
  for (const el of document.querySelectorAll('.btn, .cap, .live-title, .live-state, #live-toggle, #live-latest, #pause-btn, #stop-btn, #foot-timer, #mute-btn, #now-title, #now-sub')) {
    if (!shown(el) || !el.textContent.trim()) continue
    if (lines(el) > 1) problems.push(`wraps onto ${lines(el)} lines: ${name(el)}`)
    const style = getComputedStyle(el)
    if (style.overflowX === 'visible' && el.scrollWidth > el.clientWidth + 1 && style.display !== 'inline') problems.push(`spills out of its box: ${name(el)}`)
  }
  const badges = document.querySelectorAll('.dot, .badge, .chip, .pill, .st')
  if (badges.length) problems.push(`${badges.length} status badge(s) on the page: ${name(badges[0])}`)
  const panel = document.getElementById('live-panel')
  if (shown(panel) && panel.getBoundingClientRect().height < 60) problems.push(`the captions panel is squeezed to ${Math.round(panel.getBoundingClientRect().height)}px`)
  if (noScroll) {
    const view = [...document.querySelectorAll('.view')].find(shown)
    if (view && view.scrollHeight > view.clientHeight) problems.push(`the ${view.id} needs ${view.scrollHeight - view.clientHeight}px of scrolling`)
  }
  return problems
}

app.whenReady().then(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  let main = null
  for (let i = 0; i < 200 && !main; i++) { main = BrowserWindow.getAllWindows()[0] || null; if (!main) await sleep(50) }
  assert.ok(main, 'the recorder window opened')
  if (main.webContents.isLoading()) await new Promise((resolve) => main.webContents.once('did-finish-load', resolve))
  const shell = global.__forgenotesShell
  const run = (window, code) => window.webContents.executeJavaScript(code, true)
  const js = (code) => run(main, code)
  async function until(what, check, ms = 15000) {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      try { if (await check()) return } catch { /* not yet */ }
      await sleep(100)
    }
    throw new Error(`timed out waiting for: ${what}`)
  }
  const step = (name) => console.log(`  ok  ${name}`)
  const live = (detail) => js(`window.dispatchEvent(new CustomEvent('fn-live', { detail: ${JSON.stringify(detail)} })); true`)
  const rects = (window, ids) => run(window, `(() => { const out = {}; for (const id of ${JSON.stringify(ids)}) { const el = document.getElementById(id); const b = el.getBoundingClientRect(); out[id] = el.getClientRects().length ? [b.left, b.top, b.width, b.height].map((n) => Math.round(n)) : null } return out })()`)

  // Captions off in storage, so the real engine never starts: the panel is fed below.
  await js(`localStorage.setItem('fn_live_captions', 'off'); localStorage.setItem('fn_announce_recording', 'false'); localStorage.setItem('forgenotes_capture_profile', 'remote_dual_track'); true`)
  main.webContents.reload()
  await new Promise((resolve) => main.webContents.once('did-finish-load', resolve))
  await until('the sign-in view', () => js(`!document.getElementById('login-view').classList.contains('hidden')`))
  await js(`document.getElementById('local-record-btn').click(); true`)
  await until('the device check', () => js(`document.getElementById('pf-mic') && !/Checking/.test(document.getElementById('pf-mic').textContent)`))
  await js(`document.getElementById('mode-online').click(); true`)
  await until('the call device check', () => js(`!/Checking/.test(document.getElementById('preflight-results').textContent)`))
  await js(`document.getElementById('title').value = 'Captions layout test, a meeting title long enough to be cut'; document.getElementById('start-btn').click(); true`)
  await until('recording', () => js(`Boolean(rec && rec.mic) && document.body.classList.contains('is-recording')`))
  assert.equal(await js(`document.getElementById('live-panel').classList.contains('hidden')`), true, 'no panel while captions are off')

  // Everything the panel says, in order; each is measured.
  const states = [
    ['appears, loading', { type: 'state', state: 'loading' }],
    ['downloading', { type: 'progress', file: 'onnx/decoder_model_merged.onnx', progress: 47 }],
    ['listening', { type: 'state', state: 'listening' }],
    ['first words', { type: 'text', text: SENTENCE.trim() }],
    ['a long run of text', { type: 'text', text: SENTENCE.repeat(40) }],
    ['paused', { type: 'state', state: 'paused' }],
    ['listening again', { type: 'state', state: 'listening' }],
    ['a long failure', { type: 'state', state: 'failed', message: LONG_FAILURE }],
    ['unavailable', { type: 'state', state: 'unsupported' }],
    ['goes', { type: 'state', state: 'idle' }],
  ]
  const CONTROLS = ['stop-btn', 'pause-btn', 'mute-btn', 'foot-timer']
  const failures = []
  let measured = 0
  for (const muted of [false, true]) {
    if (muted) {
      await js(`document.getElementById('mute-btn').click(); true`)
      await until('muted', () => js(`rec.mute.muted() && !document.getElementById('mute-state').classList.contains('hidden')`))
    }
    for (const [width, height] of SIZES) {
      main.setContentSize(width, height)
      await until(`the page to be ${width} wide`, () => js(`window.innerWidth === ${width} && window.innerHeight === ${height}`))
      await sleep(150)
      const before = await rects(main, CONTROLS)
      for (const id of ['stop-btn', 'pause-btn', 'mute-btn']) assert.ok(before[id], `#${id} is on screen at ${width}x${height}`)
      for (const [what, detail] of states) {
        await live(detail)
        await sleep(120)
        const where = `${muted ? 'muted, ' : ''}${what} at ${width}x${height}`
        const after = await rects(main, CONTROLS)
        for (const id of CONTROLS) {
          const moved = JSON.stringify(before[id]) !== JSON.stringify(after[id]) && (!before[id] || !after[id] || after[id].some((n, k) => Math.abs(n - before[id][k]) > 1))
          if (moved) failures.push(`${where}: #${id} moved from [${before[id]}] to [${after[id]}]`)
        }
        const shownPanel = await js(`!document.getElementById('live-panel').classList.contains('hidden')`)
        if (shownPanel !== (what !== 'goes')) failures.push(`${where}: the panel is ${shownPanel ? 'shown' : 'hidden'}`)
        for (const problem of await js(`(${probe.toString()})(${width === DEFAULT_SIZE[0]})`)) failures.push(`${where}: ${problem}`)
        measured += 1
        if (process.env.FORGENOTES_LAYOUT_SHOTS && (what === 'a long run of text' || what === 'a long failure')) { fs.mkdirSync(process.env.FORGENOTES_LAYOUT_SHOTS, { recursive: true }); fs.writeFileSync(path.join(process.env.FORGENOTES_LAYOUT_SHOTS, `${muted ? 'muted-' : ''}${what.replace(/ /g, '-')}-${width}x${height}.png`), (await main.webContents.capturePage()).toPNG()) }
      }
      console.log(`  ${failures.length ? '..' : 'ok'}  ${muted ? 'muted, ' : ''}every captions state at ${width}x${height}`)
    }
  }
  // How much of the newest line, and of Latest, is in sight (the view scrolled to its top, as
  // the page leaves it).
  for (const [width, height] of SIZES) {
    main.setContentSize(width, height)
    await until(`the page to be ${width} wide`, () => js(`window.innerWidth === ${width} && window.innerHeight === ${height}`))
    await live({ type: 'state', state: 'listening' })
    await live({ type: 'text', text: SENTENCE.repeat(40) })
    await sleep(300)
    const seen = await js(`(() => {
      const view = [...document.querySelectorAll('.view')].find((v) => v.getClientRects().length)
      view.scrollTop = 0
      const sc = document.getElementById('live-scroll')
      const range = document.createRange(); range.selectNodeContents(document.getElementById('live-text'))
      const lines = [...range.getClientRects()].filter((r) => r.width > 0)
      const last = lines[lines.length - 1]
      const vb = view.getBoundingClientRect(); const sb = sc.getBoundingClientRect()
      const bottom = Math.min(vb.bottom, sb.bottom, innerHeight)
      const r = (n) => Math.round(n)
      const line = { top: r(last.top), bottom: r(last.bottom), visibleTo: r(bottom), shown: r(Math.max(0, Math.min(last.bottom, bottom) - Math.max(last.top, vb.top, sb.top))), height: r(last.height) }
      sc.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true })); sc.scrollTop = 0
      return { line, viewScrolls: view.scrollHeight - view.clientHeight }
    })()`)
    await sleep(300)
    const latest = await js(`(() => {
      const view = [...document.querySelectorAll('.view')].find((v) => v.getClientRects().length)
      const b = document.getElementById('live-latest'); const lb = b.getBoundingClientRect(); const vb = view.getBoundingClientRect()
      const r = (n) => Math.round(n)
      const shown = b.getClientRects().length ? r(Math.max(0, Math.min(lb.bottom, vb.bottom, innerHeight) - Math.max(lb.top, vb.top))) : 0
      return { top: r(lb.top), bottom: r(lb.bottom), height: r(lb.height), shown, viewBottom: r(vb.bottom) }
    })()`)
    await js(`document.getElementById('live-latest').click(); true`)
    console.log(`  ..  at ${width}x${height}: newest line ${seen.line.top}-${seen.line.bottom}px, ${seen.line.shown} of ${seen.line.height}px in sight (sight ends at ${seen.line.visibleTo}px); Latest ${latest.top}-${latest.bottom}px, ${latest.shown} of ${latest.height}px in sight (view ends at ${latest.viewBottom}px); the recording view ${seen.viewScrolls > 0 ? `needs ${seen.viewScrolls}px of scrolling` : 'fits'}`)
  }
  main.setContentSize(...DEFAULT_SIZE)
  assert.deepEqual(failures, [], `captions layout problems:\n  ${failures.join('\n  ')}`)
  step(`the panel appears, says each of its states and goes without moving Stop, Pause, Mute or the clock (${measured} measurements)`)

  // ---- the floating bar: the Captions button and the captions under the bar
  await js(`document.getElementById('mute-btn').click(); true`) // unmuted: the bar shows its title, not "Microphone muted"
  await until('unmuted', () => js('!rec.mute.muted()'))
  main.hide()
  await until('the bar', () => shell.windows().bar && shell.windows().bar.isVisible())
  const bar = shell.windows().bar
  if (bar.webContents.isLoading()) await new Promise((resolve) => bar.webContents.once('did-finish-load', resolve))
  await until('the bar to draw', async () => /^\d\d:\d\d$/.test(await run(bar, `document.getElementById('timer').textContent`)) && !(await run(bar, `document.getElementById('mute').classList.contains('hidden')`)))
  await sleep(400)
  const screenRects = async () => {
    const r = await rects(bar, ['mute', 'pause', 'stop'])
    const at = bar.getContentBounds()
    for (const id of Object.keys(r)) if (r[id]) r[id] = [at.x + r[id][0], at.y + r[id][1], r[id][2], r[id][3]]
    return r
  }
  const barBefore = await screenRects()
  const barSteps = [
    ['the Captions button appears', () => live({ type: 'state', state: 'listening' }), () => run(bar, `!document.getElementById('captions').classList.contains('hidden')`)],
    ['the captions open under the bar', () => run(bar, `document.getElementById('captions').click(); true`), () => run(bar, `!document.getElementById('drawer').classList.contains('hidden')`)],
    ['new text', () => live({ type: 'text', text: SENTENCE.repeat(6) }), () => run(bar, `/Maria/.test(document.getElementById('drawer').textContent)`)],
    ['the Captions button goes', () => live({ type: 'state', state: 'idle' }), () => run(bar, `document.getElementById('captions').classList.contains('hidden')`)],
  ]
  for (const [what, act, settled] of barSteps) {
    await act()
    await until(`the bar: ${what}`, settled)
    await sleep(500) // the bar's own resize has happened by now
    const after = await screenRects()
    for (const id of Object.keys(barBefore)) {
      const moved = after[id].some((n, k) => Math.abs(n - barBefore[id][k]) > 1)
      assert.equal(moved, false, `the bar, ${what}: #${id} moved from [${barBefore[id]}] to [${after[id]}]`)
    }
  }
  step('in the floating bar, the Captions button and the captions under it never move Mute, Pause or Stop')

  main.show()
  await js(`document.getElementById('stop-btn').click(); true`)
  await until('the recording to be saved', () => js(`!rec && !document.body.classList.contains('is-recording')`), 30000)
  console.log(`Captions layout test passed: ${measured} measurements in the window, ${barSteps.length} in the bar.`)
  finish(0)
}).catch((error) => {
  console.error(error && error.message ? error.message : error)
  finish(1)
})
