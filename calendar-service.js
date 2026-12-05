// Meeting reminders from the calendar, in the main process: reads the signed-in person's
// upcoming meetings, reminds them a minute before one starts ("<title> is starting. Record?")
// and, when they chose it, starts recording at the start by itself. Nothing is added to the
// call: the recording is this computer's microphone and call audio, as when Start is pressed.
//
// Which meeting and when is calendar-schedule.js, the same file as in the macOS app, so one
// person using both gets the same decisions. This file is the Windows plumbing around it:
//   - the events come from forgenotes_upcoming_events (PostgREST, as the person). The page
//     holds the sign-in and hands main its access token (calendar:auth), and a fresh one when
//     asked (calendar:need-token). Signed out, main has no token and does nothing.
//   - every 5 minutes while signed in, and at sign-in; on window focus and on wake when the
//     list is more than a minute old. Errors wait 1, 2, 5, 15, then 30 minutes and are logged
//     once. A person without the calendar (not Pro, or nothing connected) gets an empty list
//     and nothing else happens. (The timings are the macOS app's.)
//   - decide() is asked again at the moment it names (at least every 30 seconds).
//   - the meetings already handled are kept on disk, so a restart does not ask again.
//   - the notifications, and what their buttons do: Record brings the window forward and
//     starts an Online call recording titled after the event; a click on the notification
//     itself opens the window with the title filled in, without recording (the Record button
//     is always on a Windows notification); Stop stops one that started by itself.
//   - the next meetings for the tray popover (shell.js: meetings / recordMeeting) and the
//     main window's Coming up list.
// Electron's Notification and ipcMain are passed in, so nothing here imports Electron.
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const schedule = require('./calendar-schedule')

const MINUTE = 60 * 1000
const FETCH_EVERY_MS = 5 * MINUTE
const FETCH_SOON_MS = MINUTE // focus or waking asks again if the list is older than this
const BACKOFF_MS = [MINUTE, 2 * MINUTE, 5 * MINUTE, 15 * MINUTE, 30 * MINUTE]
const TICK_MAX_MS = 30 * 1000
const TOKEN_MARGIN_MS = 60 * 1000 // a token this close to expiry is renewed first
const TOKEN_WAIT_MS = 15 * 1000
const START_ANSWER_MS = 20 * 1000 // how long the page has to say whether recording started
const FETCH_TIMEOUT_MS = 20 * 1000
const WINDOW = '24 hours'
const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// The words on the notifications. Plain: ForgeNotes reminds you, or records on this computer.
function reminderText(event, now) {
  const begun = event.startsAt <= now
  return { title: `${schedule.titleOf(event)} ${begun ? 'has started' : 'is starting'}. Record?`, body: 'Press Record to record it on this computer.', action: 'Record' }
}
function startedText(event) {
  return { title: 'Recording started', body: `${schedule.titleOf(event)} began, so ForgeNotes started recording on this computer.`, action: 'Stop' }
}
function startFailedText(event) {
  return { title: 'Recording did not start', body: `${schedule.titleOf(event)} began. Open ForgeNotes to start recording.` }
}

// "Now", "In 5 min", the time today, or "Tomorrow, <time>" (the list covers the next day).
function whenLabel(item, now) {
  const at = Date.parse(item.at)
  if (item.now || at <= now) return 'Now'
  const minutes = Math.ceil((at - now) / MINUTE)
  if (minutes < 60) return `In ${minutes} min`
  const d = new Date(at)
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  return d.toDateString() === new Date(now).toDateString() ? time : `Tomorrow, ${time}`
}

// options:
//   ipcMain, Notification     from Electron
//   handle(channel, fn)       an invoke handler answered only for the recorder page
//   isRecorderFrame(frame)    true for the recorder page's own top frame
//   getMainWindow()           the recorder window, or null
//   showMain()                brings the recorder window forward
//   isRecording()             whether a recording runs (the shell's state)
//   loadConfig()              { supabaseUrl, supabaseAnonKey }
//   dataDir                   where the setting and the handled meetings are kept
//   log(line)                 the diagnostics log
//   changed()                 the next meetings changed (the shell redraws the popover), optional
//   icon                      the notification icon (path), optional
//   now(), fetch              for tests
function createCalendarService(options) {
  const { ipcMain, Notification, handle, isRecorderFrame, getMainWindow, showMain, isRecording, loadConfig, dataDir } = options
  const log = (line) => { try { void options.log(`calendar: ${line}`) } catch { /* diagnostics only */ } }
  const now = options.now || (() => Date.now())
  const fetchImpl = options.fetch || ((...args) => fetch(...args))
  const calendarDir = path.join(dataDir, 'calendar')
  const settingsFileFor = (userId) => path.join(calendarDir, `${userId}.json`)
  const handledFileFor = (userId) => path.join(calendarDir, `${userId}-handled.json`)

  let settings = schedule.normalizeSettings(null)
  let handled = {}
  let auth = null // { userId, accessToken, expiresAt }
  let events = []
  let failures = 0
  let lastProblem = ''
  let fetchedAt = 0
  let fetchTimer = null
  let tickTimer = null
  let inFlight = null
  let tokenWaiters = []
  let lastList = ''
  let starting = null // a start asked of the page: { key, event, origin, at }
  let autoRecording = null // the "Recording started" notification of a recording that started by itself
  let recordingNow = false
  let stopped = false
  const reminders = new Map() // event key -> Notification, kept referenced for their buttons

  const window = () => { const w = getMainWindow(); return w && !w.isDestroyed() ? w : null }
  const active = () => Boolean(auth) && settings.remind && !stopped
  const recording = () => Boolean(isRecording())
  const send = (channel, payload) => { const w = window(); if (w) w.webContents.send(channel, payload) }
  const findEvent = (key) => events.find((e) => e.key === key) || null

  function readJson(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
  }

  function writeJson(file, value) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(value))
      fs.renameSync(`${file}.tmp`, file)
    } catch (e) {
      log(`could not save ${path.basename(file)} (${(e && e.message) || e})`)
    }
  }

  function readHandled(file) {
    if (!file) return {}
    const stored = readJson(file)
    const value = stored && stored.handled && typeof stored.handled === 'object' && !Array.isArray(stored.handled) ? stored.handled : {}
    const clean = {}
    for (const [key, at] of Object.entries(value).slice(0, 1000)) if (typeof key === 'string' && key.length <= 400) clean[key] = Number(at) || 0
    return schedule.remember(clean, [], now())
  }

  function markHandled(keys) {
    if (!keys.length || !auth) return
    handled = schedule.remember(handled, keys, now())
    writeJson(handledFileFor(auth.userId), { handled })
  }

  // ---------------------------------------------------------------- sign-in
  function setAuth(value) {
    const next = value && typeof value === 'object' && typeof value.accessToken === 'string' && value.accessToken && value.accessToken.length < 16000 &&
      typeof value.userId === 'string' && USER_ID.test(value.userId) && Number.isFinite(Number(value.expiresAt))
      ? { userId: value.userId.toLowerCase(), accessToken: value.accessToken, expiresAt: Number(value.expiresAt) }
      : null
    const changedUser = !next || !auth || next.userId !== auth.userId
    auth = next
    const waiters = tokenWaiters
    tokenWaiters = []
    for (const resolve of waiters) resolve()
    if (changedUser) {
      // Signed out, or someone else signed in: nothing of the last account's calendar
      // or auto-start setting stays. Legacy unscoped calendar.json is never loaded.
      settings = next ? schedule.normalizeSettings(readJson(settingsFileFor(next.userId))) : schedule.normalizeSettings(null)
      handled = next ? readHandled(handledFileFor(next.userId)) : {}
      events = []
      fetchedAt = 0
      failures = 0
      lastProblem = ''
      starting = null
      closeReminders()
      clearTimeout(fetchTimer)
      fetchTimer = null
    }
    sync(changedUser)
  }

  // A token that will last for the next request, asking the page to renew it when needed.
  async function freshToken() {
    if (!auth) return null
    if (auth.expiresAt - now() > TOKEN_MARGIN_MS) return auth.accessToken
    await askForToken()
    return auth && auth.expiresAt > now() ? auth.accessToken : null
  }

  function askForToken() {
    return new Promise((resolve) => {
      tokenWaiters.push(resolve)
      const timer = setTimeout(resolve, TOKEN_WAIT_MS)
      if (timer.unref) timer.unref()
      send('calendar:need-token')
    })
  }

  // ---------------------------------------------------------------- the events
  function scheduleFetch(ms) {
    clearTimeout(fetchTimer)
    fetchTimer = null
    if (!active()) return
    fetchTimer = setTimeout(() => { fetchTimer = null; void refresh() }, Math.max(0, ms))
    if (fetchTimer.unref) fetchTimer.unref()
  }

  async function ask(token, cfg) {
    const base = String((cfg && cfg.supabaseUrl) || '').replace(/\/+$/, '')
    if (!token || !/^https:\/\//i.test(base) || !cfg.supabaseAnonKey) return { status: 0 }
    const res = await fetchImpl(`${base}/rest/v1/rpc/forgenotes_upcoming_events`, {
      method: 'POST',
      headers: { apikey: cfg.supabaseAnonKey, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_window: WINDOW }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    let body = null
    try { body = await res.json() } catch { body = null }
    return { status: res.status, body }
  }

  function refresh() {
    if (!active()) return Promise.resolve()
    if (inFlight) return inFlight
    clearTimeout(fetchTimer)
    fetchTimer = null
    const user = auth.userId
    inFlight = (async () => {
      let problem = ''
      try {
        const cfg = await loadConfig()
        let answer = await ask(await freshToken(), cfg)
        // Refused: the token may have just expired. Ask the page for a new one, once.
        if (answer.status === 401 && auth && auth.userId === user) {
          await askForToken()
          answer = auth && auth.userId === user ? await ask(auth.accessToken, cfg) : { status: 0 }
        }
        if (!active() || auth.userId !== user) return // signed out or switched off meanwhile
        if (answer.status >= 200 && answer.status < 300) {
          events = schedule.normalizeEvents(answer.body)
          fetchedAt = now()
          if (lastProblem) log('upcoming meetings load again')
          failures = 0
          lastProblem = ''
          scheduleFetch(FETCH_EVERY_MS)
          tick()
          return
        }
        problem = answer.status ? `HTTP ${answer.status}` : 'not signed in or not configured'
      } catch (e) {
        problem = `offline (${String((e && e.message) || e).slice(0, 60)})`
      }
      if (!active() || !auth || auth.userId !== user) return
      failures += 1
      // Once per kind of problem, never the token or the answer's body.
      if (problem !== lastProblem) log(`upcoming meetings could not be loaded: ${problem}; trying again later`)
      lastProblem = problem
      scheduleFetch(BACKOFF_MS[Math.min(failures, BACKOFF_MS.length) - 1])
      tick() // what was loaded before still counts
    })().finally(() => { inFlight = null })
    return inFlight
  }

  // The window came forward or the computer woke: catch up, and ask again if the list is old.
  function poke() {
    if (!active()) return
    if (now() - fetchedAt > FETCH_SOON_MS || now() < fetchedAt) void refresh()
    tick()
  }

  // Timers run only while there is a sign-in and reminders are on.
  function sync(fetchNow) {
    if (active()) {
      if (fetchNow || (!fetchTimer && !inFlight)) void refresh()
      tick()
      return
    }
    clearTimeout(tickTimer)
    tickTimer = null
    clearTimeout(fetchTimer)
    fetchTimer = null
    events = []
    fetchedAt = 0
    closeReminders()
    pushList()
  }

  // ---------------------------------------------------------------- deciding
  function tick() {
    clearTimeout(tickTimer)
    tickTimer = null
    const t = now()
    noteRecording(recording())
    if (starting && (t - starting.at > START_ANSWER_MS || t < starting.at)) starting = null
    pushList()
    // A meeting that moved, was cancelled or ended takes its reminder with it.
    for (const key of [...reminders.keys()]) {
      const event = findEvent(key)
      if (!event || t >= event.endsAt) closeReminder(key)
    }
    if (!active()) return null
    const answer = schedule.decide({ events, now: t, settings, signedIn: active(), recording: recording() || Boolean(starting), handled })
    markHandled(answer.handle)
    if (answer.action) {
      if (answer.action.type === 'remind') remind(answer.action.event)
      // Checked again here: never for a declined meeting, never signed out.
      else if (answer.action.type === 'start' && auth && schedule.mayStartByItself(answer.action.event)) startRecording(answer.action.event, 'auto')
    }
    const wait = answer.nextAt === null ? TICK_MAX_MS : Math.min(TICK_MAX_MS, Math.max(250, answer.nextAt - t))
    tickTimer = setTimeout(tick, wait)
    if (tickTimer.unref) tickTimer.unref()
    return answer
  }

  function noteRecording(value) {
    if (recordingNow && !value) closeAuto()
    recordingNow = value
  }

  // ---------------------------------------------------------------- the next meetings
  const upcoming = () => (active() ? schedule.upcoming(events, now()) : [])

  function pushList() {
    const t = now()
    const list = upcoming().map((item) => ({ key: item.key, title: item.title, when: whenLabel(item, t) }))
    const text = JSON.stringify(list)
    if (text === lastList) return
    lastList = text
    send('calendar:upcoming', list)
    try { if (options.changed) options.changed() } catch { /* the popover catches up next time */ }
  }

  // ---------------------------------------------------------------- notifications
  function notify(spec, { actions, onAction, onClick } = {}) {
    try {
      if (!Notification.isSupported()) return null
      const note = new Notification({
        title: spec.title,
        body: spec.body,
        ...(options.icon ? { icon: options.icon } : {}),
        ...(actions ? { actions: actions.map((text) => ({ type: 'button', text })) } : {}),
      })
      if (onAction) {
        note.on('action', (details, legacyIndex) => {
          const index = details && typeof details.actionIndex === 'number' ? details.actionIndex : legacyIndex
          if (index === 0) onAction()
        })
      }
      if (onClick) note.on('click', onClick)
      note.show()
      return note
    } catch (e) {
      log(`could not show a notification (${(e && e.message) || e})`)
      return null
    }
  }

  function remind(event) {
    if (recording()) return
    const key = event.key
    closeReminder(key)
    const text = reminderText(event, now())
    const note = notify(text, {
      actions: [text.action],
      onAction: () => recordFromReminder(key),
      onClick: () => openFor(key),
    })
    if (!note) return
    reminders.set(key, note)
    note.on('close', () => { if (reminders.get(key) === note) reminders.delete(key) })
    log('reminder shown for a meeting')
  }

  function closeReminder(key) {
    const note = reminders.get(key)
    if (!note) return
    reminders.delete(key)
    try { note.close() } catch { /* already gone */ }
  }

  function closeReminders() {
    for (const key of [...reminders.keys()]) closeReminder(key)
  }

  function closeAuto() {
    if (!autoRecording) return
    const note = autoRecording.note
    autoRecording = null
    try { if (note) note.close() } catch { /* already gone */ }
  }

  // ---------------------------------------------------------------- recording
  // Only while signed in, nothing is recording and the meeting is not over.
  function canRecord(event) {
    return active() && !recording() && !starting && schedule.isMeeting(event) && now() < event.endsAt
  }

  // Record on a reminder. A meeting that is over, a recording that already runs or a
  // signed-out app only brings the window forward.
  function recordFromReminder(key) {
    const event = findEvent(key)
    if (!event || !canRecord(event)) { showMain(); return false }
    return startRecording(event, 'reminder')
  }

  // Record beside a meeting in the tray popover or the window's list: the window stays
  // where it is (as on macOS), the recording shows in the floating bar.
  function recordFromList(key) {
    const event = findEvent(key)
    if (!event || !canRecord(event)) return false
    return startRecording(event, 'list')
  }

  // The reminder itself (not its button): the window, with the meeting's title ready.
  function openFor(key) {
    closeReminder(key)
    showMain()
    const event = findEvent(key)
    if (event && !recording()) send('shell:command', { type: 'calendar-open', title: schedule.titleOf(event), source: schedule.sourceFor(event.host) })
  }

  function startRecording(event, origin) {
    if (!window() || !auth) return false
    markHandled([event.key])
    closeReminder(event.key)
    starting = { key: event.key, event, origin, at: now() }
    if (origin === 'reminder') showMain()
    send('shell:command', { type: 'calendar-record', key: event.key, title: schedule.titleOf(event), source: schedule.sourceFor(event.host) })
    log(origin === 'auto' ? 'starting a recording for a meeting that began' : `starting a recording from the ${origin}`)
    return true
  }

  // The page says whether the recording started: { key, ok, reason }.
  function onResult(result) {
    if (!result || !starting || result.key !== starting.key) return
    const { event, origin } = starting
    starting = null
    if (result.ok === true) {
      if (origin !== 'auto') return
      closeAuto()
      const text = startedText(event)
      const entry = { note: null }
      entry.note = notify(text, {
        actions: [text.action],
        // Stop only the recording this notification is about: once that one has ended (the
        // shell's state says so), the notification is closed and its button does nothing.
        onAction: () => { if (autoRecording === entry) send('shell:command', { type: 'stop' }); closeAuto() },
        onClick: () => showMain(),
      })
      autoRecording = entry
      return
    }
    log(`the recording did not start (${String(result.reason || 'unknown').slice(0, 60)})`)
    if (origin === 'auto' && result.reason !== 'busy' && !recording()) notify(startFailedText(event), { onClick: () => showMain() })
  }

  // ---------------------------------------------------------------- IPC
  ipcMain.on('calendar:auth', (event, value) => {
    if (!isRecorderFrame(event.senderFrame)) return
    setAuth(value)
  })
  ipcMain.on('calendar:result', (event, result) => {
    if (!isRecorderFrame(event.senderFrame)) return
    onResult(result)
  })
  ipcMain.on('calendar:record', (event, key) => {
    if (!isRecorderFrame(event.senderFrame) || typeof key !== 'string') return
    recordFromList(key)
  })
  // The recorder's state, as the shell hears it: a recording that ends takes its
  // "Recording started" notification with it, and a reminder held back by it comes now.
  ipcMain.on('shell:state', (event, next) => {
    if (!isRecorderFrame(event.senderFrame) || !next || typeof next !== 'object') return
    const was = recordingNow
    noteRecording(Boolean(next.recording))
    if (was && !recordingNow && active()) setTimeout(tick, 0)
  })
  // request: nothing (read), or { remind, autoStart }.
  // Settings are strictly per signed-in user; signed-out callers get safe defaults and cannot write.
  handle('calendar:settings', (_event, request) => {
    if (!auth) return schedule.normalizeSettings(null)
    if (request && typeof request === 'object') {
      const next = { ...settings }
      if (typeof request.remind === 'boolean') next.remind = request.remind
      if (typeof request.autoStart === 'boolean') next.autoStart = request.autoStart
      const before = settings
      settings = schedule.normalizeSettings(next)
      writeJson(settingsFileFor(auth.userId), settings)
      if (before.remind !== settings.remind) sync(settings.remind)
      else tick()
    }
    return { ...settings }
  })

  return {
    // The window gained focus, or the computer woke up.
    poke,
    // shell.js: the popover's list, and its Record button.
    upcoming,
    recordFromList,
    stop: () => {
      stopped = true
      sync(false)
      closeAuto()
    },
    // For tests.
    tick,
    refresh,
    state: () => ({ settings: { ...settings }, events: events.slice(), handled: { ...handled }, auth: Boolean(auth), failures, starting, reminders: reminders.size, auto: Boolean(autoRecording) }),
  }
}

module.exports = { createCalendarService, reminderText, startedText, startFailedText, whenLabel, FETCH_EVERY_MS, BACKOFF_MS, TICK_MAX_MS }
