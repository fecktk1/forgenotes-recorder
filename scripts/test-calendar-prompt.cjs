// Calendar prompt to record (calendar-prompt.js): which meeting is reminded about, when, only
// once, and when recording starts by itself.
//
//   node --test scripts/test-calendar-prompt.cjs
const test = require('node:test')
const assert = require('node:assert/strict')
const cal = require('../calendar-prompt.js')

const MIN = 60 * 1000
const T0 = Date.parse('2026-12-01T15:00:00Z') // the meeting's start in most tests

// A row as forgenotes_upcoming_events returns it.
function row(over = {}) {
  return {
    id: 'a7d1c9a2-0000-4000-8000-000000000001',
    event_ref: 'google:abc123',
    provider: 'google',
    title: 'Weekly sync',
    starts_at: new Date(T0).toISOString(),
    ends_at: new Date(T0 + 30 * MIN).toISOString(),
    all_day: false,
    start_date: null,
    end_date: null,
    organizer_email: 'boss@example.com',
    is_organizer: false,
    response: 'accepted',
    conference_host: 'meet.google.com',
    other_attendees: 2,
    attendees: [],
    recorded_session_id: null,
    ...over,
  }
}

const ON = { remind: true, autoStart: false }
const AUTO = { remind: true, autoStart: true }

function decideAt(now, rows, extra = {}) {
  return cal.decide({ now, events: cal.normalizeEvents(rows), signedIn: true, recording: false, settings: ON, handled: new Map(), ...extra })
}

test('settings: reminders on and auto-start off unless chosen', () => {
  assert.deepEqual(cal.normalizeSettings(null), { remind: true, autoStart: false })
  assert.deepEqual(cal.normalizeSettings({ remind: false }), { remind: false, autoStart: false })
  assert.deepEqual(cal.normalizeSettings({ autoStart: 'yes' }), { remind: true, autoStart: false })
  assert.deepEqual(cal.normalizeSettings({ autoStart: true }), { remind: true, autoStart: true })
})

test('rows are cleaned: bad times dropped, titles tidied, duplicates kept once, sorted', () => {
  const events = cal.normalizeEvents([
    row({ event_ref: 'google:late', starts_at: new Date(T0 + 60 * MIN).toISOString(), ends_at: new Date(T0 + 90 * MIN).toISOString(), title: '  Later\n\tmeeting ' }),
    row(),
    row(), // the same event on a second calendar
    row({ event_ref: 'google:bad', starts_at: 'not a date' }),
    row({ event_ref: 'google:backwards', ends_at: new Date(T0 - MIN).toISOString() }),
    null,
    'nonsense',
  ])
  assert.deepEqual(events.map((e) => e.ref), ['google:abc123', 'google:late'])
  assert.equal(events[1].title, 'Later meeting')
  assert.equal(events[0].source, 'google_meet')
  assert.deepEqual(cal.normalizeEvents(null), [])
  assert.deepEqual(cal.normalizeEvents({ rows: [] }), [])
})

test('a reminder comes a minute before the start, and not earlier', () => {
  assert.equal(decideAt(T0 - 61 * 1000, [row()]).action, null)
  const d = decideAt(T0 - 60 * 1000, [row()])
  assert.equal(d.action, 'remind')
  assert.equal(d.event.title, 'Weekly sync')
  assert.equal(d.key, `google:abc123@${T0}`)
  assert.deepEqual(d.covered, [d.key])
  // Still in time a little after the start (a tick that came late), but not five minutes in.
  assert.equal(decideAt(T0 + 2 * MIN, [row()]).action, 'remind')
  assert.equal(decideAt(T0 + 5 * MIN, [row()]).action, null)
})

test('declined events are never reminded about or recorded', () => {
  for (const over of [{ response: 'declined' }, { declined: true }, { response: 'DECLINED', is_organizer: true }]) {
    assert.equal(decideAt(T0 - 30 * 1000, [row(over)]).action, null)
    assert.equal(decideAt(T0, [row(over)], { settings: AUTO }).action, null)
    assert.equal(cal.isAutoStartable(cal.normalizeEvent(row(over))), false)
  }
})

test('all-day events are left alone', () => {
  const allDay = row({ all_day: true, starts_at: '2026-12-01T00:00:00Z', ends_at: '2026-12-02T00:00:00Z' })
  for (const now of [Date.parse('2026-11-30T23:59:30Z'), Date.parse('2026-12-01T00:00:00Z'), Date.parse('2026-12-01T00:02:00Z')]) {
    assert.equal(decideAt(now, [allDay]).action, null)
    assert.equal(decideAt(now, [allDay], { settings: AUTO }).action, null)
  }
  assert.deepEqual(cal.upcoming(cal.normalizeEvents([allDay]), Date.parse('2026-12-01T08:00:00Z')), [])
})

test('an event with nobody else invited is not a meeting', () => {
  assert.equal(decideAt(T0 - 30 * 1000, [row({ other_attendees: 0 })]).action, null)
  assert.equal(decideAt(T0, [row({ other_attendees: 0, is_organizer: true })], { settings: AUTO }).action, null)
  // Without a count, the attendees list is counted (not the person, not a room).
  const counted = cal.normalizeEvent(row({ other_attendees: undefined, attendees: [{ email: 'me@x.com', self: true }, { email: 'room@x.com', resource: true }] }))
  assert.equal(counted.otherAttendees, 0)
  assert.equal(cal.normalizeEvent(row({ other_attendees: undefined, attendees: [{ email: 'me@x.com', self: true }, { email: 'you@x.com' }] })).otherAttendees, 1)
})

test('a meeting already reminded about is not reminded about again', () => {
  const events = cal.normalizeEvents([row()])
  const handled = new Map()
  const first = cal.decide({ now: T0 - 50 * 1000, events, signedIn: true, recording: false, settings: ON, handled })
  assert.equal(first.action, 'remind')
  for (const key of first.covered) handled.set(key, events[0].endsAt)
  for (const now of [T0 - 40 * 1000, T0, T0 + MIN, T0 + 4 * MIN]) {
    assert.equal(cal.decide({ now, events, signedIn: true, recording: false, settings: ON, handled }).action, null)
  }
  // Remembered across a restart (the handled list is kept on disk and pruned on load).
  const reloaded = cal.pruneHandled([...handled.entries()], T0 + 2 * MIN)
  assert.equal(cal.decide({ now: T0 + 2 * MIN, events, signedIn: true, recording: false, settings: ON, handled: reloaded }).action, null)
})

test('nothing while a recording runs, and the meeting is still offered once it stops (back to back)', () => {
  const events = cal.normalizeEvents([row()])
  const busy = cal.decide({ now: T0 - 30 * 1000, events, signedIn: true, recording: true, settings: AUTO, handled: new Map() })
  assert.equal(busy.action, null)
  assert.deepEqual(busy.covered, [], 'a skipped meeting is not marked as handled')
  // The previous meeting's recording stopped at the start of this one.
  assert.equal(cal.decide({ now: T0 + 20 * 1000, events, signedIn: true, recording: false, settings: ON, handled: new Map() }).action, 'remind')
  assert.equal(cal.canRecordNow({ event: events[0], now: T0, signedIn: true, recording: true }), false)
})

test('signed out: no reminder and no recording, whatever the settings', () => {
  for (const settings of [ON, AUTO]) {
    for (const now of [T0 - 30 * 1000, T0, T0 + MIN]) {
      assert.equal(cal.decide({ now, events: cal.normalizeEvents([row({ is_organizer: true })]), signedIn: false, recording: false, settings, handled: new Map() }).action, null)
    }
  }
  assert.equal(cal.canRecordNow({ event: cal.normalizeEvent(row()), now: T0, signedIn: false, recording: false }), false)
})

test('reminders off: nothing at all, auto-start included', () => {
  assert.equal(decideAt(T0 - 30 * 1000, [row()], { settings: { remind: false, autoStart: false } }).action, null)
  assert.equal(decideAt(T0, [row()], { settings: { remind: false, autoStart: true } }).action, null)
})

test('auto-start: at the start, for a meeting the person accepted or organizes', () => {
  // No reminder a minute before: the recording starts at the start instead.
  assert.equal(decideAt(T0 - 30 * 1000, [row()], { settings: AUTO }).action, null)
  const d = decideAt(T0, [row()], { settings: AUTO })
  assert.equal(d.action, 'auto-start')
  assert.equal(d.event.title, 'Weekly sync')
  assert.equal(decideAt(T0 + 10 * 1000, [row({ response: 'organizer' })], { settings: AUTO }).action, 'auto-start')
  assert.equal(decideAt(T0 + 10 * 1000, [row({ response: null, is_organizer: true })], { settings: AUTO }).action, 'auto-start')
  // Not when the computer wakes up long after the start.
  assert.equal(decideAt(T0 + 20 * MIN, [row()], { settings: AUTO }).action, null)
})

test('auto-start never records an invitation that was not accepted: those get the reminder', () => {
  for (const response of ['tentative', 'needs_action', null]) {
    assert.equal(decideAt(T0 - 30 * 1000, [row({ response })], { settings: AUTO }).action, 'remind', `${response}`)
    assert.equal(decideAt(T0 + 10 * 1000, [row({ response })], { settings: AUTO }).action, 'remind', `${response}`)
  }
})

test('overlapping meetings due at once get one reminder, for the one that starts first', () => {
  const a = row({ event_ref: 'google:a', title: 'Team call', starts_at: new Date(T0).toISOString(), ends_at: new Date(T0 + 60 * MIN).toISOString() })
  const b = row({ event_ref: 'google:b', title: 'Client call', starts_at: new Date(T0 + 30 * 1000).toISOString(), ends_at: new Date(T0 + 30 * MIN).toISOString() })
  const events = cal.normalizeEvents([b, a])
  const handled = new Map()
  const d = cal.decide({ now: T0 - 25 * 1000, events, signedIn: true, recording: false, settings: ON, handled })
  assert.equal(d.action, 'remind')
  assert.equal(d.event.ref, 'google:a')
  assert.equal(d.covered.length, 2, 'both settled by one notification')
  for (const key of d.covered) handled.set(key, 0)
  assert.equal(cal.decide({ now: T0 + 30 * 1000, events, signedIn: true, recording: false, settings: ON, handled }).action, null)

  // Same start: the one the person accepted wins over a tentative one, then by title.
  const tentative = row({ event_ref: 'google:t', title: 'Aardvark review', response: 'tentative' })
  const accepted = row({ event_ref: 'google:y', title: 'Zebra planning', response: 'accepted' })
  assert.equal(decideAt(T0 - 30 * 1000, [tentative, accepted]).event.ref, 'google:y')

  // With auto-start, the first starts; the second then finds a recording running.
  const both = cal.normalizeEvents([a, b])
  const auto = cal.decide({ now: T0, events: both, signedIn: true, recording: false, settings: AUTO, handled: new Map() })
  assert.equal(auto.action, 'auto-start')
  assert.equal(auto.event.ref, 'google:a')
  assert.deepEqual(auto.covered, [`google:a@${T0}`])
  assert.equal(cal.decide({ now: T0 + 30 * 1000, events: both, signedIn: true, recording: true, settings: AUTO, handled: new Map([[auto.key, 0]]) }).action, null)
})

test('a meeting that comes after another is reminded about on its own', () => {
  const a = row({ event_ref: 'google:a', title: 'First' })
  const b = row({ event_ref: 'google:b', title: 'Second', starts_at: new Date(T0 + 30 * MIN).toISOString(), ends_at: new Date(T0 + 60 * MIN).toISOString() })
  const events = cal.normalizeEvents([a, b])
  const handled = new Map()
  const first = cal.decide({ now: T0 - 30 * 1000, events, signedIn: true, recording: false, settings: ON, handled })
  assert.deepEqual(first.covered, [`google:a@${T0}`])
  for (const key of first.covered) handled.set(key, 0)
  const second = cal.decide({ now: T0 + 29 * MIN + 10 * 1000, events, signedIn: true, recording: false, settings: ON, handled })
  assert.equal(second.event.title, 'Second')
})

test('a clock that moves backwards does not ask twice', () => {
  const events = cal.normalizeEvents([row()])
  const handled = new Map()
  const first = cal.decide({ now: T0 - 45 * 1000, events, signedIn: true, recording: false, settings: AUTO, handled: new Map() })
  assert.equal(first.action, null, 'auto-start waits for the start')
  const started = cal.decide({ now: T0 + 5 * 1000, events, signedIn: true, recording: false, settings: AUTO, handled })
  assert.equal(started.action, 'auto-start')
  for (const key of started.covered) handled.set(key, events[0].endsAt)
  // The clock is put back ten minutes, and then runs past the start again.
  for (const now of [T0 - 10 * MIN, T0 - 50 * 1000, T0, T0 + 5 * 1000]) {
    assert.equal(cal.decide({ now, events, signedIn: true, recording: false, settings: AUTO, handled }).action, null)
  }
  // Pruning against a clock that went backwards keeps what was handled.
  assert.equal(cal.pruneHandled([...handled.entries()], T0 - 24 * 60 * MIN).has(started.key), true)
  // A clock far in the future drops it; one that is not a number drops nothing.
  assert.equal(cal.pruneHandled([...handled.entries()], T0 + 24 * 60 * MIN).size, 0)
  assert.equal(cal.pruneHandled([...handled.entries()], NaN).size, 1)
  // A clock that is not a number decides nothing.
  assert.equal(cal.decide({ now: NaN, events, signedIn: true, recording: false, settings: ON, handled: new Map() }).action, null)
})

test('an event edited after its reminder: moved is asked again at the new time, renamed is not', () => {
  const handled = new Map()
  const before = cal.normalizeEvents([row()])
  const first = cal.decide({ now: T0 - 30 * 1000, events: before, signedIn: true, recording: false, settings: ON, handled })
  for (const key of first.covered) handled.set(key, before[0].endsAt)

  const renamed = cal.normalizeEvents([row({ title: 'Weekly sync (moved room)' })])
  assert.equal(cal.decide({ now: T0 - 20 * 1000, events: renamed, signedIn: true, recording: false, settings: ON, handled }).action, null)

  const later = T0 + 60 * MIN
  const moved = cal.normalizeEvents([row({ starts_at: new Date(later).toISOString(), ends_at: new Date(later + 30 * MIN).toISOString() })])
  assert.equal(cal.decide({ now: T0 - 20 * 1000, events: moved, signedIn: true, recording: false, settings: ON, handled }).action, null, 'not at the old time')
  const again = cal.decide({ now: later - 30 * 1000, events: moved, signedIn: true, recording: false, settings: ON, handled })
  assert.equal(again.action, 'remind')
  assert.equal(again.key, `google:abc123@${later}`)

  // Declined after being added: nothing.
  const declined = cal.normalizeEvents([row({ starts_at: new Date(later).toISOString(), ends_at: new Date(later + 30 * MIN).toISOString(), response: 'declined' })])
  assert.equal(cal.decide({ now: later - 30 * 1000, events: declined, signedIn: true, recording: false, settings: ON, handled }).action, null)
})

test('Record from a reminder works until the meeting ends', () => {
  const event = cal.normalizeEvent(row())
  assert.equal(cal.canRecordNow({ event, now: T0 + 29 * MIN, signedIn: true, recording: false }), true)
  assert.equal(cal.canRecordNow({ event, now: T0 + 30 * MIN, signedIn: true, recording: false }), false)
  assert.equal(cal.canRecordNow({ event: cal.normalizeEvent(row({ response: 'declined' })), now: T0, signedIn: true, recording: false }), false)
})

test('fetching: a steady interval, and a growing wait after errors', () => {
  assert.equal(cal.nextFetchDelay(0), cal.REFRESH_MS)
  assert.equal(cal.nextFetchDelay(0, { haveEvents: false }), cal.REFRESH_IDLE_MS)
  assert.equal(cal.nextFetchDelay(1), cal.FIRST_RETRY_MS)
  assert.equal(cal.nextFetchDelay(2), cal.FIRST_RETRY_MS * 2)
  assert.equal(cal.nextFetchDelay(3), cal.FIRST_RETRY_MS * 4)
  assert.equal(cal.nextFetchDelay(50), cal.MAX_BACKOFF_MS)
  assert.equal(cal.nextFetchDelay(-1), cal.REFRESH_MS)
})

test('the list in the window: the next few meetings, with when they start', () => {
  const rows = [0, 1, 2, 3].map((i) => row({ event_ref: `google:${i}`, title: `M${i}`, starts_at: new Date(T0 + i * 90 * MIN).toISOString(), ends_at: new Date(T0 + i * 90 * MIN + 30 * MIN).toISOString() }))
  rows.push(row({ event_ref: 'google:solo', other_attendees: 0 }))
  const events = cal.normalizeEvents(rows)
  const list = cal.upcoming(events, T0 + 10 * MIN)
  assert.deepEqual(list.map((e) => e.title), ['M0', 'M1', 'M2'])
  assert.equal(cal.whenLabel(list[0], T0 + 10 * MIN), 'Now')
  assert.equal(cal.whenLabel(list[1], T0 + 40 * MIN), 'In 50 min')
  assert.equal(cal.whenLabel(list[1], T0 + 10 * MIN, () => '4:30 PM'), '4:30 PM', 'an hour or more away: the time')
  assert.equal(cal.whenLabel(list[0], T0 - 5 * MIN), 'In 5 min')
  assert.equal(cal.whenLabel(list[0], T0 - 5 * MIN - 10 * 1000), 'In 6 min')
  assert.equal(cal.whenLabel(list[2], T0, () => '6:00 PM'), '6:00 PM')
  assert.deepEqual(cal.upcoming(events, T0 + 24 * 60 * MIN), [])
})

test('the words: plain, never that ForgeNotes joins anything, no em dashes', () => {
  const event = cal.normalizeEvent(row())
  const texts = [cal.reminderText(event), cal.startedText(event), cal.startFailedText(event), cal.reminderText(cal.normalizeEvent(row({ title: '' })))]
  assert.equal(texts[0].title, 'Weekly sync is starting. Record?')
  assert.equal(texts[0].action, 'Record')
  assert.equal(texts[1].action, 'Stop')
  assert.equal(texts[3].title, 'Your meeting is starting. Record?')
  for (const text of texts) {
    const all = Object.values(text).join(' ')
    assert.doesNotMatch(all, /join/i)
    assert.doesNotMatch(all, /\u2014/)
  }
  assert.match(texts[1].body, /on this computer/)
})

test('sources from the meeting link host', () => {
  assert.equal(cal.sourceFor('zoom.us'), 'zoom')
  assert.equal(cal.sourceFor('us02web.zoom.us'), 'zoom')
  assert.equal(cal.sourceFor('meet.google.com'), 'google_meet')
  assert.equal(cal.sourceFor('teams.microsoft.com'), '')
  assert.equal(cal.sourceFor(null), '')
})
