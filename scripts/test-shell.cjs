// The app around the recorder window (shell.js), driven through the real main.js. Shared by
// the macOS and Windows apps: keep the two copies identical.
//
//   electron scripts/test-shell.cjs
//
// Checks that:
//   - the recorder page's state reaches the shell, and the popover and the floating bar
//     draw it (ready, recording, paused) and are sized to what they show;
//   - a surface can start, pause and stop a recording, and nothing else: an unknown
//     command is dropped and a surface has no way to the recordings or the sign-in token;
//   - the bar is there only while a recording runs and the main window is not in front;
//   - closing the main window hides it and the recording carries on;
//   - the application and tray menus offer Check for Updates, and a check answers in words;
//   - a quick note is kept on this computer the moment Enter is pressed, stays there while
//     it cannot be uploaded, and leaves only when the recorder page says the server has it;
//   - a menu described by the page is drawn by the system and its answer returned.
// The microphone is Chromium's fake device and audio is muted. Tray clicks, the system's
// glass and a real update feed are hardware and release checks.
const { app, BrowserWindow, Menu } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'forgenotes-shell-ui-test-'))
app.setPath('userData', userData)
fs.writeFileSync(path.join(userData, 'config.json'), JSON.stringify({ supabaseUrl: 'https://shell-test.invalid', supabaseAnonKey: 'sb_publishable_shell_test', forgenotesHost: '' }))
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
const timeout = setTimeout(() => { console.error('Shell test timed out'); finish(1) }, 120000)
process.on('exit', () => {
  if (!path.basename(userData).startsWith('forgenotes-shell-ui-test-')) return
  try {
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch {
    // left for the system's temporary-file cleanup
  }
})

require('../main.js')

app.whenReady().then(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  let main = null
  for (let i = 0; i < 200 && !main; i++) { main = BrowserWindow.getAllWindows()[0] || null; if (!main) await sleep(50) }
  assert.ok(main, 'the recorder window opened')
  if (main.webContents.isLoading()) await new Promise((resolve) => main.webContents.once('did-finish-load', resolve))
  const shell = global.__forgenotesShell
  assert.ok(shell, 'the shell is reachable in an unpackaged run')

  const run = (window, code) => window.webContents.executeJavaScript(code, true)
  async function until(what, check, ms = 15000) {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      try { if (await check()) return } catch { /* not yet */ }
      await sleep(100)
    }
    throw new Error(`timed out waiting for: ${what}`)
  }
  const step = (name) => console.log(`  ok  ${name}`)
  const text = (window, id) => run(window, `document.getElementById(${JSON.stringify(id)}).textContent`)
  const shown = (window, id) => run(window, `!document.getElementById(${JSON.stringify(id)}).classList.contains('hidden')`)
  // The window is as tall as its page, within a pixel or two of rounding.
  const fitted = async (window) => Math.abs(window.getContentSize()[1] - (await run(window, 'Math.ceil(document.body.getBoundingClientRect().height)'))) <= 2

  await run(main, `localStorage.setItem('fn_live_captions', 'off'); localStorage.setItem('fn_announce_recording', 'false'); localStorage.setItem('fn_seen_intro', '1'); true`)
  await until('the sign-in view', () => shown(main, 'login-view'))
  assert.equal(BrowserWindow.getAllWindows().length, 1, 'no surface window exists until it is asked for')

  // ---- signed out: the popover says how to begin
  shell.togglePopover()
  await until('the popover', () => shell.windows().popover)
  const popover = shell.windows().popover
  if (popover.webContents.isLoading()) await new Promise((resolve) => popover.webContents.once('did-finish-load', resolve))
  await until('the popover to draw', async () => (await text(popover, 'go-label')) === 'Open ForgeNotes to begin')
  assert.equal(await run(popover, 'typeof window.desktop'), 'undefined', 'a surface has no bridge to recordings or the token')
  assert.deepEqual((await run(popover, 'Object.keys(window.surface).sort()')), ['command', 'onNote', 'onState', 'platform', 'ready', 'size'])
  step('signed out: the popover points at the app, and has only its own small bridge')

  // ---- ready
  await run(main, `document.getElementById('local-record-btn').click()`)
  await until('the device check', () => run(main, `document.getElementById('pf-mic') && !/Checking/.test(document.getElementById('pf-mic').textContent)`))
  await until('the shell to hear it', () => shell.state().signedIn === true)
  await until('the popover to say Record', async () => (await text(popover, 'go-label')) === 'Record')
  await until('the popover to fit its page', () => fitted(popover))
  assert.equal(shell.windows().bar, null, 'no bar while nothing is recording')
  step('ready: the recorder reports its state and the popover offers Record')

  // ---- the next meetings in the popover: each title has the row, Record is a button of its own
  const calendar = global.__forgenotesCalendar
  if (calendar) {
    const upcomingWas = calendar.upcoming
    const soon = (minutes) => new Date(Date.now() + minutes * 60000).toISOString()
    calendar.upcoming = () => [
      { key: 'm1', title: 'Standup', at: soon(5), now: false },
      { key: 'm2', title: 'Customer onboarding call', at: soon(65), now: false },
      { key: 'm3', title: 'Quarterly partnership planning sync with the resort operations and regional marketing teams', at: soon(125), now: false },
    ]
    shell.refresh()
    await until('the meetings in the popover', async () => (await run(popover, `document.querySelectorAll('#meetings .meeting').length`)) === 3)
    const rows = await run(popover, `[...document.querySelectorAll('#meetings .meeting')].map((row) => {
      const n = row.querySelector('.n'); const go = row.querySelector('button')
      const style = getComputedStyle(go)
      return { title: n.textContent, width: n.clientWidth, whole: n.scrollWidth <= n.clientWidth + 1, row: row.clientWidth,
        go: { width: go.getBoundingClientRect().width, border: style.borderTopWidth, radius: style.borderTopLeftRadius, background: style.backgroundColor, text: go.textContent } }
    })`)
    const other = await run(popover, `(() => { const b = document.createElement('button'); b.className = 'b small'; b.textContent = 'Record'; document.body.append(b); const s = getComputedStyle(b); const out = { width: b.getBoundingClientRect().width, border: s.borderTopWidth, radius: s.borderTopLeftRadius, background: s.backgroundColor }; b.remove(); return out })()`)
    for (const row of rows) {
      assert.ok(row.width >= row.row * 0.4, `"${row.title}" has the row's width (${row.width} of ${row.row} px)`)
      assert.deepEqual({ width: Math.round(row.go.width), border: row.go.border, radius: row.go.radius, background: row.go.background }, { width: Math.round(other.width), border: other.border, radius: other.radius, background: other.background }, 'Record looks like any other small Record button')
      assert.equal(row.go.text, 'Record')
    }
    assert.equal(rows[0].whole && rows[1].whole, true, 'ordinary titles are shown whole')
    assert.equal(rows[2].whole, false, 'only a title too long for the row is cut')
    calendar.upcoming = upcomingWas
    shell.refresh()
    await until('the meetings to go', async () => (await run(popover, `document.querySelectorAll('#meetings .meeting').length`)) === 0)
    step('the popover lists meetings with their titles at the row\'s width and Record as a button')
  }

  // ---- a surface sets the mode and the title, and starts
  await run(popover, `window.surface.command({ type: 'mode', mode: 'room' }); window.surface.command({ type: 'title', title: 'Shell test meeting' }); true`)
  await until('the mode to change', () => shell.state().mode === 'room')
  assert.equal(await run(main, `document.getElementById('title').value`), 'Shell test meeting')
  await run(popover, `window.surface.command({ type: 'delete-everything' }); window.surface.command({ type: 'start' }); true`)
  await until('recording to start', () => shell.state().recording === true)
  assert.equal(await run(main, 'Boolean(rec && rec.mic)'), true)
  await until('the popover to show the recording', async () => (await shown(popover, 'live')) && !(await shown(popover, 'ready')))
  assert.equal(await text(popover, 'title'), 'Shell test meeting')
  await until('the popover clock to run', async () => /^\d\d:\d\d$/.test(await text(popover, 'timer')) && (await text(popover, 'timer')) !== '00:00')
  await until('the popover to fit its shorter page', () => fitted(popover))
  // In person: one microphone and nothing else, so there is nothing to mute.
  assert.equal(shell.state().mute.available, false)
  assert.equal(await shown(popover, 'mute'), false, 'no Mute in the popover for an In person recording')
  assert.equal(shell.muteKey(), null, 'no mute shortcut is held for an In person recording')
  await run(popover, `window.surface.command({ type: 'mute' }); true`)
  await sleep(300)
  assert.equal(await run(main, 'rec.mute.muted()'), false, 'asking to mute an In person recording does nothing')
  step('a surface starts a recording; an unknown command is ignored; the popover follows; In person has no mute')

  // ---- the bar: only while recording, and only when the main window is not in front
  // In front, the recorder window shows everything itself: no bar. Out of sight, the bar.
  main.show()
  main.focus()
  await sleep(300)
  if (main.isFocused()) assert.ok(!shell.windows().bar || !shell.windows().bar.isVisible(), 'no bar while the recorder window is in front')
  main.hide()
  await until('the bar', () => shell.windows().bar)
  const bar = shell.windows().bar
  if (bar.webContents.isLoading()) await new Promise((resolve) => bar.webContents.once('did-finish-load', resolve))
  await until('the bar clock', async () => /^\d\d:\d\d$/.test(await text(bar, 'timer')) && (await text(bar, 'timer')) !== '00:00')
  assert.equal(await text(bar, 'name'), 'Shell test meeting')
  await until('the bar to fit its page', () => fitted(bar))
  step('the floating bar appears with the recording and shows its clock')

  await run(bar, `window.surface.command({ type: 'pause' }); true`)
  await until('pause', () => shell.state().paused === true)
  await until('the bar to say Resume', async () => (await text(bar, 'pause')) === 'Resume')
  assert.equal(await text(popover, 'pause'), 'Resume')
  await run(bar, `window.surface.command({ type: 'pause' }); true`)
  await until('resume', () => shell.state().paused === false)
  step('pause and resume from the bar reach the recorder and every surface')

  // ---- closing the main window hides it; the recording carries on
  main.close()
  await sleep(400)
  assert.equal(main.isDestroyed(), false, 'closing hides the window')
  assert.equal(shell.state().recording, true, 'the recording carries on')
  const before = await run(main, `document.getElementById('rec-timer').textContent`)
  await sleep(1600)
  assert.notEqual(await run(main, `document.getElementById('rec-timer').textContent`), before, 'the hidden recorder keeps time')
  step('closing the window hides it and the recording carries on')

  // ---- stop from the popover
  await run(popover, `window.surface.command({ type: 'stop' }); true`)
  await until('the recording to stop', () => shell.state().recording === false)
  await until('the bar to go', () => !shell.windows().bar || !shell.windows().bar.isVisible())
  await until('the popover to return to ready', () => shown(popover, 'ready'))
  await until('the saved recording in the popover', async () => /Shell test meeting/.test(await text(popover, 'recent')))
  const saved = fs.readdirSync(path.join(userData, 'recordings', 'local'))
  assert.equal(saved.length, 1)
  assert.equal(JSON.parse(fs.readFileSync(path.join(userData, 'recordings', 'local', saved[0], 'meta.json'), 'utf8')).state, 'saved')
  step('stop from the popover saves the recording; the bar goes and the popover lists it')

  // ---- an Online call: mute from the popover, the bar, the menus and the shortcut
  // Where each control is on the screen: the window's place plus the control's place in it.
  const screenRect = async (window, id) => {
    const box = await run(window, `(() => { const b = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect(); return [b.left, b.top, b.width, b.height] })()`)
    const at = window.getContentBounds()
    return [at.x + box[0], at.y + box[1], box[2], box[3]].map((n) => Math.round(n))
  }
  // Muting or unmuting must never move a control from under the pointer: the controls are
  // measured before and after, on every surface named, and must not have moved or resized.
  async function nothingMoves(what, controls, toggle, settled) {
    const before = []
    for (const [window, id] of controls) before.push(await screenRect(window, id))
    await toggle()
    await until(`${what} to take effect`, settled)
    await sleep(500) // a resize, and the popover's placement under the icon, have happened by now
    for (let i = 0; i < controls.length; i++) {
      const after = await screenRect(...controls[i])
      const moved = after.some((n, k) => Math.abs(n - before[i][k]) > 1)
      assert.equal(moved, false, `${what}: #${controls[i][1]} moved from [${before[i]}] to [${after}]`)
    }
  }
  await run(popover, `window.surface.command({ type: 'mode', mode: 'online' }); true`)
  await until('the Online call setup', () => shell.state().mode === 'online' && shell.state().mute.available === true)
  await until('the popover to offer Mute before Start', () => shown(popover, 'mute-ready-block'))
  await until('the popover to fit its page', () => fitted(popover))
  const readyControls = [[popover, 'go'], [popover, 'mute-ready'], [popover, 'settings'], [main, 'start-btn'], [main, 'mute-btn']]
  await nothingMoves('muting before Start', readyControls, () => run(popover, `document.getElementById('mute-ready').click(); true`), () => shell.state().mute.muted === true)
  await until('the popover to say so', async () => (await text(popover, 'mute-ready')) === 'Unmute my microphone' && /^Starts muted./.test(await text(popover, 'mute-ready-note')))
  await nothingMoves('unmuting before Start', readyControls, () => run(popover, `document.getElementById('mute-ready').click(); true`), () => shell.state().mute.muted === false)
  // The room kept for the line before Start is one line, and the line fits in it whole.
  const readyNote = () => run(popover, `(() => { const n = document.getElementById('mute-ready-note'); const line = parseFloat(getComputedStyle(n).lineHeight); return { height: n.getBoundingClientRect().height, line, text: n.textContent, whole: n.scrollWidth <= n.clientWidth + 1 } })()`)
  const unmutedNote = await readyNote()
  assert.ok(unmutedNote.height < unmutedNote.line * 1.6, `one line of room before Start, not two (${unmutedNote.height} px)`)
  // Not an empty band: unmuted, the line says how to mute during the call, and it fits.
  assert.match(unmutedNote.text, /^(.+ mutes during the call\.|You can also mute during the call\.)$/)
  assert.equal(unmutedNote.whole, true, `"${unmutedNote.text}" fits its one line`)
  await run(popover, `document.getElementById('mute-ready').click(); true`)
  await until('muted before Start', () => shell.state().mute.muted === true)
  await until('the short line', async () => /^Starts muted\./.test((await readyNote()).text))
  const mutedNote = await readyNote()
  assert.equal(mutedNote.whole, true, `"${mutedNote.text}" fits its one line`)
  assert.equal(Math.round(mutedNote.height), Math.round(unmutedNote.height), 'the same room said or not')
  await run(popover, `document.getElementById('mute-ready').click(); true`)
  await until('unmuted before Start', () => shell.state().mute.muted === false)
  // The mute shortcut is chosen in Settings: the usual keys, the other keys, or Off. Nothing
  // switches by itself: with the usual keys held elsewhere, the app does not take the others.
  const { globalShortcut } = require('electron')
  const [usualKey, otherKey] = shell.MUTE_KEYS
  const choose = async (value) => {
    await run(main, `(() => { const s = document.getElementById('mute-key-choice'); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change')); return true })()`)
    await until(`the shortcut "${value}" to be chosen`, () => shell.muteKeyStatus().choice === value)
  }
  assert.equal(shell.muteKeyStatus().choice, 'usual', 'the usual keys by default')
  assert.deepEqual(await run(main, `[...document.getElementById('mute-key-choice').options].map((o) => o.value)`), ['usual', 'other', 'off'])
  assert.equal(await run(main, `document.getElementById('mute-key-choice').options[0].textContent`), require('../shell.js').keyLabel(usualKey))
  assert.equal(await run(main, `!document.getElementById('mute-key-note').classList.contains('hidden')`), process.platform === 'darwin', 'the sentence about other apps taking the keys is shown on macOS')
  const heldByOther = globalShortcut.register(usualKey, () => {})
  await run(popover, `window.surface.command({ type: 'title', title: 'Shell mute meeting' }); window.surface.command({ type: 'start' }); true`)
  await until('the call recording to start', () => shell.state().recording === true && shell.state().mute.available === true)
  await until('the shortcut to be asked for', () => shell.muteKeyStatus().held || shell.muteKeyStatus().refused)
  assert.notEqual(shell.muteKey(), otherKey, 'never the other keys unless they are chosen')
  if (!shell.muteKeyStatus().held) {
    // Windows says when the chosen keys are refused, in words.
    assert.equal(shell.muteKeyStatus().refused, true)
    await until('Settings to say the keys are taken', async () => /is in use by another app\. Choose the other shortcut\./.test(await text(main, 'mute-key-status')))
  }
  if (heldByOther) globalShortcut.unregister(usualKey)
  await choose('other')
  await until('the other keys, at once, during the call', () => shell.muteKey() === otherKey || shell.muteKeyStatus().refused)
  assert.equal(JSON.parse(fs.readFileSync(path.join(userData, 'mute-shortcut.json'), 'utf8')).shortcut, 'other', 'the choice is kept')
  await choose('off')
  assert.equal(shell.muteKey(), null, 'Off holds no keys')
  await until('Settings to say Off', async () => /^Off\./.test(await text(main, 'mute-key-status')))
  await choose('usual')
  await until('the usual keys again', () => shell.muteKey() === usualKey || shell.muteKeyStatus().refused)
  main.hide()
  await until('the bar for the call', () => shell.windows().bar && shell.windows().bar.isVisible())
  const callBar = shell.windows().bar
  await until('the bar to offer Mute', async () => (await shown(callBar, 'mute')) && (await text(callBar, 'mute')) === 'Mute')
  await until('the bar to fit its page', () => fitted(callBar))
  await until('the popover to fit its page', () => fitted(popover))
  const callControls = [[callBar, 'stop'], [callBar, 'mute'], [callBar, 'pause'], [popover, 'stop'], [popover, 'mute'], [popover, 'pause'], [main, 'stop-btn'], [main, 'mute-btn']]
  await nothingMoves('muting from the bar', callControls, () => run(callBar, `document.getElementById('mute').click(); true`), () => shell.state().mute.muted === true)
  const said = shell.state().mute.text
  assert.match(said, /^Microphone muted\. (Call audio is still recording|Nothing is being recorded)\.$/)
  await until('the bar to say so', async () => (await text(callBar, 'mute')) === 'Unmute' && (await text(callBar, 'name')) === 'Microphone muted' && (await text(callBar, 'drawer')) === said)
  // However narrow the bar, the label beside the clock is whole words or nothing: never "M".
  const [barWidth, barHeight] = callBar.getSize()
  for (const width of [300, 250, 200, barWidth]) {
    callBar.setResizable(true)
    callBar.setSize(width, barHeight)
    callBar.setResizable(false)
    await sleep(1300) // the next second's state redraws the bar
    const name = await run(callBar, `(() => { const n = document.getElementById('name'); return { text: n.textContent, whole: n.scrollWidth <= n.clientWidth + 1 } })()`)
    assert.ok(['Microphone muted', 'Muted', ''].includes(name.text), `the bar's label at ${width}px is "${name.text}"`)
    if (name.text) assert.equal(name.whole, true, `"${name.text}" is shown whole at ${width}px`)
  }
  await until('the bar to say Microphone muted again at its own width', async () => (await text(callBar, 'name')) === 'Microphone muted')
  await until('the popover to say so', async () => (await text(popover, 'mute')) === 'Unmute microphone' && (await text(popover, 'mute-note')) === said && (await text(popover, 'lv-mic-label')) === 'Microphone muted')
  assert.equal(await text(main, 'mute-state'), said, 'the window says it in the same words')
  const menuLabels = (menu) => menu.items.flatMap((item) => [item.label, ...(item.submenu ? menuLabels(item.submenu) : [])])
  await until('the tray menu to offer Unmute', () => menuLabels(shell.trayMenu()).includes('Unmute Microphone'))
  await until('the bar to fit its page', () => fitted(callBar))
  await until('the bar to fit its page', () => fitted(callBar))
  await nothingMoves('unmuting from the popover', callControls, () => run(popover, `document.getElementById('mute').click(); true`), () => shell.state().mute.muted === false)
  await until('the bar to offer Mute again', async () => (await text(callBar, 'mute')) === 'Mute' && (await text(callBar, 'name')) === 'Shell mute meeting')
  // Unmuted, the meeting's title is beside the clock: whole, or cut with an ellipsis while a few
  // letters show, and left out only when there is no room for that.
  for (const width of [360, 320, 290, barWidth]) {
    callBar.setResizable(true)
    callBar.setSize(width, barHeight)
    callBar.setResizable(false)
    await sleep(1300)
    const name = await run(callBar, `(() => { const n = document.getElementById('name'); return { text: n.textContent, width: n.clientWidth } })()`)
    if (name.width >= 40) assert.equal(name.text, 'Shell mute meeting', `the title is shown at ${width}px (${name.width}px for it)`)
    else assert.equal(name.text, '', `no lone letters at ${width}px`)
  }
  await until('the title at the bar\'s own width', async () => (await text(callBar, 'name')) === 'Shell mute meeting')
  // Live captions on: the Captions button joins the bar, and the bar widens so that a title
  // such as "Untitled meeting" still has room. Mute and unmute still move nothing.
  const captionsOn = (on) => run(main, `(() => {
    let panel = document.getElementById('live-panel')
    if (!panel) { panel = document.createElement('div'); panel.id = 'live-panel'; const t = document.createElement('p'); t.id = 'live-text'; panel.append(t); document.body.append(panel) }
    panel.classList.toggle('hidden', !${on})
    document.getElementById('live-text').textContent = 'A caption for the test.'
    window.fnLayout.changed()
    return true
  })()`)
  const titleRoom = () => run(callBar, `(() => {
    const n = document.getElementById('name'); const probe = n.cloneNode(); probe.textContent = 'Untitled meeting'
    probe.style.cssText = 'position:absolute;visibility:hidden;flex:none;width:auto;max-width:none'
    document.body.append(probe); const need = probe.scrollWidth; probe.remove()
    return { need, have: n.clientWidth, text: n.textContent, whole: n.scrollWidth <= n.clientWidth + 1 }
  })()`)
  for (const on of [true, false]) {
    await captionsOn(on)
    await until(`the bar's Captions button ${on ? 'to come' : 'to go'}`, async () => (await shown(callBar, 'captions')) === on)
    await sleep(1300)
    const room = await titleRoom()
    assert.ok(room.have + 1 >= room.need, `captions ${on ? 'on' : 'off'}: the title has room for "Untitled meeting" (${room.have} of ${room.need} px)`)
    assert.equal(room.text, 'Shell mute meeting')
    if (on) {
      assert.ok(callBar.getSize()[0] >= shell.BAR_WIDTH, 'the bar never narrower than its usual width')
      const barControls = [[callBar, 'stop'], [callBar, 'mute'], [callBar, 'pause'], [callBar, 'captions']]
      await nothingMoves('muting with captions on', barControls, () => run(callBar, `document.getElementById('mute').click(); true`), () => shell.state().mute.muted === true)
      await until('the muted label with captions on', async () => (await text(callBar, 'name')) === 'Microphone muted')
      await nothingMoves('unmuting with captions on', barControls, () => run(callBar, `document.getElementById('mute').click(); true`), () => shell.state().mute.muted === false)
      // The widths already covered, with captions on: the title or nothing, never a lone letter.
      const [onWidth, onHeight] = callBar.getSize()
      for (const width of [360, 320, 290, onWidth]) {
        callBar.setResizable(true); callBar.setSize(width, onHeight); callBar.setResizable(false)
        await sleep(1300)
        const name = await run(callBar, `(() => { const n = document.getElementById('name'); return { text: n.textContent, width: n.clientWidth } })()`)
        if (name.width >= 40) assert.equal(name.text, 'Shell mute meeting', `captions on, the title is shown at ${width}px`)
        else assert.equal(name.text, '', `captions on, no lone letters at ${width}px`)
      }
    }
  }
  // The bar keeps room for the Captions button whether or not it is there, and grows or
  // shrinks on its left: at the left edge, the middle and the right edge of the screen, the
  // Captions button coming and going, and captions opening and closing under the bar, move
  // neither Mute, Pause nor Stop.
  const display = require('electron').screen.getDisplayMatching(callBar.getBounds()).workArea
  const placed = callBar.getBounds()
  const fixedControls = [[callBar, 'mute'], [callBar, 'pause'], [callBar, 'stop']]
  const captionsOpen = () => run(callBar, `document.getElementById('captions').classList.contains('on')`)
  for (const [where, x] of [['left edge', display.x], ['middle', Math.round(display.x + (display.width - placed.width) / 2)], ['right edge', display.x + display.width - placed.width]]) {
    callBar.setPosition(x, placed.y)
    await sleep(300)
    await nothingMoves(`the Captions button coming, bar at the ${where}`, fixedControls, () => captionsOn(true), () => shown(callBar, 'captions'))
    await nothingMoves(`captions opening under the bar, at the ${where}`, fixedControls, () => run(callBar, `document.getElementById('captions').click(); true`), captionsOpen)
    await nothingMoves(`captions closing, at the ${where}`, fixedControls, () => run(callBar, `document.getElementById('captions').click(); true`), async () => !(await captionsOpen()))
    await nothingMoves(`the Captions button going, bar at the ${where}`, fixedControls, () => captionsOn(false), async () => !(await shown(callBar, 'captions')))
  }
  callBar.setPosition(placed.x, placed.y)

  // The bar grows for the meeting's title (up to its most), on its left: titles of 16, 24 and 30
  // characters are shown whole, a 60-character one is cut, and Mute, Pause and Stop never move.
  callBar.setPosition(Math.round(display.x + (display.width - placed.width) / 2), placed.y)
  await sleep(300)
  const titles = { 16: 'Weekly product s', 24: 'Weekly product sync call', 30: 'Weekly product sync with sales', 60: 'Weekly product sync with sales, support and the design teams' }
  for (const [length, title] of Object.entries(titles)) {
    assert.equal(title.length, Number(length))
    await nothingMoves(`the title becoming ${length} characters`, fixedControls, () => run(main, `document.getElementById('now-title').textContent = ${JSON.stringify(title)}; window.fnLayout.changed(); true`), async () => (await text(callBar, 'name')) === title)
    await until(`the bar to settle on the ${length}-character title`, async () => (await text(callBar, 'name')) === title)
    await sleep(600)
    const name = await run(callBar, `(() => { const n = document.getElementById('name'); return { whole: n.scrollWidth <= n.clientWidth + 1 } })()`)
    if (Number(length) <= 30) assert.equal(name.whole, true, `a ${length}-character title is shown whole (bar ${callBar.getSize()[0]} px)`)
    else assert.equal(callBar.getSize()[0], shell.BAR_WIDTH_MAX, 'a long title takes the bar to its most, and no further')
  }
  await run(main, `document.getElementById('now-title').textContent = 'Shell mute meeting'; window.fnLayout.changed(); true`)
  await until('the title back', async () => (await text(callBar, 'name')) === 'Shell mute meeting')
  callBar.setPosition(placed.x, placed.y)
  // The popover opened over the bar: the bar steps aside (hidden, not moved) and comes back
  // where it was when the popover closes. The two never cover each other.
  if (popover.isVisible()) shell.togglePopover()
  await until('the popover to close', () => !popover.isVisible())
  const barWas = callBar.getBounds()
  const popAt = popover.getBounds()
  // Over the popover and wholly on the screen (macOS pulls a window that hangs off the edge back
  // onto it when it is shown again, which would look like a move).
  const area = require('electron').screen.getDisplayMatching(popAt).workArea
  const [barW, barH] = callBar.getSize()
  callBar.setPosition(Math.max(area.x, Math.min(popAt.x, area.x + area.width - barW)), Math.max(area.y, Math.min(popAt.y, area.y + area.height - barH)))
  assert.ok((() => { const b = callBar.getBounds(); return b.x < popAt.x + popAt.width && popAt.x < b.x + b.width && b.y < popAt.y + popAt.height && popAt.y < b.y + b.height })(), 'the bar is put over the popover')
  const barMoved = callBar.getBounds()
  shell.togglePopover()
  await until('the popover to open', () => popover.isVisible())
  const cover = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
  await until('the bar to step aside', () => !callBar.isVisible() || !cover(callBar.getBounds(), popover.getBounds()))
  assert.deepEqual(callBar.getBounds(), barMoved, 'the bar is not moved, only hidden')
  shell.togglePopover()
  await until('the bar to come back when the popover closes', () => !popover.isVisible() && callBar.isVisible())
  assert.deepEqual(callBar.getBounds(), barMoved, 'it comes back where it was')
  callBar.setPosition(barWas.x, barWas.y)
  await nothingMoves('muting with the shortcut', callControls, () => shell.pressMuteKey(), () => shell.state().mute.muted === true)
  await nothingMoves('unmuting with the shortcut', callControls, () => shell.pressMuteKey(), () => shell.state().mute.muted === false)
  step('an Online call is muted and unmuted from the bar, the popover and the shortcut, every surface says so, and no control moves')
  await run(popover, `window.surface.command({ type: 'stop' }); true`)
  await until('the call recording to stop', () => shell.state().recording === false)
  await until('the shortcut to be let go', () => shell.muteKey() === null)
  const callId = fs.readdirSync(path.join(userData, 'recordings', 'local')).find((id) => id !== saved[0])
  await until('the call recording to be saved', () => JSON.parse(fs.readFileSync(path.join(userData, 'recordings', 'local', callId, 'meta.json'), 'utf8')).state === 'saved')
  const callSpans = JSON.parse(fs.readFileSync(path.join(userData, 'recordings', 'local', callId, 'meta.json'), 'utf8')).micMutedSpans
  assert.equal(callSpans.length, 3, 'three muted stretches kept with the recording (bar and popover, shortcut, captions on)')
  for (const span of callSpans) assert.ok(span.end_ms > span.start_ms)
  await run(popover, `window.surface.command({ type: 'mode', mode: 'room' }); true`)
  await until('back to In person', () => shell.state().mode === 'room')
  step('Stop lets the shortcut go, and the muted stretches are kept with the recording')

  // ---- a quick note (scoped strictly per signed-in account)
  const USER = '11111111-2222-4333-8444-555555555555'
  const outboxFile = path.join(userData, 'notes-outbox.json')
  assert.equal(fs.existsSync(outboxFile), false, 'no outbox file until a note is written')
  await run(popover, `window.surface.command({ type: 'new-note' }); true`)
  await until('the note panel', () => shell.windows().note)
  const note = shell.windows().note
  if (note.webContents.isLoading()) await new Promise((resolve) => note.webContents.once('did-finish-load', resolve))
  await until('the note panel to ask for sign-in while signed out', async () => /Sign in to ForgeNotes/.test(await text(note, 'foot')))
  assert.equal(await run(note, 'typeof window.desktop'), 'undefined', 'the note panel has no bridge to recordings or the token')
  // Sign in (offline first so notes stay queued on disk before upload).
  await run(main, `(() => {
    window.fetch = async () => { throw new TypeError('offline') }
    auth = { user_id: ${JSON.stringify(USER)}, access_token: 'test-access', refresh_token: 'test-refresh', expires_at: Date.now() + 3600000, email: '', mfaVerified: true }
    window.desktop.noteAccount(auth.user_id)
    return true
  })()`)
  await until('the note panel to draw', async () => /Enter to save/.test(await text(note, 'foot')))
  await until('the note panel to fit its page', () => fitted(note))
  const type = (value) => run(note, `(() => { const t = document.getElementById('text'); t.value = ${JSON.stringify(value)}; t.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  const enter = (extra = '') => run(note, `document.getElementById('text').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true${extra} })); true`)
  await type('  Shell test note\nsecond line  ')
  await enter(', shiftKey: true')
  await sleep(200)
  assert.equal(shell.notes().length, 0, 'Shift+Enter is a new line, not a save')
  await enter()
  await until('the note to be kept', () => shell.notes().length === 1)
  const kept = shell.notes()[0]
  assert.equal(kept.text, 'Shell test note\nsecond line')
  assert.match(kept.ref, /^[a-f0-9]{32}$/)
  assert.equal(JSON.parse(fs.readFileSync(outboxFile, 'utf8'))[0].ref, kept.ref, 'the note is on disk')
  await until('the panel to empty', async () => (await run(note, `document.getElementById('text').value`)) === '')
  assert.equal(await run(note, `document.getElementById('text').readOnly`), false, 'the box is unlocked again once the note is kept')
  assert.equal(note.isVisible(), false, 'the panel is put away once the note is kept')
  step('a quick note is kept on this computer when Enter is pressed, and the panel goes')

  // Offline: the upload fails and the note stays queued on disk.
  await sleep(600)
  assert.equal(shell.notes().length, 1, 'a note that could not be uploaded is still kept')
  await until('the panel to say a note is waiting', async () => /1 note is/.test(await text(note, 'foot')))

  // Too long for one note: said in words, nothing kept, the text left in the box.
  await run(note, `window.surface.command({ type: 'note', text: 'x'.repeat(20001) }); true`)
  await until('the reason in words', async () => /over 20,000 characters/.test(await text(note, 'foot')))
  assert.equal(shell.notes().length, 1)
  await type('')

  // Text that changes between Enter and the answer was never kept, so it is not cleared.
  const outboxBefore = shell.notes().length
  await run(note, `(() => {
    const t = document.getElementById('text')
    t.value = 'Kept as typed'
    t.dispatchEvent(new Event('input', { bubbles: true }))
    t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    window.__lockedWhileKeeping = t.readOnly
    t.value = 'Kept as typed, plus a later thought'
    return true
  })()`)
  await until('the changed note to be kept', () => shell.notes().length === outboxBefore + 1)
  assert.equal(await run(note, 'window.__lockedWhileKeeping'), true, 'the box is read-only while a note is being kept')
  assert.equal(shell.notes()[outboxBefore].text, 'Kept as typed')
  await until('the box to unlock', async () => (await run(note, `document.getElementById('text').readOnly`)) === false)
  assert.equal(await run(note, `document.getElementById('text').value`), 'Kept as typed, plus a later thought', 'text that was not handed over is still in the box')
  await type('')
  step('text written while a note is being kept is never cleared')

  // Back online: the recorder page uploads the account's queued notes under their refs.
  await run(main, `(() => {
    window.__noteCalls = []
    const realFetch = window.fetch
    window.fetch = async (url, init) => {
      if (!String(url).includes('/rest/v1/rpc/forgenotes_note_capture')) return realFetch(url, init)
      window.__noteCalls.push({ url: String(url), body: JSON.parse(init.body), auth: init.headers.Authorization })
      return new Response(JSON.stringify({ note: { id: 'n1' }, existing: false }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    window.desktop.noteAccount(auth.user_id)
    return true
  })()`)
  await until('the notes to be uploaded and removed', () => shell.notes().length === 0)
  const calls = await run(main, 'window.__noteCalls')
  assert.equal(calls.length, 2, 'each note uploaded once')
  assert.equal(calls[1].body.p_text, 'Kept as typed')
  assert.match(calls[0].url, /^https:\/\/shell-test\.invalid\/rest\/v1\/rpc\/forgenotes_note_capture$/)
  assert.equal(calls[0].body.p_text, 'Shell test note\nsecond line')
  assert.equal(calls[0].body.p_client_ref, kept.ref)
  assert.match(calls[0].body.p_source, /^(mac|windows)$/)
  assert.equal(calls[0].auth, 'Bearer test-access')
  assert.deepEqual(JSON.parse(fs.readFileSync(outboxFile, 'utf8')), [], 'the file is empty once the server has the note')
  await until('the panel to stop saying a note is waiting', async () => /Enter to save/.test(await text(note, 'foot')))
  step('the note stays while it cannot be uploaded, and is uploaded once, under its own ref, after sign-in')

  // A note written under this account is not handed to another one.
  await type('Belongs to the first account')
  await run(main, `window.fetch = async () => { throw new TypeError('offline') }; true`)
  await enter()
  await until('the second note to be kept', () => shell.notes().length === 1)
  assert.equal(shell.notes()[0].account, USER)
  await run(main, `(() => {
    window.__otherCalls = 0
    window.fetch = async () => { window.__otherCalls += 1; return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }) }
    auth.user_id = '99999999-2222-4333-8444-555555555555'
    window.desktop.noteAccount(auth.user_id)
    return true
  })()`)
  await sleep(600)
  assert.equal(await run(main, 'window.__otherCalls'), 0, "another account is never sent the first account's note")
  assert.equal(shell.notes().length, 1)
  await run(main, `auth = null; window.desktop.noteAccount(null); true`)
  step('a note written under one account waits for that account')

  // ---- the latest notes in the popover, and links
  const { parseLink, cleanNoteList } = require('../shell.js')
  const N1 = 'aaaaaaaa-1111-4222-8333-444444444444'
  assert.deepEqual(parseLink('forgenotes-recorder://note/new'), { type: 'new-note' })
  assert.deepEqual(parseLink(`FORGENOTES-RECORDER://note/${N1.toUpperCase()}/`), { type: 'open-note', id: N1 })
  for (const bad of ['forgenotes-recorder://note/', 'forgenotes-recorder://note/../x', 'forgenotes-recorder://settings', `https://evil.example/note/${N1}`, 'forgenotes-recorder://note/new?x=1', '', null, 'x'.repeat(300)]) assert.equal(parseLink(bad), null, String(bad))
  assert.deepEqual(cleanNoteList([{ id: N1, title: '  Pricing\n idea  ', at: '2026-11-30T10:00:00Z' }, { id: 'nope', title: 'x' }, null, { id: N1.toUpperCase(), title: '', at: 'never' }]),
    [{ id: N1, title: 'Pricing idea', at: '2026-11-30T10:00:00.000Z' }, { id: N1, title: 'Untitled note', at: null }])
  assert.equal(cleanNoteList('nope').length, 0)
  const opened = []
  shell.setOpener((url) => { opened.push(url) })
  // The recorder page reports the latest notes for the signed-in account; the popover lists three of them.
  await run(main, `window.desktop.noteAccount(${JSON.stringify(USER)}); window.desktop.noteSnapshot([1, 2, 3, 4].map((n) => ({ id: 'aaaaaaaa-1111-4222-8333-44444444444' + n, title: 'Note ' + n, at: new Date().toISOString(), text: 'never leaves the page' }))); true`)
  await until('the shell to hold the list', () => shell.recentNotes().length === 4)
  assert.equal(JSON.stringify(shell.recentNotes()).includes('never leaves'), false, 'only id, title and time are kept')
  await until('the popover to list them', async () => (await run(popover, `document.querySelectorAll('#notes button').length`)) === 3)
  assert.equal(await run(popover, `document.querySelector('#notes button .n').textContent + '|' + document.querySelector('#notes button .m').textContent`), 'Note 1|Today')
  await until('the popover to fit its taller page', () => fitted(popover))
  await run(popover, `document.querySelector('#notes button').click(); true`)
  await until('the note to be opened on the web', () => opened.length === 1)
  assert.match(opened[0], /^https:\/\/[^/]+\/notes\/personal\/aaaaaaaa-1111-4222-8333-444444444441$/)
  // A surface cannot make the app open anything but a note of that shape.
  await run(popover, `window.surface.command({ type: 'open-note', id: '../../evil' }); window.surface.command({ type: 'open-note', id: 'https://evil.example' }); true`)
  await sleep(200)
  assert.equal(opened.length, 1)
  // Links: the capture panel, a note, and nothing else.
  assert.equal(shell.followLink('forgenotes-recorder://note/' + N1), true)
  assert.equal(opened.length, 2)
  assert.equal(shell.followLink('forgenotes-recorder://quit'), false)
  assert.equal(shell.followLink('forgenotes-recorder://note/new'), true)
  await until('the link to open the capture panel', () => shell.windows().note && shell.windows().note.isVisible())
  shell.windows().note.hide()
  step('the popover lists the latest notes, a note opens on the web, and links do only those two things')

  // ---- the shortcut, chosen in Settings
  const { keyLabel, noteShortcut } = require('../shell.js')
  // What may be chosen: a modifier other than Shift, then one key; stored in one order.
  assert.equal(noteShortcut('Alt+Control+K'), 'Control+Alt+K')
  assert.equal(noteShortcut('Control+Shift+F9'), 'Control+Shift+F9')
  for (const bad of ['K', 'Shift+K', 'Control+', 'Control+Control+K', 'Control+Enter', 'Control+Alt+KK', 'Hyper+K', '', null, 'x'.repeat(41)]) assert.equal(noteShortcut(bad), '', String(bad))
  const first = await run(main, 'window.desktop.noteShortcut()')
  assert.equal(first.isDefault, true)
  assert.equal(first.key, shell.noteKey() || '')
  const CHOSEN = 'Control+Alt+Shift+F11'
  const chosen = await run(main, `window.desktop.noteShortcut({ set: ${JSON.stringify('Shift+Alt+Control+F11')} })`)
  if (chosen.ok) {
    assert.equal(chosen.key, CHOSEN, 'stored in one order whatever order it arrived in')
    assert.equal(shell.noteKey(), CHOSEN)
    assert.equal(JSON.parse(fs.readFileSync(path.join(userData, 'quick-note.json'), 'utf8')).shortcut, CHOSEN)
    await until('the popover to show the new shortcut', async () => (await text(popover, 'note-key')) === keyLabel(CHOSEN))
  } else {
    // Another app on this computer holds it: refused in words, and nothing changed.
    assert.equal(chosen.reason, 'taken')
    assert.equal(shell.noteKey() || '', first.key)
  }
  const invalid = await run(main, `window.desktop.noteShortcut({ set: 'Shift+K' })`)
  assert.deepEqual([invalid.ok, invalid.reason], [false, 'invalid'])
  assert.equal(shell.noteKey() || '', chosen.ok ? CHOSEN : first.key, 'a refused choice changes nothing')
  const off = await run(main, `window.desktop.noteShortcut({ set: 'off' })`)
  assert.deepEqual([off.ok, off.off, off.key], [true, true, ''])
  assert.equal(shell.noteKey(), null)
  assert.equal(await text(popover, 'note-key'), '', 'no shortcut is shown when there is none')
  // Settings: the row says so, and choosing keys there asks the system for them.
  await run(main, `document.getElementById('settings-open').click(); true`)
  await run(main, `(() => { const box = document.getElementById('note-key-on'); box.checked = true; box.dispatchEvent(new Event('change', { bubbles: true })); return true })()`)
  await until('the usual shortcut to come back', async () => (await run(main, 'window.desktop.noteShortcut()')).isDefault === true)
  await run(main, `document.getElementById('note-key-change').click(); true`)
  await until('the row to ask for keys', async () => /Press the new shortcut/.test(await text(main, 'note-key-status')))
  await run(main, `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', shiftKey: true, bubbles: true, cancelable: true })); true`)
  await until('Shift alone to be refused in words', async () => /with a letter, a number or a function key/.test(await text(main, 'note-key-status')))
  await run(main, `document.getElementById('note-key-change').click(); true`)
  await run(main, `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F12', code: 'F12', ctrlKey: true, altKey: true, shiftKey: true, bubbles: true, cancelable: true })); true`)
  await until('the chosen keys to be answered', async () => {
    const state = await run(main, 'window.desktop.noteShortcut()')
    return state.key === 'Control+Alt+Shift+F12' || /in use by another app/.test(await text(main, 'note-key-status'))
  })
  await run(main, `document.getElementById('note-key-reset').click(); true`)
  await until('Reset to bring back the usual shortcut', async () => (await run(main, 'window.desktop.noteShortcut()')).isDefault === true)
  assert.equal(JSON.parse(fs.readFileSync(path.join(userData, 'quick-note.json'), 'utf8')).shortcut, 'default')
  step('the shortcut is chosen in Settings, kept across restarts, can be turned off, and a refused choice changes nothing')

  // Escape puts the panel away.
  shell.showNote()
  await run(note, `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true`)
  await until('the panel to go', () => !note.isVisible())

  // ---- menus and updates
  const labels = (menu) => menu.items.flatMap((item) => [item.label, ...(item.submenu ? labels(item.submenu) : [])])
  assert.ok(labels(Menu.getApplicationMenu()).some((label) => /^Check for updates…$/i.test(label)), 'the application menu has Check for Updates')
  assert.ok(labels(shell.trayMenu()).some((label) => /^Check for updates…$/i.test(label)), 'the tray menu has Check for Updates')
  assert.ok(!labels(Menu.getApplicationMenu()).some((label) => /reload|developer tools/i.test(label)), 'no reload or developer tools in the menus')
  assert.ok(labels(Menu.getApplicationMenu()).includes('New Note'), 'the application menu has New Note')
  assert.ok(labels(shell.trayMenu()).includes('New Note'), 'the tray menu has New Note')
  if (shell.noteKey()) assert.equal(await text(popover, 'note-key'), require('../shell.js').keyLabel(shell.noteKey()), 'the popover shows the shortcut the system gave')
  const answer = await run(main, `window.desktop.checkForUpdates({ quiet: true })`)
  assert.equal(answer.status, 'unavailable')
  assert.match(answer.message, /installed app/)
  await run(main, `document.getElementById('settings-open').click(); document.getElementById('update-check').click(); true`)
  await until('the answer in Settings', async () => /installed app/.test(await text(main, 'update-status')))
  step('Check for Updates is in both menus and in Settings, and answers in words')

  finish(0)
}).catch((error) => {
  console.error(error && error.stack ? error.stack : error)
  finish(1)
})
