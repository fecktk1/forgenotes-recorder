// Calendar prompt to record, in the main process: reads the signed-in person's upcoming
// meetings, reminds them a minute before one starts ("<title> is starting. Record?") and, when
// they chose it, starts recording at the start by itself. Nothing is added to the call: the
// recording is this computer's microphone and call audio, as when Start is pressed.
//
// The decisions are calendar-prompt.js (pure, tested). This file is the plumbing around them:
//   - the events come from forgenotes_upcoming_events (PostgREST, as the person). The page
//     holds the sign-in and hands main its access token (calendar:auth), and a fresh one when
//     asked (calendar:need-token). Signed out, main has no token and does nothing.
//   - every few minutes while signed in, and at sign-in, when the window is focused and when
//     the computer wakes; errors back off up to half an hour. A person without the calendar
//     (not Pro, or nothing connected) gets an empty list and nothing else happens.
//   - a clock tick every TICK_MS asks calendar-prompt.js what to do now.
//   - the notifications, and what their buttons do: Record brings the window forward and
//     starts an Online call recording titled after the event; Stop stops one that started
//     by itself.
// Electron's Notification and ipcMain are passed in, so nothing here imports Electron.
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const cal = require('./calendar-prompt')

const TICK_MS = 10 * 1000
const TOKEN_MARGIN_MS = 90 * 1000 // a token this close to expiry is renewed first
const TOKEN_WAIT_MS = 15 * 1000
const FOCUS_REFRESH_MS = 60 * 1000 // focusing the window asks again at most this often
const START_ANSWER_MS = 20 * 1000 // how long the page has to say whether recording started
const FETCH_TIMEOUT_MS = 20 * 1000
const WINDOW = '24 hours'
const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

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
//   icon                      the notification icon (path), optional
//   now(), fetch              for tests
function createCalendarService(options) {
  const { ipcMain, Notification, handle, isRecorderFrame, getMainWindow, showMain, isRecording, loadConfig, dataDir } = options
  const log = (line) => { try { void options.log(`calendar: ${line}`) } catch { /* diagnostics only */ } }
  const now = options.now || (() => Date.now())
  const fetchImpl = options.fetch || ((...args) => fetch(...args))
  const settingsFile = path.join(dataDir, 'calendar.json')
  const handledFile = path.join(dataDir, 'calendar-handled.json')

  let settings = cal.normalizeSettings(readJson(settingsFile))
  let handled = cal.pruneHandled(readJson(handledFile)?.handled, now())
  let auth = null // { userId, accessToken, expiresAt }
  let events = []
  let failures = 0
  let fetchTimer = null
  let tickTimer = null
  let inFlight = null
  let lastRefreshAt = 0
  let tokenWaiters = []
  let lastList = ''
  let starting = null // a start asked of the page: { key, event, origin, at }
  let autoRecording = null // the "Recording started" notification of a recording that started by itself
  let recordingNow = false
  let stopped = false
  const reminders = new Map() // occurrence key -> Notification, kept referenced for their buttons

  const window = () => { const w = getMainWindow(); return w && !w.isDestroyed() ? w : null }
  const active = () => Boolean(auth) && settings.remind && !stopped
  const recording = () => Boolean(isRecording())
  const send = (channel, payload) => { const w = window(); if (w) w.webContents.send(channel, payload) }

  function readJson(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
  }

  function writeJson(file, value) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, JSON.stringify(value))
    } catch (e) {
      log(`could not save ${path.basename(file)} (${(e && e.message) || e})`)
    }
  }

  function markHandled(keys) {
    for (const key of keys) {
      const event = events.find((e) => cal.occurrenceKey(e) === key)
      handled.set(key, event ? event.endsAt : now())
    }
    handled = cal.pruneHandled([...handled.entries()], now())
    writeJson(handledFile, { handled: [...handled.entries()] })
  }

  const findEvent = (key) => events.find((e) => cal.occurrenceKey(e) === key) || null

  // ---------------------------------------------------------------- sign-in
  function setAuth(value) {
    const next = value && typeof value === 'object' && typeof value.accessToken === 'string' && value.accessToken.length < 16000 &&
      typeof value.userId === 'string' && USER_ID.test(value.userId) && Number.isFinite(Number(value.expiresAt))
      ? { userId: value.userId.toLowerCase(), accessToken: value.accessToken, expiresAt: Number(value.expiresAt) }
      : null
    const changedUser = !next || !auth || next.userId !== auth.userId
    auth = next
    const waiters = tokenWaiters
    tokenWaiters = []
    for (const resolve of waiters) resolve()
    if (changedUser) {
      // Signed out, or someone else signed in: nothing of the last account's calendar stays.
      events = []
      failures = 0
      starting = null
      closeReminders()
      pushList()
      clearTimeout(fetchTimer)
      fetchTimer = null
    }
    sync(changedUser ? 'sign-in' : '')
  }

  // A token that will last for the next request, asking the page to renew it when needed.
  async function freshToken() {
    if (auth && auth.expiresAt - now() > TOKEN_MARGIN_MS) return auth.accessToken
    if (!auth) return null
    await new Promise((resolve) => {
      tokenWaiters.push(resolve)
      const timer = setTimeout(resolve, TOKEN_WAIT_MS)
      if (timer.unref) timer.unref()
      send('calendar:need-token')
    })
    return auth && auth.expiresAt > now() ? auth.accessToken : null
  }

  // ---------------------------------------------------------------- the events
  function schedule(ms) {
    clearTimeout(fetchTimer)
    fetchTimer = setTimeout(() => { fetchTimer = null; void refresh() }, ms)
    if (fetchTimer.unref) fetchTimer.unref()
  }

  function refresh() {
    if (!active()) return Promise.resolve()
    if (inFlight) return inFlight
    clearTimeout(fetchTimer)
    fetchTimer = null
    lastRefreshAt = now()
    const user = auth.userId
    inFlight = (async () => {
      try {
        const token = await freshToken()
        if (!token) throw new Error('no current sign-in')
        const cfg = await loadConfig()
        const base = String((cfg && cfg.supabaseUrl) || '').replace(/\/+$/, '')
        if (!/^https:\/\//i.test(base) || !cfg.supabaseAnonKey) throw new Error('not configured')
        const res = await fetchImpl(`${base}/rest/v1/rpc/forgenotes_upcoming_events`, {
          method: 'POST',
          headers: { apikey: cfg.supabaseAnonKey, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ p_window: WINDOW }),
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        })
        if (res.status === 401) send('calendar:need-token') // renewed for the next try
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const data = await res.json()
        if (!auth || auth.userId !== user || !active()) return // signed out or switched off meanwhile
        events = cal.normalizeEvents(data)
        if (failures) log(`upcoming meetings loaded again after ${failures} failed tries`)
        failures = 0
        schedule(cal.nextFetchDelay(0, { haveEvents: events.length > 0 }))
        tick()
      } catch (e) {
        if (!active() || !auth || auth.userId !== user) return
        failures += 1
        // Once per run of failures, never the token or the answer's body.
        if (failures === 1) log(`upcoming meetings not loaded (${String((e && e.message) || e).slice(0, 120)}); trying again later`)
        schedule(cal.nextFetchDelay(failures))
      }
    })().finally(() => { inFlight = null })
    return inFlight
  }

  // Ask again now, unless it was asked very recently (window focus).
  function refreshSoon(minGapMs = 0) {
    if (!active()) return
    if (minGapMs && now() - lastRefreshAt < minGapMs && now() >= lastRefreshAt) return
    void refresh()
  }

  // Timers run only while there is a sign-in and reminders are on.
  function sync(reason) {
    if (active()) {
      if (!tickTimer) {
        tickTimer = setInterval(tick, TICK_MS)
        if (tickTimer.unref) tickTimer.unref()
      }
      if (reason || (!fetchTimer && !inFlight)) void refresh()
      return
    }
    clearInterval(tickTimer)
    tickTimer = null
    clearTimeout(fetchTimer)
    fetchTimer = null
    events = []
    closeReminders()
    pushList()
  }

  // ---------------------------------------------------------------- every tick
  function tick() {
    const t = now()
    noteRecording(recording())
    if (starting && (t - starting.at > START_ANSWER_MS || t < starting.at)) starting = null
    pushList()
    // A meeting that moved, was cancelled or ended takes its reminder with it.
    for (const key of [...reminders.keys()]) {
      const event = findEvent(key)
      if (!event || t >= event.endsAt) closeReminder(key)
    }
    const decision = cal.decide({ now: t, events, signedIn: active(), recording: recording() || Boolean(starting), settings, handled })
    if (!decision.action) return decision
    markHandled(decision.covered)
    if (decision.action === 'remind') remind(decision.event, decision.key)
    else startRecording(decision.event, decision.key, 'auto')
    return decision
  }

  function noteRecording(value) {
    if (recordingNow && !value) closeAuto()
    recordingNow = value
  }

  // ---------------------------------------------------------------- the window's list
  function formatTime(ms) {
    const d = new Date(ms)
    const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
    return d.toDateString() === new Date(now()).toDateString() ? time : `Tomorrow, ${time}`
  }

  function pushList() {
    const t = now()
    const list = active()
      ? cal.upcoming(events, t).map((e) => ({
        key: cal.occurrenceKey(e),
        title: e.title || 'Untitled meeting',
        when: cal.whenLabel(e, t, formatTime),
      }))
      : []
    const text = JSON.stringify(list)
    if (text === lastList) return
    lastList = text
    send('calendar:upcoming', list)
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

  function remind(event, key) {
    closeReminder(key)
    const note = notify(cal.reminderText(event), {
      actions: [cal.reminderText(event).action],
      onAction: () => recordFromPrompt(key),
      onClick: () => openFor(key),
    })
    if (!note) return
    reminders.set(key, note)
    note.on('close', () => { if (reminders.get(key) === note) reminders.delete(key) })
    log(`reminded about a meeting starting ${new Date(event.startsAt).toISOString()}`)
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
  // Record, from a reminder or the window's list. A meeting that is over, a recording that
  // already runs or a signed-out app only brings the window forward.
  function recordFromPrompt(key) {
    const event = findEvent(key)
    if (!event || !cal.canRecordNow({ event, now: now(), signedIn: active(), recording: recording() || Boolean(starting) })) {
      showMain()
      return false
    }
    return startRecording(event, key, 'prompt')
  }

  // The reminder itself (not its button): the window, with the meeting's title ready.
  function openFor(key) {
    closeReminder(key)
    showMain()
    const event = findEvent(key)
    if (event && !recording()) send('shell:command', { type: 'calendar-open', title: event.title, source: event.source })
  }

  function startRecording(event, key, origin) {
    if (!window() || !auth) return false
    markHandled([key])
    closeReminder(key)
    starting = { key, event, origin, at: now() }
    if (origin !== 'auto') showMain()
    send('shell:command', { type: 'calendar-record', key, title: event.title, source: event.source })
    log(`${origin === 'auto' ? 'starting a recording by itself' : 'starting a recording from a reminder'} for a meeting starting ${new Date(event.startsAt).toISOString()}`)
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
      const text = cal.startedText(event)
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
    if (origin === 'auto' && result.reason === 'failed') notify(cal.startFailedText(event), { onClick: () => showMain() })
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
    recordFromPrompt(key)
  })
  // The recorder's state, as the shell hears it: a recording that ends takes its
  // "Recording started" notification with it.
  ipcMain.on('shell:state', (event, next) => {
    if (!isRecorderFrame(event.senderFrame) || !next || typeof next !== 'object') return
    noteRecording(Boolean(next.recording))
  })
  // request: nothing (read), or { remind, autoStart }.
  handle('calendar:settings', (_event, request) => {
    if (request && typeof request === 'object') {
      const next = { ...settings }
      if (typeof request.remind === 'boolean') next.remind = request.remind
      if (typeof request.autoStart === 'boolean') next.autoStart = request.autoStart
      const before = settings
      settings = cal.normalizeSettings(next)
      writeJson(settingsFile, settings)
      if (before.remind !== settings.remind) sync(settings.remind ? 'turned on' : '')
      else pushList()
    }
    return { ...settings }
  })

  return {
    // The window gained focus: worth asking again (at most once a minute).
    focused: () => refreshSoon(FOCUS_REFRESH_MS),
    // The computer woke up: the events may be stale and a meeting may be starting.
    resumed: () => { refreshSoon(); tick() },
    stop: () => {
      stopped = true
      sync('')
      closeAuto()
    },
    // For tests.
    tick,
    refresh,
    state: () => ({ settings: { ...settings }, events: events.slice(), handled: new Map(handled), auth: Boolean(auth), failures, starting, reminders: reminders.size, auto: Boolean(autoRecording) }),
  }
}

module.exports = { createCalendarService, TICK_MS }
