// The live captions panel in the real window, fed caption text the way transcriber.js sends
// it ('fn-live' events). No model, no network, no audio.
//   - new text keeps the newest words in view by itself, however much arrives at once;
//   - the window changing size does not lose the end;
//   - a line appearing or going beside the panel (the muted sentence, a status line) does not
//     lose the end either (Windows: these sit between the recording and the controls);
//   - scrolling up (a wheel turn) stops the following, shows Latest, and later text does not
//     move what the person is reading;
//   - Latest, or scrolling back to the end, starts the following again;
//   - a new recording starts following again.
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const userData = path.join(os.tmpdir(), 'forgenotes-live-captions-scroll-test')
fs.rmSync(userData, { recursive: true, force: true })
fs.mkdirSync(userData, { recursive: true })
app.setPath('userData', userData)
fs.writeFileSync(path.join(userData, 'config.json'), JSON.stringify({ supabaseUrl: '', supabaseAnonKey: '', forgenotesHost: '' }))

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const SENTENCE = 'Thanks everyone for joining. The launch moves to Thursday the fourteenth, and Maria will send the revised budget by Friday. '

app.commandLine.appendSwitch('mute-audio')
app.commandLine.appendSwitch('use-fake-device-for-media-stream')
app.commandLine.appendSwitch('use-fake-ui-for-media-stream')
setTimeout(() => { console.error('Live captions scrolling test timed out'); app.exit(1) }, 120000)
// Out of sight and never focused: measured as it lays out, not as it is shown.
app.on('browser-window-created', (_event, window) => {
  window.hide()
  window.webContents.setBackgroundThrottling(false)
})

async function firstWindow() {
  for (let i = 0; i < 100; i++) {
    const [win] = BrowserWindow.getAllWindows()
    if (win) return win
    await sleep(50)
  }
  throw new Error('main.js did not open a window')
}

// The shortcuts belong to the ForgeNotes installed on this computer: this test takes none.
require('electron').globalShortcut.register = () => false
require('../main.js')

app.whenReady().then(async () => {
  const win = await firstWindow()
  if (win.webContents.isLoading()) await new Promise((resolve) => win.webContents.once('did-finish-load', resolve))
  // Captions off, so the real engine never starts: the text below is sent the way it sends it.
  await win.webContents.executeJavaScript(`localStorage.setItem('fn_live_captions', 'off'); localStorage.setItem('fn_seen_intro', '1'); true`, true)
  win.webContents.reload()
  await new Promise((resolve) => win.webContents.once('did-finish-load', resolve))
  await sleep(2500) // boot() settles which card shows after its first round trips
  win.setSize(1000, 960)
  const run = (code) => win.webContents.executeJavaScript(code, true)
  const step = (name) => console.log(`  ok  ${name}`)
  const say = (count) => run(`window.dispatchEvent(new CustomEvent('fn-live', { detail: { type: 'text', text: ${JSON.stringify(SENTENCE)}.repeat(${count}) } })); true`)
  const measure = () => run(`(() => { const el = document.getElementById('live-scroll'); return {
    top: Math.round(el.scrollTop), gap: Math.round(el.scrollHeight - el.clientHeight - el.scrollTop),
    scrolls: el.scrollHeight > el.clientHeight + 40, height: el.clientHeight,
    latest: !document.getElementById('live-latest').classList.contains('hidden') } })()`)
  // A wheel turn the way a person makes one: the event, then the scroll it causes.
  const wheelTo = (top) => run(`(() => { const el = document.getElementById('live-scroll');
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true })); el.scrollTop = ${top}; return true })()`)

  try {
    // The record view while recording, with the panel shown.
    await run(`document.body.dataset.view = 'record'; document.body.classList.add('is-recording');
      // Signed out, the page shows the sign-in card in place of the recorder: show the recorder.
      document.getElementById('recorder-view').classList.remove('hidden');
      // The page shows this block only while it is recording; no recording is made here.
      document.querySelector('.live').style.display = 'flex'; document.querySelector('.setup').style.display = 'none';
      window.dispatchEvent(new CustomEvent('fn-live', { detail: { type: 'state', state: 'listening' } })); true`)
    await sleep(300)

    let seen = 0
    for (const count of [2, 6, 14, 30, 60]) {
      await say(count); await sleep(200)
      const m = await measure()
      assert.ok(m.height > 20, `the panel is on screen (height ${m.height})`)
      assert.ok(m.gap <= 2, `after ${count} sentences the newest words are in view (short by ${m.gap}px)`)
      assert.equal(m.latest, false, 'Latest is not shown while following')
      if (m.scrolls) seen += 1
    }
    assert.ok(seen >= 2, 'the text outgrew the panel, so following was really tested')
    step('new text keeps the newest words in view by itself')

    for (const [width, height] of [[1000, 860], [820, 1000], [1000, 960]]) {
      win.setSize(width, height); await sleep(400)
      const m = await measure()
      assert.ok(m.gap <= 2, `at ${width}x${height} the newest words are still in view (short by ${m.gap}px)`)
    }
    step('the window changing size does not lose the end')

    // Lines that come and go while following: the muted sentence, a long status line, both.
    const lines = [
      ['the muted sentence appears', `(() => { document.body.classList.add('is-signed'); const el = document.getElementById('mute-state'); el.textContent = 'Microphone muted. Call audio is still recording.'; el.classList.remove('hidden'); return true })()`],
      ['a status line appears', `setStatus('Call audio was not available after the computer woke up. Recording the microphone only.', 'warn'); true`],
      ['more text arrives under both', `window.dispatchEvent(new CustomEvent('fn-live', { detail: { type: 'text', text: ${JSON.stringify(SENTENCE)}.repeat(70) } })); true`],
      ['the muted sentence goes', `(() => { const el = document.getElementById('mute-state'); el.textContent = ''; el.classList.add('hidden'); return true })()`],
      ['the status line goes', `setStatus('', null); true`],
    ]
    let panelHeights = new Set()
    for (const [what, code] of lines) {
      await run(code); await sleep(300)
      const m = await measure()
      panelHeights.add(m.height)
      assert.ok(m.gap <= 2, `${what}: the newest words are still in view (short by ${m.gap}px)`)
      assert.equal(m.latest, false, `${what}: still following`)
    }
    assert.ok(panelHeights.size > 1, `the lines really changed the panel's height (${[...panelHeights].join(', ')})`)
    step('a line appearing or going beside the panel does not lose the end')

    await wheelTo(0); await sleep(250)
    let m = await measure()
    assert.equal(m.top, 0); assert.equal(m.latest, true, 'Latest appears once the person scrolls up')
    await say(90); await sleep(250)
    m = await measure()
    assert.equal(m.top, 0, 'later text does not move what the person is reading')
    assert.equal(m.latest, true)
    win.setSize(1000, 900); await sleep(400)
    assert.equal((await measure()).top, 0, 'nor does a change of size')
    step('scrolling up stops the following, and later text leaves the place alone')

    await run(`document.getElementById('live-latest').click(); true`); await sleep(200)
    m = await measure()
    assert.ok(m.gap <= 2 && m.latest === false, 'Latest goes to the end and hides')
    await say(120); await sleep(200)
    assert.ok((await measure()).gap <= 2, 'and the panel follows again')
    step('Latest starts the following again')

    await wheelTo(0); await sleep(250)
    assert.equal((await measure()).latest, true)
    await run(`(() => { const el = document.getElementById('live-scroll');
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: 400, bubbles: true })); el.scrollTop = el.scrollHeight; return true })()`)
    await sleep(250)
    assert.equal((await measure()).latest, false, 'back at the end: following, Latest gone')
    await say(150); await sleep(200)
    assert.ok((await measure()).gap <= 2)
    step('scrolling back to the end starts the following again')

    await wheelTo(0); await sleep(250)
    await run(`window.dispatchEvent(new CustomEvent('fn-live', { detail: { type: 'state', state: 'listening' } })); true`)
    await say(160); await sleep(200)
    m = await measure()
    assert.ok(m.gap <= 2 && m.latest === false, 'a new recording follows from the start')
    step('a new recording starts following again')

    console.log('live captions scrolling: all checks passed')
    app.exit(0)
  } catch (error) {
    console.error(error && error.stack ? error.stack : error)
    app.exit(1)
  }
})
