// Calendar prompt to record: which meeting to remind about, when, and whether to start
// recording by itself. Pure: no Electron, no timers, no disk. The main process
// (calendar-service.js) feeds it the events from forgenotes_upcoming_events and the clock,
// and does what it decides. Tested by scripts/test-calendar-prompt.cjs.
//
// The rules:
//   - Only a meeting: an event with at least one other attendee, not all day, not declined.
//   - A reminder comes REMIND_LEAD_MS before the start. With auto-start on, a meeting the
//     person organizes or accepted is recorded at its start instead, without a click.
//     A tentative or unanswered invitation is only ever a reminder.
//   - Each occurrence is handled once (key: the event and its start). An event moved to a new
//     time is a new occurrence and is reminded about again; a renamed one is not.
//   - Nothing while signed out, nothing while a recording runs, and nothing later than
//     GRACE_MS after the start (a computer that wakes up an hour into a meeting is not asked).
//   - Meetings that are due at the same moment get one reminder, for the one that starts
//     first (then the one the person organizes or accepted, then by title).
'use strict'

const REMIND_LEAD_MS = 60 * 1000
const GRACE_MS = 5 * 60 * 1000
const REFRESH_MS = 5 * 60 * 1000 // while there are events to watch
const REFRESH_IDLE_MS = 10 * 60 * 1000 // no events: the server syncs calendars every 10 minutes
const FIRST_RETRY_MS = 30 * 1000
const MAX_BACKOFF_MS = 30 * 60 * 1000
const HANDLED_KEEP_MS = 6 * 60 * 60 * 1000 // a handled occurrence is remembered this long after it ends
const HANDLED_MAX = 500
const TITLE_MAX = 200

const NONE = Object.freeze({ action: null, event: null, key: null, covered: [] })

// The person's choices on this computer. Reminders are on unless turned off; auto-start is
// off unless turned on, and only ever works while reminders are on.
function normalizeSettings(raw) {
  const value = raw && typeof raw === 'object' ? raw : {}
  return { remind: value.remind !== false, autoStart: value.autoStart === true }
}

function cleanTitle(value) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, TITLE_MAX)
}

// The host of the meeting link (never the link): which Source the recording gets.
function sourceFor(host) {
  const h = String(host || '').toLowerCase()
  if (h === 'zoom.us' || h.endsWith('.zoom.us')) return 'zoom'
  if (h === 'meet.google.com') return 'google_meet'
  return ''
}

// One row of forgenotes_upcoming_events, or null when it cannot be used.
function normalizeEvent(raw) {
  if (!raw || typeof raw !== 'object') return null
  const ref = typeof raw.event_ref === 'string' && raw.event_ref ? raw.event_ref : typeof raw.id === 'string' && raw.id ? raw.id : ''
  if (!ref || ref.length > 400) return null
  const startsAt = Date.parse(raw.starts_at)
  const endsAt = Date.parse(raw.ends_at)
  if (!Number.isFinite(startsAt) || !Number.isFinite(endsAt) || endsAt <= startsAt) return null
  const response = typeof raw.response === 'string' ? raw.response.toLowerCase() : ''
  let others = Number(raw.other_attendees)
  if (!Number.isFinite(others)) {
    others = Array.isArray(raw.attendees) ? raw.attendees.filter((a) => a && !a.self && !a.resource).length : 0
  }
  return {
    ref,
    title: cleanTitle(raw.title),
    startsAt,
    endsAt,
    allDay: raw.all_day === true,
    response,
    declined: raw.declined === true || response === 'declined',
    isOrganizer: raw.is_organizer === true,
    otherAttendees: Math.max(0, Math.floor(others)),
    source: sourceFor(raw.conference_host),
  }
}

// The RPC's answer, cleaned, in start order. An event listed twice (two connected calendars)
// is kept once.
function normalizeEvents(list) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const out = []
  for (const raw of list.slice(0, 400)) {
    const event = normalizeEvent(raw)
    if (!event) continue
    const key = occurrenceKey(event)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(event)
  }
  return out.sort((a, b) => a.startsAt - b.startsAt || a.title.localeCompare(b.title))
}

function occurrenceKey(event) {
  return `${event.ref}@${event.startsAt}`
}

// A meeting with someone else that the person has not declined.
function isMeeting(event) {
  return Boolean(event) && !event.allDay && !event.declined && event.otherAttendees > 0 &&
    Number.isFinite(event.startsAt) && Number.isFinite(event.endsAt) && event.endsAt > event.startsAt
}

// Recorded without a click only when the person organizes it or said yes.
function isAutoStartable(event) {
  return isMeeting(event) && (event.isOrganizer || event.response === 'accepted' || event.response === 'organizer')
}

// What to do now. handled: a Map (or Set) of occurrence keys already reminded about or
// recorded. Returns { action: 'remind' | 'auto-start' | null, event, key, covered }, where
// covered is every key this decision settles (the caller marks them handled).
function decide({ now, events, signedIn, recording, settings, handled, leadMs = REMIND_LEAD_MS, graceMs = GRACE_MS }) {
  const choice = normalizeSettings(settings)
  if (!signedIn || !choice.remind || recording || !Number.isFinite(now) || !Array.isArray(events)) return NONE
  const due = []
  for (const event of events) {
    if (!isMeeting(event)) continue
    const key = occurrenceKey(event)
    if (handled && handled.has(key)) continue
    const auto = choice.autoStart && isAutoStartable(event)
    const from = auto ? event.startsAt : event.startsAt - leadMs
    const until = Math.min(event.startsAt + graceMs, event.endsAt)
    if (now < from || now >= until) continue
    due.push({ event, key, auto })
  }
  if (!due.length) return NONE
  due.sort((a, b) => a.event.startsAt - b.event.startsAt ||
    Number(isAutoStartable(b.event)) - Number(isAutoStartable(a.event)) ||
    a.event.title.localeCompare(b.event.title) || a.key.localeCompare(b.key))
  const pick = due[0]
  return { action: pick.auto ? 'auto-start' : 'remind', event: pick.event, key: pick.key, covered: due.map((d) => d.key) }
}

// A Record press (a notification's button or the list in the window) for this occurrence:
// only while signed in, nothing is recording, and the meeting is not over.
function canRecordNow({ event, now, signedIn, recording }) {
  return Boolean(signedIn) && !recording && isMeeting(event) && Number.isFinite(now) && now < event.endsAt
}

// How long until the next request for events. failures: errors in a row.
function nextFetchDelay(failures, { haveEvents = true } = {}) {
  const n = Math.max(0, Math.floor(Number(failures) || 0))
  if (n === 0) return haveEvents ? REFRESH_MS : REFRESH_IDLE_MS
  return Math.min(MAX_BACKOFF_MS, FIRST_RETRY_MS * 2 ** Math.min(n - 1, 20))
}

// The handled occurrences worth keeping: until HANDLED_KEEP_MS after the meeting ends, and
// never more than HANDLED_MAX. Entries are [key, endsAt]. A clock that moves backwards
// keeps everything it has already handled, so nothing is asked twice.
function pruneHandled(entries, now) {
  const list = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string' || entry[0].length > 450) continue
    const endsAt = Number(entry[1])
    if (!Number.isFinite(endsAt)) continue
    if (Number.isFinite(now) && endsAt + HANDLED_KEEP_MS < now) continue
    list.push([entry[0], endsAt])
  }
  list.sort((a, b) => b[1] - a[1])
  return new Map(list.slice(0, HANDLED_MAX))
}

// The next few meetings for the main window: ones not over yet, in the next day.
function upcoming(events, now, { limit = 3, horizonMs = 24 * 60 * 60 * 1000 } = {}) {
  if (!Array.isArray(events) || !Number.isFinite(now)) return []
  return events.filter((e) => isMeeting(e) && e.endsAt > now && e.startsAt < now + horizonMs).slice(0, limit)
}

// "Now", "In 5 min", or the start time (formatTime(ms) gives it in the person's own format).
function whenLabel(event, now, formatTime) {
  if (event.startsAt <= now) return 'Now'
  const minutes = Math.ceil((event.startsAt - now) / 60000)
  if (minutes < 60) return `In ${minutes} min`
  return typeof formatTime === 'function' ? formatTime(event.startsAt) : new Date(event.startsAt).toISOString().slice(11, 16)
}

// The words on the notifications. Plain: ForgeNotes reminds you, or records on this computer.
function reminderText(event) {
  const name = event && event.title ? event.title : 'Your meeting'
  return { title: `${name} is starting. Record?`, body: 'Press Record and ForgeNotes records it on this computer.', action: 'Record' }
}

function startedText(event) {
  const name = event && event.title ? event.title : 'your meeting'
  return { title: 'Recording started', body: `ForgeNotes is recording ${name} on this computer.`, action: 'Stop' }
}

function startFailedText(event) {
  const name = event && event.title ? event.title : 'your meeting'
  return { title: 'Recording did not start', body: `ForgeNotes could not start recording ${name}. Open ForgeNotes to check your microphone.` }
}

module.exports = {
  REMIND_LEAD_MS,
  GRACE_MS,
  REFRESH_MS,
  REFRESH_IDLE_MS,
  FIRST_RETRY_MS,
  MAX_BACKOFF_MS,
  HANDLED_KEEP_MS,
  normalizeSettings,
  normalizeEvent,
  normalizeEvents,
  occurrenceKey,
  isMeeting,
  isAutoStartable,
  decide,
  canRecordNow,
  nextFetchDelay,
  pruneHandled,
  upcoming,
  whenLabel,
  reminderText,
  startedText,
  startFailedText,
  sourceFor,
  cleanTitle,
}
