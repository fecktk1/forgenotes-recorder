// Calendar prompt to record, the main-process plumbing (calendar-service.js) with Electron
// replaced by fakes: what is asked of the server, which notifications appear, what their
// buttons ask of the recorder page, and that nothing happens while signed out.
//
//   node --test scripts/test-calendar-service.cjs
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const { createCalendarService, reminderText, startedText, startFailedText } = require('../calendar-service.js')

const MIN = 60 * 1000
const T0 = Date.parse('2026-12-01T15:00:00Z')
const USER = '00000000-0000-4000-8000-0000000000aa'
const USER_B = '00000000-0000-4000-8000-0000000000bb'
const FRAME = { parent: null, url: 'file:///app/renderer/index.html' }

function row(over = {}) {
  return {
    id: 'a7d1c9a2-0000-4000-8000-000000000001',
    event_ref: 'google:abc123',
    title: 'Weekly sync',
    starts_at: new Date(T0).toISOString(),
    ends_at: new Date(T0 + 30 * MIN).toISOString(),
    all_day: false,
    is_organizer: false,
    response: 'accepted',
    conference_host: 'zoom.us',
    other_attendees: 2,
    ...over,
  }
}

function harness(t, { rows = [row()], status = 200, settings, start = T0 - 10 * MIN, dir: existing, user = USER } = {}) {
  const dir = existing || fs.mkdtempSync(path.join(os.tmpdir(), 'forgenotes-calendar-test-'))
  if (!existing) t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  if (settings) {
    fs.mkdirSync(path.join(dir, 'calendar'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'calendar', `${user}.json`), JSON.stringify(settings))
  }
  const clock = { now: start }
  const ipcMain = new EventEmitter()
  const handlers = {}
  const sent = []
  const logs = []
  const requests = []
  const shown = []
  let recording = false
  let mainShown = 0
  class FakeNotification extends EventEmitter {
    static isSupported() { return true }
    constructor(options) { super(); this.options = options; this.closed = false }
    show() { shown.push(this) }
    close() { this.closed = true; this.emit('close') }
  }
  const window = { isDestroyed: () => false, webContents: { send: (channel, payload) => sent.push({ channel, payload }) } }
  const reply = { status, rows }
  const service = createCalendarService({
    ipcMain,
    Notification: FakeNotification,
    handle: (channel, fn) => { handlers[channel] = fn },
    isRecorderFrame: (frame) => frame === FRAME,
    getMainWindow: () => window,
    showMain: () => { mainShown += 1 },
    isRecording: () => recording,
    loadConfig: async () => ({ supabaseUrl: 'https://project.example.test/', supabaseAnonKey: 'sb_publishable_test' }),
    dataDir: dir,
    log: (line) => logs.push(line),
    now: () => clock.now,
    fetch: async (url, init) => {
      requests.push({ url, init })
      if (reply.status === 0) throw new Error('offline')
      return { ok: reply.status >= 200 && reply.status < 300, status: reply.status, json: async () => reply.rows }
    },
  })
  t.after(() => service.stop())
  const fromPage = (channel, payload) => ipcMain.emit(channel, { senderFrame: FRAME }, payload)
  return {
    dir,
    ipcMain,
    service,
    clock,
    reply,
    sent,
    logs,
    requests,
    shown,
    handlers,
    fromPage,
    setRecording: (value) => { recording = value; fromPage('shell:state', { recording: value }) },
    mainShown: () => mainShown,
    commands: () => sent.filter((s) => s.channel === 'shell:command').map((s) => s.payload),
    signIn: async (expiresIn = 3600 * 1000, userId = USER) => {
      fromPage('calendar:auth', { userId, accessToken: 'access-token-value', expiresAt: clock.now + expiresIn })
      await service.refresh()
    },
  }
}

test('signed out: nothing is asked of the server and nothing is shown', async (t) => {
  const h = harness(t)
  await h.service.refresh()
  h.clock.now = T0 - 30 * 1000
  h.service.tick()
  assert.equal(h.requests.length, 0)
  assert.equal(h.shown.length, 0)
  // Another page cannot sign the calendar in.
  h.ipcMain.emit('calendar:auth', { senderFrame: { parent: null, url: 'https://evil.example' } }, { userId: USER, accessToken: 'x', expiresAt: T0 })
  await h.service.refresh()
  assert.equal(h.requests.length, 0)
})

test('signed in: the upcoming meetings are read as the person, from the RPC', async (t) => {
  const h = harness(t)
  await h.signIn()
  assert.equal(h.requests.length, 1)
  const { url, init } = h.requests[0]
  assert.equal(url, 'https://project.example.test/rest/v1/rpc/forgenotes_upcoming_events')
  assert.equal(init.method, 'POST')
  assert.equal(init.headers.apikey, 'sb_publishable_test')
  assert.equal(init.headers.Authorization, 'Bearer access-token-value')
  assert.deepEqual(JSON.parse(init.body), { p_window: '24 hours' })
  assert.equal(h.service.state().events.length, 1)
  // The window is shown the meeting, with Record.
  const list = h.sent.filter((s) => s.channel === 'calendar:upcoming').pop().payload
  assert.deepEqual(list.map((x) => [x.title, x.when]), [['Weekly sync', 'In 10 min']])
  assert.ok(!h.logs.some((line) => line.includes('access-token-value')), 'the token is never logged')
})

test('a reminder a minute before; Record brings the window forward and starts an Online call recording', async (t) => {
  const h = harness(t)
  await h.signIn()
  h.clock.now = T0 - 61 * 1000
  h.service.tick()
  assert.equal(h.shown.length, 0)
  h.clock.now = T0 - 55 * 1000
  h.service.tick()
  assert.equal(h.shown.length, 1)
  const note = h.shown[0]
  assert.equal(note.options.title, 'Weekly sync is starting. Record?')
  assert.deepEqual(note.options.actions, [{ type: 'button', text: 'Record' }])
  h.service.tick()
  assert.equal(h.shown.length, 1, 'asked once')

  note.emit('action', { actionIndex: 0 })
  assert.equal(h.mainShown(), 1)
  const command = h.commands().pop()
  assert.deepEqual(command, { type: 'calendar-record', key: `google:abc123@${T0}`, title: 'Weekly sync', source: 'zoom' })
  h.fromPage('calendar:result', { key: command.key, ok: true })
  h.setRecording(true)
  assert.equal(h.shown.length, 1, 'no "Recording started" for a recording the person started')
})

test('clicking the reminder itself opens the window with the title ready, without recording', async (t) => {
  const h = harness(t)
  await h.signIn()
  h.clock.now = T0 - 50 * 1000
  h.service.tick()
  h.shown[0].emit('click')
  assert.equal(h.mainShown(), 1)
  assert.deepEqual(h.commands().pop(), { type: 'calendar-open', title: 'Weekly sync', source: 'zoom' })
})

test('no reminder while a recording runs, and Record on an old reminder does not start a second one', async (t) => {
  const h = harness(t)
  await h.signIn()
  h.setRecording(true)
  h.clock.now = T0 - 30 * 1000
  h.service.tick()
  assert.equal(h.shown.length, 0)
  h.setRecording(false)
  h.service.tick()
  assert.equal(h.shown.length, 1)
  h.setRecording(true)
  h.shown[0].emit('action', { actionIndex: 0 })
  assert.equal(h.commands().filter((c) => c.type === 'calendar-record').length, 0)
  assert.equal(h.mainShown(), 1, 'only the window')
})

test('auto-start: recording at the start without a click, a notification with Stop, gone when it stops', async (t) => {
  const h = harness(t, { settings: { remind: true, autoStart: true } })
  await h.signIn()
  h.clock.now = T0 - 30 * 1000
  h.service.tick()
  assert.equal(h.shown.length, 0, 'no reminder for a meeting that will record by itself')
  h.clock.now = T0 + 3 * 1000
  h.service.tick()
  const command = h.commands().pop()
  assert.equal(command.type, 'calendar-record')
  assert.equal(h.mainShown(), 0, 'the window is not pushed in front of the call')
  h.fromPage('calendar:result', { key: command.key, ok: true })
  h.setRecording(true)
  assert.equal(h.shown.length, 1)
  const started = h.shown[0]
  assert.equal(started.options.title, 'Recording started')
  assert.equal(started.options.body, 'Weekly sync began, so ForgeNotes started recording on this computer.')
  assert.deepEqual(started.options.actions, [{ type: 'button', text: 'Stop' }])
  started.emit('action', { actionIndex: 0 })
  assert.deepEqual(h.commands().pop(), { type: 'stop' })
  h.setRecording(false)
  assert.equal(started.closed, true)
})

test('auto-start: Stop on the notification never stops a different, later recording', async (t) => {
  const h = harness(t, { settings: { remind: true, autoStart: true } })
  await h.signIn()
  h.clock.now = T0 + 1000
  h.service.tick()
  const command = h.commands().pop()
  h.fromPage('calendar:result', { key: command.key, ok: true })
  h.setRecording(true)
  const started = h.shown[0]
  h.setRecording(false) // stopped from the window
  h.setRecording(true) // and a new one started by hand
  started.emit('action', { actionIndex: 0 })
  assert.equal(h.commands().filter((c) => c.type === 'stop').length, 0)
})

test('auto-start that fails says so; a declined meeting is never recorded', async (t) => {
  const h = harness(t, { settings: { remind: true, autoStart: true }, rows: [row(), row({ event_ref: 'google:no', response: 'declined', is_organizer: true, starts_at: new Date(T0 + 40 * MIN).toISOString(), ends_at: new Date(T0 + 70 * MIN).toISOString() })] })
  await h.signIn()
  h.clock.now = T0 + 1000
  h.service.tick()
  const command = h.commands().pop()
  h.fromPage('calendar:result', { key: command.key, ok: false, reason: 'failed' })
  assert.equal(h.shown.pop().options.title, 'Recording did not start')
  h.clock.now = T0 + 40 * MIN + 1000
  h.service.tick()
  assert.equal(h.commands().filter((c) => c.type === 'calendar-record').length, 1)
})

test('signing out drops the calendar: no auto-start afterwards', async (t) => {
  const h = harness(t, { settings: { remind: true, autoStart: true } })
  await h.signIn()
  h.fromPage('calendar:auth', null)
  assert.equal(h.service.state().events.length, 0)
  assert.deepEqual(h.sent.filter((s) => s.channel === 'calendar:upcoming').pop().payload, [])
  h.clock.now = T0 + 1000
  h.service.tick()
  assert.equal(h.commands().length, 0)
  assert.equal(h.shown.length, 0)
})

test('reminders off in Settings: nothing is fetched or shown, and turning them on again fetches', async (t) => {
  const h = harness(t)
  // Signed out: returns safe defaults and ignores writes.
  assert.deepEqual(h.handlers['calendar:settings'](null), { remind: true, autoStart: false })
  assert.deepEqual(h.handlers['calendar:settings'](null, { remind: false, autoStart: true }), { remind: true, autoStart: false })
  await h.signIn()
  assert.equal(h.requests.length, 1)
  h.handlers['calendar:settings'](null, { remind: false })
  h.clock.now = T0 - 30 * 1000
  h.service.tick()
  assert.equal(h.shown.length, 0)
  assert.deepEqual(h.handlers['calendar:settings'](null, { remind: true, autoStart: true }), { remind: true, autoStart: true })
  await h.service.refresh()
  assert.ok(h.requests.length >= 2)
})

test('F-23: calendar autoStart and legacy unscoped calendar.json are strictly isolated per user ID', async (t) => {
  const h = harness(t)
  // Plant legacy unscoped calendar.json with autoStart enabled.
  fs.writeFileSync(path.join(h.dir, 'calendar.json'), JSON.stringify({ remind: true, autoStart: true }))

  // User A signs in: legacy unscoped autoStart must NOT leak.
  await h.signIn(3600 * 1000, USER)
  assert.deepEqual(h.handlers['calendar:settings'](null), { remind: true, autoStart: false })

  // User A enables autoStart.
  assert.deepEqual(h.handlers['calendar:settings'](null, { autoStart: true }), { remind: true, autoStart: true })

  // User A signs out -> safe defaults restored.
  h.fromPage('calendar:auth', null)
  assert.deepEqual(h.handlers['calendar:settings'](null), { remind: true, autoStart: false })

  // User B signs in -> does NOT inherit User A's autoStart or legacy calendar.json.
  await h.signIn(3600 * 1000, USER_B)
  assert.deepEqual(h.handlers['calendar:settings'](null), { remind: true, autoStart: false })
  h.clock.now = T0 + 1000
  h.service.tick()
  assert.equal(h.commands().filter((c) => c.type === 'calendar-record').length, 0, 'User B must not auto-start recording')

  // User A signs back in -> retains User A's own setting.
  await h.signIn(3600 * 1000, USER)
  assert.deepEqual(h.handlers['calendar:settings'](null), { remind: true, autoStart: true })
})

test('no calendar (not Pro, or none connected): an empty answer, no noise', async (t) => {
  const h = harness(t, { rows: [] })
  await h.signIn()
  h.clock.now = T0
  h.service.tick()
  assert.equal(h.shown.length, 0)
  assert.deepEqual(h.logs, [])
})

test('errors are logged once per run of failures and back off', async (t) => {
  const h = harness(t)
  h.reply.status = 0
  await h.signIn()
  await h.service.refresh()
  await h.service.refresh()
  assert.equal(h.service.state().failures, 3)
  assert.equal(h.logs.filter((line) => /could not be loaded/.test(line)).length, 1)
  h.reply.status = 200
  await h.service.refresh()
  assert.equal(h.service.state().failures, 0)
  assert.equal(h.logs.filter((line) => /load again/.test(line)).length, 1)
})

test('a token about to expire is renewed by the page before the request', async (t) => {
  const h = harness(t)
  h.fromPage('calendar:auth', { userId: USER, accessToken: 'old-token', expiresAt: h.clock.now + 30 * 1000 })
  const asked = h.service.refresh()
  await new Promise((resolve) => setImmediate(resolve))
  assert.ok(h.sent.some((s) => s.channel === 'calendar:need-token'))
  h.fromPage('calendar:auth', { userId: USER, accessToken: 'new-token', expiresAt: h.clock.now + 3600 * 1000 })
  await asked
  assert.equal(h.requests.pop().init.headers.Authorization, 'Bearer new-token')
})

test('handled meetings are kept on disk, so a restart does not ask again', async (t) => {
  const h = harness(t)
  await h.signIn()
  h.clock.now = T0 - 30 * 1000
  h.service.tick()
  assert.equal(h.shown.length, 1)
  assert.ok(h.service.state().handled[`google:abc123@${T0}`] !== undefined)
  h.service.stop()

  const again = harness(t, { dir: h.dir, start: T0 - 20 * 1000 })
  await again.signIn()
  again.service.tick()
  assert.equal(again.shown.length, 0)
})

test('the tray popover lists the next meetings, and its Record starts one without pulling the window forward', async (t) => {
  const h = harness(t)
  await h.signIn()
  const list = h.service.upcoming()
  assert.deepEqual(list, [{ key: `google:abc123@${T0}`, title: 'Weekly sync', at: new Date(T0).toISOString(), now: false }])
  assert.equal(h.service.recordFromList(list[0].key), true)
  assert.equal(h.mainShown(), 0)
  assert.deepEqual(h.commands().pop(), { type: 'calendar-record', key: list[0].key, title: 'Weekly sync', source: 'zoom' })
  h.fromPage('calendar:result', { key: list[0].key, ok: true })
  h.setRecording(true)
  // Asked once: no reminder for it afterwards.
  h.setRecording(false)
  h.clock.now = T0 - 30 * 1000
  h.service.tick()
  assert.equal(h.shown.length, 0)
  // Signed out, the popover has nothing.
  h.fromPage('calendar:auth', null)
  assert.deepEqual(h.service.upcoming(), [])
})

test('a meeting already recorded on another device is not offered', async (t) => {
  const h = harness(t, { rows: [row({ recorded_session_id: 'b6d1c9a2-0000-4000-8000-000000000009' })] })
  await h.signIn()
  h.clock.now = T0 - 30 * 1000
  h.service.tick()
  assert.equal(h.shown.length, 0)
  assert.deepEqual(h.service.upcoming(), [])
})

test('the words: plain, never that ForgeNotes joins anything, no em dashes', () => {
  const event = { title: 'Weekly sync', startsAt: T0 }
  assert.equal(reminderText(event, T0 - 30 * 1000).title, 'Weekly sync is starting. Record?')
  assert.equal(reminderText(event, T0 + 30 * 1000).title, 'Weekly sync has started. Record?')
  assert.equal(reminderText({ title: '', startsAt: T0 }, T0 - 1).title, 'Your meeting is starting. Record?')
  for (const text of [reminderText(event, T0), startedText(event), startFailedText(event)]) {
    const all = Object.values(text).join(' ')
    assert.doesNotMatch(all, /join/i)
    assert.doesNotMatch(all, /\u2014/)
  }
})
