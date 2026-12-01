// Layout guard for the real recorder window (main.js, preload.js, renderer/). Shared by the
// macOS and Windows apps: keep the two copies identical.
//
//   electron scripts/test-layout.cjs
//
// In 2026 the recorder shipped with a recordings list whose four buttons squeezed each
// title to nothing and wrapped its facts one word to a line, in a window that opened three
// screens tall. This opens every view at the default size, at the width where the list and
// the pane start taking turns, and at the smallest size the window allows, with awkward
// content (a very long title, a long account name, every kind of saved recording), and
// fails when:
//   - anything reaches past the window's edge, or the page scrolls sideways;
//   - a label, button, tab, row or fact takes more than one line, or spills out of its box;
//   - a title or name is squeezed below a readable width;
//   - a new recording, a running one or a saved one needs scrolling at the default size.
// FORGENOTES_LAYOUT_SHOTS=<folder> keeps a picture of every view measured.
// Nothing real is captured: the microphone is Chromium's fake device and audio is muted.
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

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'forgenotes-layout-test-'))
app.setPath('userData', userData)
// A configured app with nobody signed in: the test records locally and calls no server.
fs.writeFileSync(path.join(userData, 'config.json'), JSON.stringify({ supabaseUrl: 'https://layout-test.invalid', supabaseAnonKey: 'sb_publishable_layout_test', forgenotesHost: 'https://layout-test.invalid' }))
fs.writeFileSync(path.join(userData, 'tray-notice-shown'), '1')
// On a Mac, the call-audio path of a current macOS whatever this machine runs.
process.env.FORGENOTES_FAKE_MACOS_VERSION = process.env.FORGENOTES_FAKE_MACOS_VERSION || '15.5'
app.commandLine.appendSwitch('use-fake-device-for-media-stream')
app.commandLine.appendSwitch('use-fake-ui-for-media-stream')
app.commandLine.appendSwitch('mute-audio')
if (app.dock) app.dock.hide()

// Saved recordings of every kind the list can show.
const day = 86400000
const LONG = 'Quarterly partnership planning sync with the resort operations and regional marketing teams'
const seeds = [
  { id: 'rec_1001', meta: { title: LONG, createdAt: new Date(Date.now() - 3600000).toISOString(), capture_profile: 'remote_dual_track', tracks: ['mic', 'system'], durationSec: 3184, state: 'saved', segments: [] } },
  { id: 'rec_1002', meta: { title: 'Weekly content planning', createdAt: new Date(Date.now() - day).toISOString(), capture_profile: 'remote_dual_track', tracks: ['mic', 'system'], durationSec: 2710, state: 'uploaded', sessionId: 'layout-test-session', segments: [] } },
  { id: 'rec_1003', meta: { title: '', createdAt: new Date(Date.now() - 3 * day).toISOString(), capture_profile: 'room_single_mic', tracks: ['mic'], durationSec: 7642, state: 'recording', segments: [] } },
  { id: 'rec_1004', meta: null }, // no readable meta.json: listed as unreadable
  { id: 'rec_1005', meta: { title: 'Last month planning', createdAt: new Date(Date.now() - 35 * day).toISOString(), capture_profile: 'remote_dual_track', tracks: ['mic', 'system'], durationSec: 1440, state: 'saved', segments: [] } },
]
// A window an earlier version left at 900 x 520 (below today's smallest height).
fs.mkdirSync(userData, { recursive: true })
fs.writeFileSync(path.join(userData, 'window-state.json'), JSON.stringify({ width: 900, height: 520 }))
for (const seed of seeds) {
  const dir = path.join(userData, 'recordings', seed.id)
  fs.mkdirSync(dir, { recursive: true })
  if (seed.meta) fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(seed.meta))
}

app.on('browser-window-created', (_event, window) => {
  window.hide()
  window.webContents.setBackgroundThrottling(false)
})

function finish(code) {
  clearTimeout(timeout)
  for (const window of BrowserWindow.getAllWindows()) window.destroy()
  app.exit(code)
}
const timeout = setTimeout(() => { console.error('Layout test timed out'); finish(1) }, 150000)
process.on('exit', () => {
  if (!path.basename(userData).startsWith('forgenotes-layout-test-')) return
  try {
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch {
    // left for the system's temporary-file cleanup
  }
})

require('../main.js')

// Runs in the page. Returns what is wrong with what is on screen now.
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
    if (el.closest('svg') || el.tagName === 'OPTION' || el.tagName === 'OPTGROUP' || el.tagName === 'SCRIPT' || !shown(el)) continue
    const box = el.getBoundingClientRect()
    if (!box.width || (box.right <= root.clientWidth + 0.5 && box.left >= -0.5)) continue
    // Text cut with an ellipsis runs past its box by design: what matters is the box that cuts it.
    let cut = false
    for (let up = el.parentElement; up && up !== document.body; up = up.parentElement) {
      if (getComputedStyle(up).overflowX !== 'visible' && up.getBoundingClientRect().right <= root.clientWidth + 0.5) { cut = true; break }
    }
    if (!cut) problems.push(`reaches past the window: ${name(el)}`)
  }
  const oneLine = '.btn, .tab, .mode-option, .field > span, .row .t, .row .m, .group-head, .side-note, .cap, .set .txt b, .group h3, .settings-title, #mode-hint, #consent-copy, #output-name, .live-title, .time, #now-title, #now-sub, #d-title, .facts, .disclose .k, .disclose .v, #pause-btn, #foot-timer, .checkbox span, #mute-btn, .set .key'
  for (const el of document.querySelectorAll(oneLine)) {
    if (!shown(el) || !el.textContent.trim()) continue
    if (lines(el) > 1) problems.push(`wraps onto ${lines(el)} lines: ${name(el)}`)
    const style = getComputedStyle(el)
    if (style.overflowX === 'visible' && el.scrollWidth > el.clientWidth + 1 && style.display !== 'inline') problems.push(`spills out of its box: ${name(el)}`)
  }
  for (const el of document.querySelectorAll('.row .t, #now-title, #d-title, #account-email')) {
    if (shown(el) && el.textContent.trim() && el.clientWidth < 90) problems.push(`squeezed to ${el.clientWidth}px: ${name(el)}`)
  }
  // State is said in words. No dots, chips or counters creep back in.
  const badges = document.querySelectorAll('.dot, .badge, .chip, .pill, .st, #pending-count:not(.hidden)')
  if (badges.length) problems.push(`${badges.length} status badge(s) on the page: ${name(badges[0])}`)
  if (noScroll) {
    const view = [...document.querySelectorAll('.view')].find(shown)
    if (view && view.scrollHeight > view.clientHeight) problems.push(`the ${view.id} needs ${view.scrollHeight - view.clientHeight}px of scrolling`)
  }
  return problems
}

// Runs in the page: in the record pane, what must be in full view and is not, and what is
// drawn over something else. Elements that do not fit may scroll out of sight; the captions'
// own text scrolls by design, and Latest floats over it.
function paneProblems(strict) {
  const problems = []
  const pane = document.querySelector('.pane')
  const shown = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden' && el.getBoundingClientRect().width > 0 && !el.closest('.hidden')
  const name = (el) => `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}`
  function seen(el) {
    const r = el.getBoundingClientRect()
    let box = { left: Math.max(0, r.left), top: Math.max(0, r.top), right: Math.min(innerWidth, r.right), bottom: Math.min(innerHeight, r.bottom) }
    for (let up = el.parentElement; up && up !== document.body; up = up.parentElement) {
      const style = getComputedStyle(up)
      if (style.overflowY === 'visible' && style.overflowX === 'visible') continue
      const c = up.getBoundingClientRect()
      box = { left: Math.max(box.left, c.left), top: Math.max(box.top, c.top), right: Math.min(box.right, c.right), bottom: Math.min(box.bottom, c.bottom) }
    }
    return box
  }
  const whole = (el) => { const r = el.getBoundingClientRect(); const s = seen(el); return s.top <= r.top + 0.5 && s.bottom >= r.bottom - 0.5 && s.left <= r.left + 0.5 && s.right >= r.right - 0.5 }
  const needed = [...pane.querySelectorAll('#start-btn, #stop-btn, #pause-btn, #mute-btn, #foot-timer, #mute-state, #capture-note, #status, #native-audio-fields .btn, #native-audio-status, #preflight-btn, .live-panel, .live-head, .live-latest, .live-scroll')].filter(shown)
  // At the default width all of it is in view at once. Narrower, what does not fit may wait
  // below in the pane's scroll, as long as scrolling reaches it.
  const scrollsTo = (el) => {
    for (let up = el.parentElement; up && up !== document.body; up = up.parentElement) {
      const style = getComputedStyle(up)
      if (/(auto|scroll)/.test(style.overflowY) && up.scrollHeight > up.clientHeight + 1) return true
    }
    return false
  }
  for (const el of needed) {
    if (whole(el)) continue
    if (!strict && scrollsTo(el)) continue
    problems.push(`not in full view: ${name(el)} (${Math.ceil(el.getBoundingClientRect().bottom - seen(el).bottom)}px out of sight)`)
  }
  const parts = [...pane.querySelectorAll('button, select, input, h2, p, .msg, .live-panel, .live-scroll, .pf-row, .meter-row, #foot-timer, .wave')]
    .filter((el) => shown(el) && !el.closest('select') && !(el.closest('.live-scroll') && !el.classList.contains('live-scroll')))
  for (let i = 0; i < parts.length; i++) {
    for (let j = i + 1; j < parts.length; j++) {
      const a = parts[i]; const b = parts[j]
      if (a.contains(b) || b.contains(a)) continue
      if ([a, b].some((el) => el.classList.contains('live-latest')) && [a, b].some((el) => el.classList.contains('live-scroll'))) continue
      const p = seen(a); const q = seen(b)
      const w = Math.min(p.right, q.right) - Math.max(p.left, q.left)
      const h = Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top)
      if (w > 1 && h > 1) problems.push(`${name(a)} covers ${name(b)}`)
    }
  }
  const scroller = document.querySelector('.live-scroll')
  if (scroller && shown(scroller)) {
    const line = parseFloat(getComputedStyle(document.getElementById('live-text')).lineHeight) || 20
    if (scroller.clientHeight < line * 3 - 1) problems.push(`captions show ${Math.floor(scroller.clientHeight / line)} line(s)`)
  }
  return problems
}

app.whenReady().then(async () => {
  const started = Date.now()
  let window = null
  while (!window && Date.now() - started < 10000) {
    window = BrowserWindow.getAllWindows()[0] || null
    if (!window) await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.ok(window, 'the recorder window opened')
  if (window.webContents.isLoading()) await new Promise((resolve) => window.webContents.once('did-finish-load', resolve))

  const js = (code) => window.webContents.executeJavaScript(code, true)
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  async function until(what, code, ms = 15000) {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if (await js(`(() => { try { return ${code} } catch (e) { return false } })()`)) return
      await sleep(100)
    }
    throw new Error(`timed out waiting for: ${what}`)
  }
  const click = (id) => js(`document.getElementById(${JSON.stringify(id)}).click()`)
  const exists = (id) => js(`Boolean(document.getElementById(${JSON.stringify(id)}))`)
  const openRow = (id) => js(`document.querySelector('li[data-local-id="${id}"] .row').click()`)

  assert.deepEqual(window.getContentSize(), [900, WINDOW_MIN.height], 'a window saved smaller than the minimum opens raised to it')
  window.setContentSize(...DEFAULT_SIZE)
  await new Promise((resolve) => setTimeout(resolve, 150))

  const failures = []
  let checked = 0
  // Measures what is showing at every size. noScroll: must fit the default size without scrolling.
  async function check(what, { noScroll = false } = {}) {
    for (const [width, height] of SIZES) {
      window.setContentSize(width, height)
      await until(`the page to be ${width} wide`, `window.innerWidth === ${width} && window.innerHeight === ${height}`)
      await sleep(120)
      const problems = await js(`(${probe.toString()})(${noScroll && width === DEFAULT_SIZE[0]})`)
      checked += 1
      if (process.env.FORGENOTES_LAYOUT_SHOTS) {
        fs.mkdirSync(process.env.FORGENOTES_LAYOUT_SHOTS, { recursive: true })
        const image = await window.webContents.capturePage()
        fs.writeFileSync(path.join(process.env.FORGENOTES_LAYOUT_SHOTS, `${String(checked).padStart(2, '0')}-${what.replace(/[^a-z0-9]+/gi, '-')}-${width}x${height}.png`), image.toPNG())
      }
      for (const problem of problems) failures.push(`${what} at ${width}x${height}: ${problem}`)
      console.log(`  ${problems.length ? 'FAIL' : 'ok  '}  ${what} at ${width}x${height}`)
    }
    window.setContentSize(...DEFAULT_SIZE)
    await sleep(80)
  }

  await until('the sign-in view', `!document.getElementById('login-view').classList.contains('hidden')`)
  await js(`localStorage.setItem('fn_live_captions', 'off'); localStorage.setItem('fn_announce_recording', 'false'); true`)
  await check('sign in')

  await click('local-record-btn')
  await until('the device check', `document.getElementById('pf-mic') && !/Checking/.test(document.getElementById('pf-mic').textContent)`)
  if (await exists('first-run')) {
    if (await js(`!document.getElementById('first-run').classList.contains('hidden')`)) {
      await check('first run')
      await click('first-run-dismiss')
    }
  }
  // A new recording fits when nothing needs attention. (An older Mac's BlackHole fields
  // and a device problem are extra lines by design; a Windows or Linux host gives the
  // macOS app both.)
  const plain = await js(`!document.getElementById('preflight').classList.contains('open') && !(document.getElementById('blackhole-fields') && document.getElementById('blackhole-fields').getClientRects().length)`)
  await check('new recording, online call', { noScroll: plain })
  await click('details-toggle')
  await check('new recording, options open')
  await click('details-toggle')
  await click('mode-room')
  await until('the room device check', `!/Checking/.test(document.getElementById('preflight-results').textContent)`)
  await check('new recording, in person', { noScroll: true })

  // Every kind of saved recording, in the list and in the pane.
  await until('the saved recordings', `document.querySelectorAll('li[data-local-id]').length === ${seeds.length}`)
  // The popover's recent recordings say their day: today the time, yesterday "Yesterday", this
  // week the weekday, earlier the date; then how long, on one line.
  const facts = await js(`[...document.querySelectorAll('#pending-list li[data-local-id]')].map((li) => ({ id: li.dataset.localId, facts: window.fnLayout.rowFacts(li) }))`)
  const factsOf = (id) => facts.find((row) => row.id === id).facts
  assert.match(factsOf('rec_1001'), /^\d{1,2}:\d{2}/, `today: the time (${factsOf('rec_1001')})`)
  assert.match(factsOf('rec_1002'), /^Yesterday · 45 min/, `yesterday: "Yesterday" (${factsOf('rec_1002')})`)
  assert.match(factsOf('rec_1003'), /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday) · /, `this week: the weekday (${factsOf('rec_1003')})`)
  assert.match(factsOf('rec_1005'), /^[A-Z][a-z]{2} \d{1,2} · 24 min/, `earlier: the date (${factsOf('rec_1005')})`)
  const shell = global.__forgenotesShell
  if (shell) {
    if (!shell.windows().popover) shell.togglePopover()
    await until('the popover', `true`)
    let pop = null
    for (let i = 0; i < 100 && !pop; i++) { pop = shell.windows().popover; if (!pop) await sleep(50) }
    if (pop.webContents.isLoading()) await new Promise((resolve) => pop.webContents.once('did-finish-load', resolve))
    await js(`window.fnLayout.changed(); true`)
    const rowsAt = () => pop.webContents.executeJavaScript(`[...document.querySelectorAll('#recent > button')].map((b) => { const m = b.querySelector('.m'); const n = b.querySelector('.n'); return { facts: m.textContent, height: b.getBoundingClientRect().height, factsWhole: m.scrollWidth <= m.clientWidth + 1, title: n.clientWidth } })`, true)
    for (let i = 0; i < 100; i++) { const rows = await rowsAt(); if (rows.length === 3 && /Yesterday/.test(rows.map((r) => r.facts).join())) break; await sleep(100) }
    const rows = await rowsAt()
    assert.deepEqual(rows.map((r) => r.facts.split(' · ')[0].replace(/^\d{1,2}:\d{2}.*$/, 'time').replace(/^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)$/, 'weekday')), ['time', 'Yesterday', 'weekday'])
    for (const row of rows) {
      assert.ok(row.height < 34, `a recent recording keeps to one line (${row.height} px)`)
      assert.equal(row.factsWhole, true, `"${row.facts}" in full`)
      assert.ok(row.title >= 80, `the title keeps room (${row.title} px)`)
    }
    if (pop.isVisible()) shell.togglePopover()
  }

  await click('tab-recordings')
  await check('recordings list')
  for (const [id, what] of [['rec_1001', 'not uploaded, long title'], ['rec_1002', 'uploaded'], ['rec_1003', 'interrupted'], ['rec_1004', 'unreadable']]) {
    await openRow(id)
    await until('the recording to open', `document.body.dataset.view === 'detail'`)
    await check(`a saved recording, ${what}`, { noScroll: true })
  }
  assert.equal(await js(`document.getElementById('d-open').classList.contains('hidden')`), true, 'no web link for a recording that was never uploaded')
  await openRow('rec_1002')
  assert.equal(await js(`!document.getElementById('d-open').classList.contains('hidden') && document.getElementById('d-upload').classList.contains('hidden')`), true, 'an uploaded recording opens on the web instead of uploading again')
  // A title keeps the row, and its facts one line: the 2026 fault.
  const row = await js(`(() => { const r = document.querySelector('li[data-local-id="rec_1001"] .row'); return { title: r.querySelector('.t').clientWidth, row: r.clientWidth, height: r.offsetHeight } })()`)
  assert.ok(row.title > row.row * 0.85, `a recording's title has the row's width (${row.title} of ${row.row}px)`)
  assert.ok(row.height < 60, `a recording's row is compact (${row.height}px)`)

  await click('settings-open')
  await js(`document.getElementById('account-email').textContent = 'a.very.long.account.name.for.testing@a-long-company-domain.thecontentforge.io'; true`)
  await check('settings')
  await click('settings-open')
  assert.equal(await js('document.body.dataset.view'), 'detail', 'Settings returns to where it was opened from')

  // During a recording, with a title far longer than the window.
  await click('new-rec')
  await js(`document.getElementById('title').value = ${JSON.stringify(LONG)}; true`)
  await click('start-btn')
  await until('recording to start', `rec && rec.mic && document.body.classList.contains('is-recording')`)
  await check('recording', { noScroll: true })
  await click('stop-btn')
  await until('recording to be saved', `!rec && !document.body.classList.contains('is-recording')`)
  await check('new recording, after one was saved')

  // An Online call with the microphone muted: before Start, and while recording.
  await click('mode-online')
  await until('the call device check', `!/Checking/.test(document.getElementById('preflight-results').textContent)`)
  await click('mute-btn')
  await until('the next recording to start muted', `document.getElementById('mute-btn').getAttribute('aria-pressed') === 'true' && !document.getElementById('mute-state').classList.contains('hidden')`)
  await check('new recording, online call, starts muted')
  await click('start-btn')
  await until('the muted recording to start', `rec && rec.mic && rec.mute.muted() && document.body.classList.contains('is-recording')`)
  await check('recording, microphone muted', { noScroll: true })
  await click('stop-btn')
  await until('the muted recording to be saved', `!rec && !document.body.classList.contains('is-recording')`)

  // Every Settings row's words whole at the default size: no caption or label cut with an
  // ellipsis, a caption on at most two lines, and all of it still so with a tenth less room (a
  // system font a little wider than this one: the cut that only a person on a Mac saw). The
  // account name is the person's own and may be cut.
  await click('settings-open')
  window.setContentSize(...DEFAULT_SIZE)
  await until('the default size', `window.innerWidth === ${DEFAULT_SIZE[0]} && window.innerHeight === ${DEFAULT_SIZE[1]}`)
  const captions = await js(`(() => {
    const out = []
    for (const el of document.querySelectorAll('#view-settings .set .txt > span, #view-settings .set .txt b')) {
      if (!el.getClientRects().length || !el.textContent.trim() || el.id === 'account-email') continue
      const row = el.closest('.set')
      const rowStyle = getComputedStyle(row)
      const gap = parseFloat(rowStyle.columnGap) || 0
      const others = [...row.children].filter((c) => !c.contains(el) && c.getClientRects().length).reduce((sum, c) => sum + c.getBoundingClientRect().width + gap, 0)
      const room = row.clientWidth - parseFloat(rowStyle.paddingLeft) - parseFloat(rowStyle.paddingRight) - others
      const kept = el.style.whiteSpace
      // The words' own width on one line (not the box's, which stretches to the row).
      el.style.whiteSpace = 'nowrap'
      const range = document.createRange(); range.selectNodeContents(el)
      const natural = Math.ceil(range.getBoundingClientRect().width)
      el.style.whiteSpace = kept
      // A caption that may wrap may take two lines; anything held to one line must fit on it.
      const mayWrap = el.tagName === 'SPAN' && getComputedStyle(el).whiteSpace !== 'nowrap'
      const cut = el.scrollWidth > el.clientWidth + 1
      const lines = Math.ceil(natural / (room * 0.9))
      if (cut || lines > (mayWrap ? 2 : 1)) out.push(\`\${el.tagName.toLowerCase()} "\${el.textContent.trim().slice(0, 60)}": \${cut ? 'cut' : lines + ' lines with a tenth less room'} (\${natural} of \${Math.round(room)} px)\`)
      // No caption ends with one word alone on its last line: at its own width, and down to a
      // tenth narrower (another system's font, where the Store screenshots found "call." alone).
      if (el.tagName === 'SPAN' && el.firstChild && el.firstChild.nodeType === 3) {
        const words = [...el.firstChild.data.matchAll(/\\S+/g)]
        const full = el.getBoundingClientRect().width
        const keptWidth = el.style.maxWidth
        for (const scale of [1, 0.97, 0.94, 0.91]) {
          el.style.maxWidth = (full * scale) + 'px'
          const tops = words.map((w) => { const r = document.createRange(); r.setStart(el.firstChild, w.index); r.setEnd(el.firstChild, w.index + w[0].length); return Math.round(r.getBoundingClientRect().top) })
          const last = Math.max(...tops)
          if (words.length > 1 && new Set(tops).size > 1 && tops.filter((top) => top === last).length === 1) {
            out.push(\`span "\${el.textContent.trim().slice(0, 60)}": one word alone on its last line at \${Math.round(scale * 100)}% of its width\`)
            break
          }
        }
        el.style.maxWidth = keptWidth
      }
    }
    return out
  })()`)
  assert.deepEqual(captions, [], 'no Settings caption is cut or leaves a word alone')
  await click('settings-open')

  // The window's Coming up (Windows): an ordinary meeting title is shown whole at the default and
  // the smallest width, beside its time and Record.
  if (await js(`typeof renderUpcoming === 'function'`)) {
    await js(`(() => { auth = { user_id: 'layout-test', access_token: 'x', refresh_token: 'x', expires_at: Date.now() + 3600000, email: '' }; renderUpcoming([
      { key: 'a', title: 'Customer onboarding call', when: 'Today 2:00 PM' },
      { key: 'b', title: 'Standup', when: 'Today 3:30 PM' },
      { key: 'c', title: ${JSON.stringify(LONG)}, when: 'Tomorrow 9:00 AM' }]); return true })()`)
    for (const size of [DEFAULT_SIZE, MIN_SIZE]) {
      window.setContentSize(...size)
      await until(`the page at ${size[0]}`, `window.innerWidth === ${size[0]} && window.innerHeight === ${size[1]}`)
      if (size[0] < 620) await click('tab-recordings')
      await sleep(150)
      const up = await js(`[...document.querySelectorAll('#upcoming-list .t')].map((t) => ({ title: t.textContent, whole: t.scrollWidth <= t.clientWidth + 1, width: t.clientWidth }))`)
      assert.equal(up.length, 3)
      assert.equal(up[0].whole, true, `"Customer onboarding call" whole at ${size[0]} wide (${up[0].width} px)`)
      assert.equal(up[1].whole, true)
      assert.ok(up[2].width >= 150, `a long title still has the row (${up[2].width} px)`)
      if (size[0] < 620) await click('tab-record')
    }
    window.setContentSize(...DEFAULT_SIZE)
    await js(`renderUpcoming([]); auth = null; true`)
  }

  // The record pane's fullest states at the smallest height the window allows: at the default
  // width the record controls, the muted sentence, what to do about call audio and three lines of
  // captions with Latest all in full view at once; at every width nothing over anything else, and
  // what does not fit narrower waits in the pane's scroll.
  const fullest = async (what) => {
    for (const [width, height] of SIZES) {
      window.setContentSize(width, height)
      await until(`the page to be ${width} wide`, `window.innerWidth === ${width} && window.innerHeight === ${height}`)
      await sleep(150)
      const problems = await js(`(${paneProblems.toString()})(${width === DEFAULT_SIZE[0]})`)
      for (const problem of problems) failures.push(`${what} at ${width}x${height}: ${problem}`)
      console.log(`  ${problems.length ? 'FAIL' : 'ok  '}  ${what}, nothing hidden or covered, at ${width}x${height}`)
    }
    window.setContentSize(...DEFAULT_SIZE)
    await sleep(80)
  }
  await js(`(() => { const box = document.getElementById('start-muted'); box.checked = true; box.dispatchEvent(new Event('change')); return true })()`)
  // macOS: call audio refused by macOS, so its guidance (Open System Settings, Check again) is up
  // as well. Only where macOS records call audio itself: the macOS app run on another system has
  // no such path, and a half-made one would measure a state no Mac can be in.
  const macGuidance = await js(`(() => {
    if (typeof renderNativeAudioState !== 'function') return false
    localStorage.setItem('fn_system_audio_pref', 'auto')
    if (systemAudioChoice().path !== 'native') { localStorage.setItem('fn_system_audio_pref', 'blackhole'); return false }
    if (typeof renderSystemAudioFields === 'function') renderSystemAudioFields()
    renderNativeAudioState('denied')
    return true
  })()`)
  if (!macGuidance) console.log('  ..  no macOS call-audio guidance on this system: measured on a Mac (CI)')
  // Getting ready for the next call: the last recording's summary has been read and put away
  // (it is about that recording), the device check says what to do about call audio.
  await js(`(() => { if (typeof setCaptureNote === 'function') setCaptureNote(null); showStopNote(''); setStatus('Saved on this device. Play or upload it from Recordings.', 'ok'); return true })()`)
  await fullest('before Start, muted, call audio refused')
  await js(`localStorage.setItem('fn_system_audio_pref', 'blackhole'); typeof renderSystemAudioFields === 'function' && renderSystemAudioFields(); true`)
  await click('start-btn')
  await until('the muted recording', `rec && rec.mic && rec.mute.muted() && document.body.classList.contains('is-recording')`)
  // A warning about call audio, and (macOS) live captions with more lines than fit, scrolled up
  // so that Latest shows.
  await js(`(() => {
    typeof setCaptureNote === 'function'
      ? setCaptureNote({ level: 'error', text: 'macOS is not giving ForgeNotes the call audio. To fix it, stop this recording, then open System Settings and turn on ForgeNotes Recorder.' })
      : setStatus('System audio was unavailable (NotAllowedError: refused). Recording the microphone only.', 'warn')
    const panel = document.getElementById('live-panel')
    if (panel) {
      panel.classList.remove('hidden')
      document.getElementById('live-text').textContent = Array.from({ length: 14 }, (_, i) => 'Caption line ' + (i + 1) + ' with a few words of what was said.').join(' ')
      document.getElementById('live-latest').classList.remove('hidden')
    }
    return true
  })()`)
  await fullest('recording, muted, call audio refused, captions on')
  await click('stop-btn')
  await until('the fullest recording to be saved', `!rec && !document.body.classList.contains('is-recording')`)
  await js(`(() => { const box = document.getElementById('start-muted'); box.checked = false; box.dispatchEvent(new Event('change')); return true })()`)

  assert.deepEqual(failures, [], `layout problems:\n  ${failures.join('\n  ')}`)
  console.log(`Layout test passed: ${checked} measurements, nothing wraps, spills, scrolls sideways or wears a badge.`)
  finish(0)
}).catch((error) => {
  console.error(error && error.message ? error.message : error)
  finish(1)
})
