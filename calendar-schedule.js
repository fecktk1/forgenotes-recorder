// Meeting reminders from the calendar: which meeting to remind about, when, and whether to
// start recording by itself. No Electron here, and nothing that keeps time of its own: every
// function is given the time and the events, so scripts/test-calendar-schedule.cjs can try
// any moment. calendar-reminders.js runs it in the main process.
//
// The events come from forgenotes_upcoming_events (the calendars the person connected on
// the web; part of Pro). The app only reminds the person, or starts recording on this Mac.
'use strict'

const MINUTE = 60 * 1000

const DEFAULTS = Object.freeze({
  leadMs: MINUTE, // the reminder comes this long before the start
  lateMs: 5 * MINUTE, // and is still worth showing this long after it (the Mac was asleep, a recording had just stopped)
  autoStartLateMs: 2 * MINUTE, // a recording is started by itself only this close to the start
  keepMs: 24 * 60 * MINUTE, // how long a reminder is remembered after its meeting started
})

// An answer that counts as "I am going": recording starts by itself only for these. A
// meeting not answered yet, or answered "maybe", is reminded about instead.
const GOING = new Set(['accepted', 'organizer'])

function text(value, max) {
  return String(value == null ? '' : value).replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
}

function time(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return NaN
  const ms = typeof value === 'number' ? value : Date.parse(value)
  return Number.isFinite(ms) ? ms : NaN
}

// One event as the server sends it, in the few fields this app uses, or null.
function normalizeEvent(raw) {
  if (!raw || typeof raw !== 'object') return null
  const ref = text(raw.event_ref || raw.id, 300)
  const startsAt = time(raw.starts_at)
  const endsAt = time(raw.ends_at)
  if (!ref || !Number.isFinite(startsAt)) return null
  const response = text(raw.response, 40).toLowerCase() || null
  const others = Number(raw.other_attendees)
  return {
    ref,
    // A meeting is reminded about once for each start time: moved to another time, it is
    // a new reminder; renamed, it is not.
    key: `${ref}@${startsAt}`,
    title: text(raw.title, 200),
    startsAt,
    endsAt: Number.isFinite(endsAt) && endsAt > startsAt ? endsAt : startsAt + 30 * MINUTE,
    allDay: raw.all_day === true,
    declined: raw.declined === true || response === 'declined',
    response,
    organizer: raw.is_organizer === true,
    others: Number.isFinite(others) && others > 0 ? Math.floor(others) : 0,
    recorded: Boolean(raw.recorded_session_id),
    host: text(raw.conference_host, 120).toLowerCase(),
  }
}

// The server's list, cleaned and in start order. Anything unreadable is left out.
function normalizeEvents(list) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const out = []
  for (const raw of list.slice(0, 200)) {
    const event = normalizeEvent(raw)
    if (!event || seen.has(event.key)) continue
    seen.add(event.key)
    out.push(event)
  }
  return out.sort(byStart)
}

function byStart(a, b) {
  return a.startsAt - b.startsAt || b.others - a.others || a.title.localeCompare(b.title) || a.ref.localeCompare(b.ref)
}

// A meeting this app would remind about: timed, not declined, with someone else invited,
// and not recorded already (on another device, say).
function isMeeting(event) {
  return Boolean(event) && !event.allDay && !event.declined && event.others > 0 && !event.recorded
}

// Recording starts by itself only for a meeting the person said they are going to.
function mayStartByItself(event) {
  return isMeeting(event) && (event.organizer || GOING.has(event.response))
}

const titleOf = (event) => (event && event.title) || 'Your meeting'

// The menu bar popover's list: the next few meetings that are not over.
function upcoming(events, now, { limit = 3, withinMs = 24 * 60 * MINUTE } = {}) {
  return (events || [])
    .filter((event) => isMeeting(event) && event.endsAt > now && event.startsAt < now + withinMs)
    .sort(byStart)
    .slice(0, limit)
    .map((event) => ({ key: event.key, title: titleOf(event), at: new Date(event.startsAt).toISOString(), now: event.startsAt <= now }))
}

// What to do now. input:
//   events      normalizeEvents(...)
//   now         ms
//   settings    { remind, autoStart }
//   signedIn    a session is held
//   recording   a recording is running (or starting)
//   handled     { [event key]: ms } meetings already reminded about or started
//   options     DEFAULTS, for tests
// Returns { action, handle, nextAt }:
//   action   null, or { type: 'remind' | 'start', event }: at most one at a time
//   handle   keys to remember as handled now (the action's, and meetings that start
//            together with it, so one moment brings one notification)
//   nextAt   when to look again (ms), or null when nothing is coming
function decide(input) {
  const { events = [], now, settings = {}, signedIn = false, recording = false, handled = {} } = input || {}
  const opt = { ...DEFAULTS, ...(input && input.options) }
  const none = { action: null, handle: [], nextAt: null }
  if (!signedIn || !settings.remind || !Number.isFinite(now)) return none

  const autoStart = settings.autoStart === true
  const due = []
  let nextAt = null
  const later = (at) => { if (at > now && (nextAt === null || at < nextAt)) nextAt = at }

  for (const event of events) {
    if (!isMeeting(event) || handled[event.key] !== undefined || event.endsAt <= now) continue
    const byItself = autoStart && mayStartByItself(event)
    // With recording by itself on, a meeting the person is going to is not reminded about
    // first: it starts at its start time, and they are told it did.
    const from = byItself ? event.startsAt : event.startsAt - opt.leadMs
    const until = Math.min(event.endsAt, event.startsAt + (byItself ? opt.autoStartLateMs : opt.lateMs))
    if (now < from) { later(from); continue }
    if (now >= until) {
      // Too late to start by itself (the Mac was asleep at the start): remind instead,
      // while a reminder is still worth it.
      if (byItself && now < Math.min(event.endsAt, event.startsAt + opt.lateMs)) due.push({ event, type: 'remind' })
      continue
    }
    due.push({ event, type: byItself ? 'start' : 'remind' })
  }

  // Never interrupt a recording: look again once it is over (the caller asks then).
  if (recording) return { action: null, handle: [], nextAt }
  if (!due.length) return { action: null, handle: [], nextAt }

  // Several at once (overlapping meetings): one recording can run, so one notification. A
  // start beats a reminder; then the earliest start, then the most people.
  due.sort((a, b) => (a.type === b.type ? 0 : a.type === 'start' ? -1 : 1) || byStart(a.event, b.event))
  const chosen = due[0]
  return {
    action: { type: chosen.type, event: chosen.event },
    handle: due.map((d) => d.event.key),
    nextAt,
  }
}

// Remember what was handled, and forget meetings long past. Returns a new object.
function remember(handled, keys, now, options) {
  const opt = { ...DEFAULTS, ...options }
  const next = {}
  for (const [key, at] of Object.entries(handled || {})) {
    const startsAt = Number(String(key).split('@').pop())
    // Kept until a day after the meeting's start, whatever the clock did in between.
    if (Number.isFinite(startsAt) && startsAt + opt.keepMs > now) next[key] = at
  }
  for (const key of keys || []) next[key] = now
  return next
}

// The Source field for a meeting link's host, or '' to leave the field as it is.
function sourceFor(host) {
  const h = String(host || '').toLowerCase()
  if (/(^|\.)zoom\.(us|com)$|(^|\.)zoomgov\.com$/.test(h)) return 'zoom'
  if (/(^|\.)meet\.google\.com$/.test(h)) return 'google_meet'
  if (/(^|\.)discord\.(gg|com)$/.test(h)) return 'discord'
  return ''
}

// The settings, as stored: reminders on and recording by itself off unless chosen.
function normalizeSettings(value) {
  const v = value && typeof value === 'object' ? value : {}
  return { remind: v.remind !== false, autoStart: v.autoStart === true }
}

module.exports = {
  DEFAULTS,
  normalizeEvent,
  normalizeEvents,
  isMeeting,
  mayStartByItself,
  titleOf,
  upcoming,
  decide,
  remember,
  sourceFor,
  normalizeSettings,
}
