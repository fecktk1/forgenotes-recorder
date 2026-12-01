// Meeting reminders from the calendar: which meeting, when, and whether recording starts by
// itself (calendar-schedule.js).
//
//   node --test scripts/test-calendar-schedule.cjs
//
// Every case is a moment and a list of events as forgenotes_upcoming_events returns them.
const test = require('node:test')
const assert = require('node:assert/strict')
const S = require('../calendar-schedule.js')

const MIN = 60 * 1000
const T0 = Date.parse('2026-12-01T15:00:00Z') // the meeting's start in most cases

function raw(overrides = {}) {
  return {
    id: 'e1',
    event_ref: 'google:abc',
    provider: 'google',
    title: 'Weekly sync',
    starts_at: new Date(T0).toISOString(),
    ends_at: new Date(T0 + 30 * MIN).toISOString(),
    all_day: false,
    response: 'accepted',
    is_organizer: false,
    other_attendees: 3,
    conference_host: 'meet.google.com',
    recorded_session_id: null,
    ...overrides,
  }
}

const REMIND = { remind: true, autoStart: false }
const AUTO = { remind: true, autoStart: true }

function at(now, list, more = {}) {
  return S.decide({ events: S.normalizeEvents(list), now, settings: REMIND, signedIn: true, recording: false, handled: {}, ...more })
}

test('a meeting with other people is reminded about one minute before it starts', () => {
  const early = at(T0 - 2 * MIN, [raw()])
  assert.equal(early.action, null)
  assert.equal(early.nextAt, T0 - MIN, 'looks again exactly when the reminder is due')
  const due = at(T0 - MIN, [raw()])
  assert.equal(due.action.type, 'remind')
  assert.equal(due.action.event.title, 'Weekly sync')
  assert.deepEqual(due.handle, [due.action.event.key])
})

test('a reminder is still shown a few minutes late, and not once that has passed', () => {
  assert.equal(at(T0 + 4 * MIN, [raw()]).action.type, 'remind', 'the Mac woke just after the start')
  assert.equal(at(T0 + 5 * MIN, [raw()]).action, null)
  assert.equal(at(T0 + 40 * MIN, [raw()]).action, null, 'over')
})

test('declined meetings are never reminded about or started', () => {
  for (const event of [raw({ response: 'declined' }), raw({ declined: true, response: 'accepted' })]) {
    assert.equal(at(T0 - MIN, [event]).action, null)
    assert.equal(at(T0, [event], { settings: AUTO }).action, null)
    assert.equal(S.mayStartByItself(S.normalizeEvent(event)), false)
  }
})

test('all-day events are left out', () => {
  const event = raw({ all_day: true, start_date: '2026-12-01', starts_at: '2026-12-01T06:00:00Z', ends_at: '2026-12-02T06:00:00Z' })
  for (const now of [Date.parse('2026-12-01T05:59:00Z'), Date.parse('2026-12-01T06:00:00Z'), T0]) {
    assert.equal(at(now, [event]).action, null)
    assert.equal(at(now, [event], { settings: AUTO }).action, null)
  }
  assert.deepEqual(S.upcoming(S.normalizeEvents([event]), T0), [])
})

test('an event with nobody else invited is not a meeting', () => {
  assert.equal(at(T0 - MIN, [raw({ other_attendees: 0 })]).action, null)
  assert.equal(at(T0, [raw({ other_attendees: 0 })], { settings: AUTO }).action, null)
  assert.equal(at(T0 - MIN, [raw({ other_attendees: null })]).action, null)
})

test('a meeting already recorded (on another device) is not reminded about', () => {
  assert.equal(at(T0 - MIN, [raw({ recorded_session_id: 'f2a9c3c8-1d7e-4b9e-9a51-3c1b2d4e5f60' })]).action, null)
})

test('a meeting already reminded about is not reminded about again', () => {
  const first = at(T0 - MIN, [raw()])
  const handled = S.remember({}, first.handle, T0 - MIN)
  for (const now of [T0 - 30 * 1000, T0, T0 + 2 * MIN]) assert.equal(at(now, [raw()], { handled }).action, null)
})

test('nothing happens while a recording is running, and the reminder comes once it stops', () => {
  const busy = at(T0 - MIN, [raw()], { recording: true })
  assert.equal(busy.action, null)
  assert.deepEqual(busy.handle, [], 'not marked as reminded: it was never shown')
  assert.equal(at(T0, [raw()], { recording: true, settings: AUTO }).action, null, 'no second recording on top of one')
  assert.equal(at(T0 + MIN, [raw()]).action.type, 'remind', 'the recording stopped soon after the start')
})

test('overlapping meetings bring one notification, and a later one waits for its own time', () => {
  const a = raw({ id: 'a', event_ref: 'google:a', title: 'Team call', other_attendees: 2 })
  const b = raw({ id: 'b', event_ref: 'microsoft:b', title: 'Customer call', other_attendees: 5 })
  const c = raw({ id: 'c', event_ref: 'google:c', title: 'Later call', starts_at: new Date(T0 + 15 * MIN).toISOString(), ends_at: new Date(T0 + 45 * MIN).toISOString() })
  const now = at(T0 - MIN, [a, b, c])
  assert.equal(now.action.event.title, 'Customer call', 'same start: the one with more people')
  assert.equal(now.handle.length, 2, 'both meetings starting now count as handled')
  assert.equal(now.nextAt, T0 + 14 * MIN)
  const handled = S.remember({}, now.handle, T0 - MIN)
  assert.equal(at(T0 + 14 * MIN, [a, b, c], { handled }).action.event.title, 'Later call')
  assert.equal(at(T0 + 14 * MIN, [a, b, c], { handled, recording: true }).action, null, 'not while the first is being recorded')
})

test('a clock moving backwards brings no second reminder', () => {
  const first = at(T0 - MIN, [raw()])
  const handled = S.remember({}, first.handle, T0 - MIN)
  // The clock is set back ten minutes, then runs up to the start again.
  for (const now of [T0 - 10 * MIN, T0 - 2 * MIN, T0 - MIN, T0]) {
    const answer = at(now, [raw()], { handled })
    assert.equal(answer.action, null)
    assert.equal(answer.nextAt, null, 'nothing to wait for')
  }
  // What was remembered is kept, however far back the clock went.
  assert.deepEqual(Object.keys(S.remember(handled, [], T0 - 3 * 60 * MIN)), Object.keys(handled))
})

test('a meeting edited after its reminder: moved is reminded again, renamed is not', () => {
  const first = at(T0 - MIN, [raw()])
  const handled = S.remember({}, first.handle, T0 - MIN)
  assert.equal(at(T0 - 30 * 1000, [raw({ title: 'Weekly sync (moved room)' })], { handled }).action, null, 'renamed')
  const moved = raw({ starts_at: new Date(T0 + 30 * MIN).toISOString(), ends_at: new Date(T0 + 60 * MIN).toISOString() })
  const before = at(T0, [moved], { handled })
  assert.equal(before.action, null)
  assert.equal(before.nextAt, T0 + 29 * MIN)
  assert.equal(at(T0 + 29 * MIN, [moved], { handled }).action.type, 'remind', 'moved half an hour later')
  assert.equal(at(T0 - MIN, [raw({ response: 'declined' })], { handled: {} }).action, null, 'declined since')
})

test('signed out, or with reminders off, nothing happens', () => {
  for (const more of [{ signedIn: false }, { signedIn: false, settings: AUTO }, { settings: { remind: false, autoStart: true } }]) {
    for (const now of [T0 - MIN, T0, T0 + MIN]) {
      const answer = at(now, [raw()], more)
      assert.equal(answer.action, null)
      assert.deepEqual(answer.handle, [])
      assert.equal(answer.nextAt, null)
    }
  }
})

test('recording by itself: at the start, for a meeting the person is going to', () => {
  const before = at(T0 - MIN, [raw()], { settings: AUTO })
  assert.equal(before.action, null, 'no reminder first')
  assert.equal(before.nextAt, T0)
  const start = at(T0, [raw()], { settings: AUTO })
  assert.equal(start.action.type, 'start')
  assert.equal(at(T0, [raw({ response: null, is_organizer: true })], { settings: AUTO }).action.type, 'start', 'the organizer')
  assert.equal(at(T0, [raw({ response: 'organizer' })], { settings: AUTO }).action.type, 'start')
})

test('recording by itself: not answered or maybe gets a reminder instead', () => {
  for (const response of ['tentative', 'needs_action', null]) {
    assert.equal(at(T0 - MIN, [raw({ response })], { settings: AUTO }).action.type, 'remind', String(response))
    assert.equal(S.mayStartByItself(S.normalizeEvent(raw({ response }))), false)
  }
})

test('recording by itself: missed the start (asleep), a reminder instead, then nothing', () => {
  assert.equal(at(T0 + MIN, [raw()], { settings: AUTO }).action.type, 'start')
  assert.equal(at(T0 + 3 * MIN, [raw()], { settings: AUTO }).action.type, 'remind')
  assert.equal(at(T0 + 6 * MIN, [raw()], { settings: AUTO }).action, null)
})

test('recording by itself beats a reminder when meetings overlap', () => {
  const going = raw({ id: 'a', event_ref: 'google:a', title: 'Accepted', other_attendees: 1 })
  const maybe = raw({ id: 'b', event_ref: 'google:b', title: 'Maybe', response: 'tentative', other_attendees: 9, starts_at: new Date(T0 - MIN).toISOString() })
  const answer = at(T0, [going, maybe], { settings: AUTO })
  assert.equal(answer.action.type, 'start')
  assert.equal(answer.action.event.title, 'Accepted')
  assert.equal(answer.handle.length, 2)
})

test('remembered reminders are forgotten a day after their meeting', () => {
  const key = S.normalizeEvent(raw()).key
  const handled = S.remember({}, [key], T0 - MIN)
  assert.ok(S.remember(handled, [], T0 + 23 * 60 * MIN)[key])
  assert.equal(S.remember(handled, [], T0 + 25 * 60 * MIN)[key], undefined)
})

test('events are read defensively', () => {
  assert.deepEqual(S.normalizeEvents(null), [])
  assert.deepEqual(S.normalizeEvents([null, 1, {}, { event_ref: 'x', starts_at: 'not a date' }]), [])
  const event = S.normalizeEvent(raw({ title: '  Line\none\u0007 ', ends_at: null }))
  assert.equal(event.title, 'Line one')
  assert.equal(event.endsAt, T0 + 30 * MIN, 'no end: half an hour')
  assert.equal(S.titleOf(S.normalizeEvent(raw({ title: '' }))), 'Your meeting')
  const twice = S.normalizeEvents([raw(), raw({ id: 'copy' })])
  assert.equal(twice.length, 1, 'the same event at the same time is listed once')
})

test('the popover lists the next few meetings that are not over', () => {
  const list = [
    raw({ id: 'p', event_ref: 'google:past', title: 'Over', starts_at: new Date(T0 - 60 * MIN).toISOString(), ends_at: new Date(T0 - 30 * MIN).toISOString() }),
    raw({ id: 'n', event_ref: 'google:now', title: 'Now', starts_at: new Date(T0 - 10 * MIN).toISOString(), ends_at: new Date(T0 + 20 * MIN).toISOString() }),
    raw({ id: 's', event_ref: 'google:solo', title: 'Focus', other_attendees: 0 }),
    raw({ id: 'd', event_ref: 'google:declined', title: 'Declined', response: 'declined' }),
    raw({ id: 'a', event_ref: 'google:a', title: 'Next' }),
    raw({ id: 'b', event_ref: 'google:b', title: 'After', starts_at: new Date(T0 + 60 * MIN).toISOString(), ends_at: new Date(T0 + 90 * MIN).toISOString() }),
    raw({ id: 'c', event_ref: 'google:c', title: 'Later', starts_at: new Date(T0 + 120 * MIN).toISOString(), ends_at: new Date(T0 + 150 * MIN).toISOString() }),
  ]
  const rows = S.upcoming(S.normalizeEvents(list), T0 - 5 * MIN)
  assert.deepEqual(rows.map((r) => [r.title, r.now]), [['Now', true], ['Next', false], ['After', false]])
  assert.match(rows[1].key, /^google:a@\d+$/)
})

test('the meeting link names the Source field where there is one', () => {
  assert.equal(S.sourceFor('us02web.zoom.us'), 'zoom')
  assert.equal(S.sourceFor('zoom.us'), 'zoom')
  assert.equal(S.sourceFor('meet.google.com'), 'google_meet')
  assert.equal(S.sourceFor('teams.microsoft.com'), '')
  assert.equal(S.sourceFor('notzoom.us.example.com'), '')
  assert.equal(S.sourceFor(null), '')
})

test('settings: reminders on and recording by itself off unless chosen', () => {
  assert.deepEqual(S.normalizeSettings(null), { remind: true, autoStart: false })
  assert.deepEqual(S.normalizeSettings({ remind: false }), { remind: false, autoStart: false })
  assert.deepEqual(S.normalizeSettings({ autoStart: 'yes' }), { remind: true, autoStart: false })
  assert.deepEqual(S.normalizeSettings({ autoStart: true }), { remind: true, autoStart: true })
})

test('the scheduling module stays free of Electron', () => {
  const source = require('node:fs').readFileSync(require.resolve('../calendar-schedule.js'), 'utf8')
  assert.doesNotMatch(source, /require\(['"]electron['"]\)/)
  // The main-process side: calendar-reminders.js in the macOS app, calendar-service.js on Windows.
  const fs = require('node:fs')
  const path = require('node:path')
  const controllers = ['calendar-reminders.js', 'calendar-service.js'].map((name) => path.join(__dirname, '..', name)).filter((file) => fs.existsSync(file))
  assert.ok(controllers.length > 0, 'a main-process controller exists')
  for (const file of controllers) assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /require\(['"]electron['"]\)/)
})
