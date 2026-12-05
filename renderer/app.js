// ForgeNotes Recorder — renderer. Captures mic + system audio as separate tracks,
// then drives the SAME create-session -> upload-file -> finalize-session flow the
// web app uses. To support long meetings, each track is recorded as a series of
// ~1-minute SEGMENTS (seq 0,1,2,…) — the transcription worker concatenates them —
// so no single uploaded file ever hits the storage/edge size ceiling. Recordings
// are always saved locally first, so a failed upload is retryable and never lost.
//
// Time: the recording's clock (capture-clock.js) stops while paused and while the computer
// sleeps, so segment offsets and durations count captured audio only; a suspend ends the
// segment and a resume starts a new one. The true start and end are kept with the local
// recording and sent as started_at / ended_at, however late the upload is.
// Stop on silence (silence.js): off unless the person turned it on.
// Mute my microphone (mic-mute.js): Online call recordings only; the call audio goes on.
'use strict'

const $ = (id) => document.getElementById(id)
const show = (id) => $(id).classList.remove('hidden')
const hide = (id) => $(id).classList.add('hidden')

const ROTATE_MS = 60 * 1000 // segment length — keeps each uploaded file small
const HEARTBEAT_MS = 500 // the timer display and the recording clock's sleep check

// Played once through the default audio output when a recording starts. The wording must
// match the pre-rendered clips in renderer/announce/ ("phrase" in voices.json).
const ANNOUNCE_TEXT = 'This meeting is being recorded.'
const ANNOUNCE_KEY = 'fn_announce_recording' // localStorage: 'false' = off, anything else = on
const ANNOUNCE_VOICE_KEY = 'fn_announce_voice' // localStorage: a voice id from voices.json
const ANNOUNCE_VOICES_WAIT_MS = 1000 // longest the announcement waits for the voice list
const ANNOUNCE_START_TIMEOUT_MS = 5000 // the clip never started playing — tell the user

let CFG = null
let analytics = null
let auth = null // { access_token, refresh_token, expires_at(ms), email, mfaVerified }
let authSession = null
let localMode = false // true only when the user explicitly chose "Record without signing in"
let rec = null // active recording state
let startingRecording = false // re-entrancy guard while startRecording() awaits picker/devices
let preflightMeter = null // live mic meter used by the pre-record device check
let preflightGeneration = 0 // invalidates stale in-flight runPreflight() device probes
let announceVoices = { voices: [], defaultId: '' } // from renderer/announce/voices.json
let announceVoicesLoaded = Promise.resolve() // settles once the voice list has been read
let announceClip = null // the announcement or preview clip that is playing, if any
let startMuted = false // the setting "Start with my microphone muted"
let armedMute = false // the next recording starts muted (the setting, or Mute pressed before Start)

function currentRecordingScope() {
  if (auth && auth.mfaVerified && auth.user_id) return auth.user_id
  if (localMode) return 'local'
  return null
}

function applyAutoUploadPreference() {
  const el = $('auto-upload')
  if (!el) return
  el.checked = auth && auth.mfaVerified && auth.user_id
    ? FnAuthSession.readAutoUpload(prefs(), auth.user_id)
    : false
}

// ---------------------------------------------------------------- boot
async function boot() {
  CFG = await window.desktop.getConfig()
  const verEl = $('app-version')
  if (verEl && CFG.version) verEl.textContent = `v${CFG.version}`
  authSession = FnAuthSession.createAuthSession({
    refreshFetch: fetchRefreshToken,
    persistToken: (token) => window.desktop.secureSet(token),
    clearToken: () => window.desktop.secureClear(),
  })
  analytics = FnAnalytics.createAnalytics({ rpc: callRpc, platform: 'windows', version: CFG.version || 'unknown' })
  $('analytics-choice').addEventListener('change', async event => {
    const desired = event.target.checked
    event.target.disabled = true
    try { event.target.checked = await analytics.setEnabled(desired); $('analytics-status').textContent = 'Account preference saved.' }
    catch { event.target.checked = false; $('analytics-status').textContent = 'Could not save. Analytics is off on this device; retry to update your account.' }
    finally { event.target.disabled = false }
  })
  wireEvents()
  await window.desktop.setRecordingAccount?.(null)
  if (CFG._parseError || !CFG.supabaseUrl || !CFG.supabaseAnonKey) {
    if (CFG._parseError) {
      const detail = document.querySelector('#config-error p')
      if (detail) {
        detail.textContent = `${CFG._parseError}. Open config.json and make sure every value, especially the publishable key, is wrapped in double quotes, then restart.`
      }
    }
    show('config-error')
    show('login-view')
    $('login-btn').disabled = true
    await refreshPending()
    return
  }
  const refresh = await window.desktop.secureGet()
  void refreshSsoAvailability()
  if (refresh) {
    try {
      await refreshSession(refresh, { pendingMfa: true, bumpGeneration: true })
      await enterRecorderOrMfa({ fromBoot: true })
    } catch {
      auth = null
      show('login-view')
    }
  } else {
    show('login-view')
  }
  await refreshPending()
}

// ---------------------------------------------------------------- auth (GoTrue REST)
async function signIn(email, password) {
  let res
  try {
    res = await fetch(`${CFG.supabaseUrl}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: { apikey: CFG.supabaseAnonKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    })
  } catch {
    throw new Error(FnSignIn.OFFLINE)
  }
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    // The server's own words go to the log for support; the person gets FnSignIn's copy.
    await diag(['sign-in refused: HTTP', res.status, data.error_code, data.msg || data.error_description || data.message].filter(Boolean).join(' '))
    throw new Error(FnSignIn.signInFailureMessage(res.status, data))
  }
  localMode = false
  setAuth(data, { pendingMfa: true, bumpGeneration: true })
}

async function fetchRefreshToken(refreshToken) {
  const res = await fetch(`${CFG.supabaseUrl}/auth/v1/token?grant_type=refresh_token`, {
    method: 'POST',
    headers: { apikey: CFG.supabaseAnonKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: refreshToken }),
  })
  const data = await res.json().catch(() => ({}))
  // A refused key is this build's problem, not the session's: say so instead of "session_expired".
  if (FnSignIn.isAppKeyRefused(res.status, data)) throw new Error(FnSignIn.APP_KEY_REFUSED)
  if (!res.ok || !data.access_token) throw new Error('session_expired')
  return data
}

async function refreshSession(refreshToken, opts = {}) {
  const updated = await authSession.refresh(refreshToken, opts)
  auth = updated
  if (!opts.pendingMfa && updated && updated.mfaVerified) {
    await publishAuthenticatedSidecars()
  }
  return updated
}

async function publishAuthenticatedSidecars() {
  if (!auth || !auth.mfaVerified) return
  await window.desktop.setRecordingAccount?.(auth.user_id || null)
  applyAutoUploadPreference()
  pushCalendarAuth()
  void loadCalendarSettings()
  window.desktop.noteAccount?.(auth.user_id || null)
  scheduleNoteSnapshot(1500)
  void analytics?.identify(auth.user_id).then(value => { $('analytics-choice').checked = value })
  await refreshPending()
}

function setAuth(data, { pendingMfa = false, bumpGeneration = false } = {}) {
  auth = authSession.setAuth(data, { pendingMfa, bumpGeneration })
  if (!pendingMfa) {
    void publishAuthenticatedSidecars()
  }
}

let pendingMfaFactorId = null
let mfaRecoveryMode = false

function setMfaRecoveryMode(useRecovery) {
  mfaRecoveryMode = Boolean(useRecovery)
  hide('mfa-error')
  if (mfaRecoveryMode) {
    $('mfa-title').textContent = 'Use a recovery code'
    $('mfa-subtitle').textContent = 'Enter one of your 10-character recovery codes. Redeeming it removes your lost authenticator app so you can set up a new one.'
    hide('mfa-totp-field')
    show('mfa-recovery-field')
    $('mfa-verify-btn').textContent = 'Verify recovery code'
    $('mfa-toggle-mode-btn').textContent = 'Back to authenticator code'
    $('mfa-recovery-code').focus()
  } else {
    $('mfa-title').textContent = 'Two-factor verification'
    $('mfa-subtitle').textContent = 'Open your authenticator app and enter the 6-digit code for your account.'
    show('mfa-totp-field')
    hide('mfa-recovery-field')
    $('mfa-verify-btn').textContent = 'Verify'
    $('mfa-toggle-mode-btn').textContent = 'Use a recovery code instead'
    $('mfa-code').focus()
  }
}

async function enterRecorderOrMfa({ fromBoot = false } = {}) {
  if (!auth?.access_token) {
    await enterRecorder()
    return
  }
  const gen = authSession.generation()
  const check = await FnMfa.checkMfaGate({
    supabaseUrl: CFG.supabaseUrl,
    anonKey: CFG.supabaseAnonKey,
    accessToken: auth.access_token,
  })
  if (gen !== authSession.generation() || !auth) return
  if (check.gate === 'error') {
    pendingMfaFactorId = null
    hide('login-view')
    hide('recorder-view')
    hide('mfa-view')
    $('mfa-enroll-error').textContent = check.error || 'Could not verify two-factor status. Check your connection and try again.'
    show('mfa-enroll-error')
    show('mfa-enroll-view')
    return
  }
  if (check.gate === 'verify') {
    if (fromBoot) await window.desktop.secureClear()
    await window.desktop.setRecordingAccount?.(null)
    pendingMfaFactorId = check.factorId
    hide('login-view')
    hide('recorder-view')
    hide('mfa-enroll-view')
    $('mfa-code').value = ''
    $('mfa-recovery-code').value = ''
    setMfaRecoveryMode(false)
    if (!pendingMfaFactorId) {
      $('mfa-error').textContent = 'Could not load your authenticator info. Click Verify to retry, or use a recovery code.'
      show('mfa-error')
    }
    show('mfa-view')
    return
  }
  if (check.gate === 'enroll') {
    if (fromBoot) await window.desktop.secureClear()
    await window.desktop.setRecordingAccount?.(null)
    pendingMfaFactorId = null
    hide('login-view')
    hide('recorder-view')
    hide('mfa-view')
    hide('mfa-enroll-error')
    show('mfa-enroll-view')
    return
  }
  pendingMfaFactorId = null
  $('mfa-code').value = ''
  $('mfa-recovery-code').value = ''
  hide('mfa-view')
  hide('mfa-enroll-view')
  auth = await authSession.completeMfa()
  await publishAuthenticatedSidecars()
  await enterRecorder()
}

async function getToken() {
  if (!auth) throw new Error('Not signed in')
  // Compatibility for runtime tests that inject a synthetic `auth` object directly.
  if (authSession && authSession.get() === auth) {
    const token = await authSession.getToken()
    auth = authSession.get()
    return token
  }
  if (Date.now() > auth.expires_at - 60000) await refreshSession(auth.refresh_token)
  return auth.access_token
}

let ssoWaiting = false

function setSsoWaiting(waiting) {
  ssoWaiting = Boolean(waiting)
  if (ssoWaiting) show('sso-waiting')
  else hide('sso-waiting')
  $('login-btn').disabled = ssoWaiting
  $('sso-btn').disabled = ssoWaiting
  if ($('google-btn')) $('google-btn').disabled = ssoWaiting
  if ($('apple-btn')) $('apple-btn').disabled = ssoWaiting
  $('login-email').disabled = ssoWaiting
  $('login-password').disabled = ssoWaiting
}

function cancelSsoIfWaiting() {
  if (!ssoWaiting) return
  setSsoWaiting(false)
  void window.desktop.ssoCancel?.()
}

let ssoEnabledOnServer = false

async function refreshSsoAvailability() {
  try {
    const res = await window.desktop.ssoAvailable?.()
    ssoEnabledOnServer = res?.available === true
    if (ssoEnabledOnServer) show('sso-btn')
    else hide('sso-btn')
  } catch {
    ssoEnabledOnServer = false
    hide('sso-btn')
  }
  try {
    const providers = await window.desktop.oauthProviders?.()
    if ($('google-btn')) {
      if (providers?.google === true) show('google-btn')
      else hide('google-btn')
    }
    if ($('apple-btn')) {
      if (providers?.apple === true) show('apple-btn')
      else hide('apple-btn')
    }
  } catch {
    if ($('google-btn')) hide('google-btn')
    if ($('apple-btn')) hide('apple-btn')
  }
}

async function signOut() {
  cancelSsoIfWaiting()
  analytics?.reset()
  $('analytics-choice').checked = false
  if ($('login-password')) $('login-password').value = ''
  if ($('mfa-code')) $('mfa-code').value = ''
  if ($('mfa-recovery-code')) $('mfa-recovery-code').value = ''
  localMode = false
  if (authSession) await authSession.signOut()
  else await window.desktop.secureClear()
  auth = null
  applyAutoUploadPreference()
  screenVideoPlan = false
  renderScreenVideo()
  renderSilenceSetting(FnSilence.SILENCE_DEFAULT_MINUTES)
  renderCalendarSettings({ remind: true, autoStart: false })
  pushCalendarAuth()
  window.desktop.noteAccount?.(null)
  window.desktop.noteSnapshot?.([])
  await window.desktop.setRecordingAccount?.(null)
  stopLocalPlayback()
  stopPreflightMeter()
  pendingMfaFactorId = null
  hide('recorder-view')
  hide('mfa-view')
  hide('mfa-enroll-view')
  show('login-view')
  renderMute()
  await refreshPending()
}

// ---------------------------------------------------------------- edge fn call
async function callFn(name, options = {}) {
  return analytics.operation(name, () => callFnRaw(name, options))
}

async function callFnRaw(name, { body, formData } = {}) {
  const token = await getToken()
  const headers = { apikey: CFG.supabaseAnonKey, Authorization: `Bearer ${token}` }
  if (!formData) headers['Content-Type'] = 'application/json'
  const res = await fetch(`${CFG.supabaseUrl}/functions/v1/${name}`, {
    method: 'POST',
    headers,
    body: formData || JSON.stringify(body || {}),
  })
  const text = await res.text()
  let data = {}
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    data = { raw: text }
  }
  if (!res.ok) {
    // Surface the server's detail (e.g. the real Storage error) and keep the HTTP status
    // on the error so the upload loop can tell a 4xx rejection from a retryable 5xx.
    // A non-JSON body means the response came from an upstream proxy/WAF, not ForgeNotes —
    // include a text snippet of it (e.g. a Cloudflare block page with its Ray ID).
    const rawSnippet = data.raw
      ? String(data.raw).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140)
      : ''
    const message = data.detail
      ? `${data.error || 'error'}: ${data.detail}`
      : (data.error || data.message || `${name} failed (${res.status})${rawSnippet ? `: ${rawSnippet}` : ''}`)
    const err = new Error(message)
    err.httpStatus = res.status
    throw err
  }
  return data
}

// ---------------------------------------------------------------- database function call
// PostgREST RPC as the signed-in person (the capture setting lives behind two of these).
async function callRpc(name, args, expectedUser) {
  const token = await getToken()
  if (expectedUser && auth?.user_id !== expectedUser) throw new Error('Account changed')
  const res = await fetch(`${CFG.supabaseUrl}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: { apikey: CFG.supabaseAnonKey, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args || {}),
  })
  const data = await res.json().catch(() => null)
  if (!res.ok) {
    const err = new Error((data && (data.message || data.error)) || `${name} failed (${res.status})`)
    err.httpStatus = res.status
    throw err
  }
  return data
}

// ---------------------------------------------------------------- the latest notes
// The popover (and on macOS the widget) show the few latest notes. Only an id, a one-line
// title and a time leave this page. Asked for after sign-in, after a note is uploaded, and
// every ten minutes while signed in; a failure leaves what was shown.
let noteSnapshotTimer = null
function scheduleNoteSnapshot(delayMs) {
  clearTimeout(noteSnapshotTimer)
  noteSnapshotTimer = setTimeout(refreshNoteSnapshot, delayMs)
}
async function refreshNoteSnapshot() {
  if (!auth || !window.desktop.noteSnapshot) return
  const user = auth.user_id
  try {
    const page = await callRpc('forgenotes_notes_page', { p_view: 'all', p_project_id: null, p_tag: null, p_query: null, p_limit: 5, p_offset: 0 }, user)
    if (!auth || auth.user_id !== user) return
    const rows = Array.isArray(page && page.rows) ? page.rows : []
    window.desktop.noteSnapshot(rows.map((row) => ({
      id: row.id,
      // A note with no title is named by its first line.
      title: String(row.title || '').trim() || String(row.preview || '').split('\n').map((line) => line.trim()).find(Boolean) || '',
      at: row.last_entry_at,
    })))
  } catch {
    // offline, or the session is being renewed: the next tick tries again
  }
}
setInterval(() => { if (auth) void refreshNoteSnapshot() }, 10 * 60 * 1000)

// ---------------------------------------------------------------- quick notes
// The shell keeps a quick note on this computer the moment it is written, then hands it
// here to upload, one at a time. It is answered either way; the shell removes its copy only
// on "ok", and tries again later otherwise. The note's ref makes a repeat harmless: the
// server stores one note per ref.
window.desktop.onShellCommand?.(async (command) => {
  if (!command || command.type !== 'note' || typeof command.ref !== 'string' || typeof command.text !== 'string') return
  const answer = (ok, reason) => window.desktop.noteResult?.({ ref: command.ref, ok, reason })
  if (!auth) { answer(false, 'signed_out'); return }
  try {
    await callRpc('forgenotes_note_capture', { p_text: command.text, p_client_ref: command.ref, p_source: 'windows' })
    answer(true)
    // The new note belongs in the list the popover shows.
    scheduleNoteSnapshot(800)
  } catch (e) {
    // No status: the request never got an answer (offline, or the sign-in could not be renewed).
    answer(false, e && e.httpStatus ? `${e.httpStatus} ${String(e.message || '').slice(0, 60)}` : 'offline')
  }
})

// ---------------------------------------------------------------- calendar prompt to record
// main (calendar-service.js) reads the signed-in person's upcoming meetings, reminds them a
// minute before one starts and, if they chose it, starts recording by itself. It needs the
// sign-in this page holds: the access token is handed over whenever it changes, and renewed
// when main asks. Main asks this page to record (calendar-record) exactly as Start would, in
// the Online call setup with the meeting's title, and is told whether it started.
function pushCalendarAuth() {
  const value = auth && auth.mfaVerified && auth.user_id && auth.access_token
    ? { userId: auth.user_id, accessToken: auth.access_token, expiresAt: auth.expires_at }
    : null
  try { window.desktop.calendarAuth?.(value) } catch { /* the calendar is a convenience */ }
  renderCalendarGroup()
}

window.desktop.onCalendarNeedToken?.(() => {
  if (!auth || !auth.mfaVerified) { pushCalendarAuth(); return }
  // getToken renews a token close to expiry, and setAuth hands the new one over.
  getToken().then(() => pushCalendarAuth()).catch(() => {})
})

// The Record pane, in the Online call setup, titled after the meeting. Nothing changes while
// a recording runs.
function prepareFromCalendar(command) {
  if (rec) return
  $('new-rec').click() // layout.js: show the Record pane
  setCaptureProfile('remote_dual_track', { check: false })
  const source = typeof command.source === 'string' ? command.source : ''
  if (source && [...$('source').options].some((option) => option.value === source)) $('source').value = source
  $('title').value = String(command.title || '').slice(0, 200)
  $('title').dispatchEvent(new Event('input'))
}

let calendarStarting = false
async function recordFromCalendar(command) {
  const answer = (ok, reason) => { try { window.desktop.calendarResult?.({ key: command.key, ok, reason }) } catch { /* main stops waiting */ } }
  if (!auth || !auth.mfaVerified) { answer(false, 'signed_out'); return }
  if (rec || calendarStarting) { answer(false, 'busy'); return }
  if ($('recorder-view').classList.contains('hidden')) { answer(false, 'not_ready'); return }
  calendarStarting = true
  try {
    prepareFromCalendar(command)
    await startRecording()
  } catch (e) {
    void diag(`calendar: the recording could not start: ${(e && e.message) || e}`)
  } finally {
    calendarStarting = false
  }
  answer(Boolean(rec), rec ? undefined : 'failed')
}

window.desktop.onShellCommand?.((command) => {
  if (!command || typeof command.type !== 'string' || typeof command.title !== 'string') return
  if (command.type === 'calendar-record' && typeof command.key === 'string') void recordFromCalendar(command)
  else if (command.type === 'calendar-open' && auth && !$('recorder-view').classList.contains('hidden')) prepareFromCalendar(command)
})

// The next few meetings, under New Recording, each with Record. Main sends the list (it is
// empty while signed out, with reminders off, or without a connected calendar).
function renderUpcoming(list) {
  const items = auth && auth.mfaVerified && Array.isArray(list) ? list.slice(0, 3) : []
  const ul = $('upcoming-list')
  ul.replaceChildren()
  for (const item of items) {
    if (!item || typeof item.key !== 'string') continue
    const li = document.createElement('li')
    li.className = 'row up-row'
    const txt = document.createElement('span'); txt.className = 'txt'
    const title = document.createElement('span'); title.className = 't clip'
    title.textContent = String(item.title || 'Untitled meeting')
    title.title = title.textContent
    const when = document.createElement('span'); when.className = 'm clip'
    when.textContent = String(item.when || '')
    txt.append(title, when)
    const record = document.createElement('button')
    record.type = 'button'
    record.className = 'btn up-rec'
    record.textContent = 'Record'
    record.setAttribute('aria-label', `Record ${title.textContent}`)
    record.onclick = () => window.desktop.calendarRecord?.(item.key)
    li.append(txt, record)
    ul.appendChild(li)
  }
  $('upcoming').classList.toggle('hidden', !ul.children.length)
}
window.desktop.onCalendarUpcoming?.(renderUpcoming)

// Settings: reminders (on unless turned off) and auto-start (off unless turned on), kept on
// this computer. Shown only while signed in: the calendar belongs to the account.
function renderCalendarSettings(value) {
  if (!value) return
  $('cal-remind').checked = value.remind !== false
  $('cal-auto').checked = value.autoStart === true
  $('cal-auto').disabled = value.remind === false
  $('cal-auto-row').classList.toggle('dim', value.remind === false)
}

function renderCalendarGroup() {
  const authed = Boolean(auth && auth.mfaVerified)
  const group = $('calendar-group')
  if (group) group.classList.toggle('hidden', !authed)
  if (!authed) renderUpcoming([])
}

async function saveCalendarSettings(change) {
  try {
    renderCalendarSettings(await window.desktop.calendarSettings(change))
  } catch {
    // main could not answer: show what it has
    void loadCalendarSettings()
  }
}

async function loadCalendarSettings() {
  try { renderCalendarSettings(await window.desktop.calendarSettings()) } catch { /* the defaults stay shown */ }
}

// ---------------------------------------------------------------- recorder view
async function enterRecorder() {
  cancelSsoIfWaiting()
  hide('login-view')
  show('recorder-view')
  $('account-email').textContent = auth?.email || 'Recording locally'
  $('signout-btn').textContent = auth ? 'Sign out' : 'Sign in'
  void loadSilenceSetting()
  void loadScreenVideoPlan()
  renderMute()
  await populateMics()
  runPreflight()
}

// ---------------------------------------------------------------- stop on silence: the setting
// Stored per account on the server (the web recorder's setting), read here when signed in,
// and the last value seen is kept in localStorage: Start reads that copy and never waits for
// the network. Signed out, a choice is kept on this computer only. With nothing seen, off.
let silenceMinutes = FnSilence.SILENCE_DEFAULT_MINUTES
let silenceRequest = 0 // the newest load or save wins

function prefs() {
  try { return window.localStorage } catch { return null }
}

function renderSilenceSetting(minutes) {
  silenceMinutes = minutes
  const sel = $('silence-minutes')
  sel.replaceChildren()
  for (const option of FnSilence.silenceOptions(minutes)) {
    const opt = document.createElement('option')
    opt.value = String(option.minutes)
    opt.textContent = option.label
    sel.appendChild(opt)
  }
  sel.value = String(minutes)
  const more = $('silence-more')
  if (minutes > 0) {
    more.textContent = 'The question comes as a chime, a notification and the window title. A very quiet voice, ' +
      'or a voice over a steady noise such as a fan, can be taken for silence, which is why it always asks first. ' +
      'Pausing a recording is not silence. ' +
      (auth ? 'Your choice is kept with your account, so it also applies when you record on the web.' : 'While you are signed out it is kept on this computer.')
    show('silence-more')
  } else {
    hide('silence-more')
  }
}

function setSilenceMessage(text, ok) {
  const el = $('silence-message')
  if (!text) {
    el.textContent = ''
    hide('silence-message')
    return
  }
  el.textContent = text
  el.classList.toggle('saved-ok', ok)
  el.classList.toggle('saved-error', !ok)
  show('silence-message')
}

async function loadSilenceSetting() {
  const request = ++silenceRequest
  hide('silence-load-failed')
  const cached = FnSilence.readCachedSilenceMinutes(prefs())
  if (!auth || !CFG || !CFG.supabaseUrl) {
    renderSilenceSetting(cached)
    return
  }
  try {
    const minutes = FnSilence.silenceMinutesFrom(await callRpc('forgenotes_capture_settings'))
    if (request !== silenceRequest) return
    FnSilence.cacheSilenceMinutes(minutes, prefs())
    renderSilenceSetting(minutes)
  } catch (e) {
    if (request !== silenceRequest) return
    renderSilenceSetting(cached)
    $('silence-load-text').textContent = 'Your recording setting could not be loaded. Until it can, recordings here ' +
      (cached === 0 ? 'keep going until you stop them.' : `use the choice this app last saw: stop after ${FnSilence.describeDuration(cached * 60000)} of silence.`)
    show('silence-load-failed')
    void diag(`silence setting could not be loaded: ${e.message}`)
  }
}

async function saveSilenceSetting(value) {
  const request = ++silenceRequest
  const previous = silenceMinutes
  const sel = $('silence-minutes')
  sel.disabled = true
  setSilenceMessage('')
  try {
    let saved
    if (auth) {
      saved = FnSilence.silenceMinutesFrom(await callRpc('forgenotes_set_capture_settings', { p_silence_stop_minutes: value }))
    } else {
      saved = FnSilence.normalizeSilenceMinutes(value)
    }
    FnSilence.cacheSilenceMinutes(saved, prefs())
    if (request === silenceRequest) {
      hide('silence-load-failed')
      renderSilenceSetting(saved)
      setSilenceMessage(FnSilence.silenceSettingSentence(saved, { local: !auth, recording: Boolean(rec) }), true)
    }
  } catch (e) {
    if (request === silenceRequest) {
      renderSilenceSetting(previous)
      setSilenceMessage('That setting could not be saved. Try again.', false)
    }
    void diag(`silence setting could not be saved: ${e.message}`)
  } finally {
    sel.disabled = false
  }
}

// ---------------------------------------------------------------- preflight
function captureProfile() {
  return $('mode-room')?.classList.contains('active') ? 'room_single_mic' : 'remote_dual_track'
}

function setCaptureProfile(profile, { syncSource = true, check = true } = {}) {
  const room = profile === 'room_single_mic'
  $('mode-room').classList.toggle('active', room)
  $('mode-online').classList.toggle('active', !room)
  $('system-audio-fields').classList.toggle('hidden', room)
  $('meter-system-row').classList.toggle('hidden', room)
  $('mic-label').textContent = room ? 'Room microphone' : 'Microphone'
  $('cap-mic').textContent = room ? 'Room mic' : 'You'
  // One line each at the narrowest window: scripts/test-layout.cjs measures them.
  $('mode-hint').textContent = room
    ? 'One microphone records everyone in the room.'
    : 'Records you and the call as separate tracks.'
  renderConsentCopy()
  if (syncSource) {
    if (room) $('source').value = 'in_person'
    else if ($('source').value === 'in_person') $('source').value = 'other'
  }
  localStorage.setItem('forgenotes_capture_profile', room ? 'room_single_mic' : 'remote_dual_track')
  renderMute()
  if (check && !rec) runPreflight()
}

// The consent line has to stay truthful: it only promises the spoken notice while the
// "Announce recording aloud" setting is on.
function renderConsentCopy() {
  const room = captureProfile() === 'room_single_mic'
  const el = $('consent-copy')
  el.textContent = announceEnabled()
    ? 'Get consent first. ForgeNotes announces it when you start.'
    : room ? 'Get consent from everyone in the room first.' : 'Get consent from everyone on the call first.'
  // The longer version, for anyone who rests the pointer on the line.
  el.title = announceEnabled()
    ? `ForgeNotes says “${ANNOUNCE_TEXT}” through your speakers when you start. People ${room ? 'in the room' : 'on a call'} only hear it if your speakers are on.`
    : 'The spoken announcement is off (Settings), so nobody is told unless you tell them.'
}

// A pre-record device check: is the mic live (with a level meter to prove it), is a
// call-audio output device present, and is there enough disk for a long meeting? Purely
// informational + reassuring — Start still works; capture errors also surface on Start.
function setPreflightRow(id, state, label, detail) {
  const panel = $('preflight-results')
  let row = document.getElementById(`pf-${id}`)
  if (!row) {
    row = document.createElement('li')
    row.id = `pf-${id}`
    row.innerHTML = '<span class="pf-ic"></span><span class="pf-body"><span class="pf-label"></span><span class="pf-detail"></span></span>'
    panel.appendChild(row)
  }
  row.className = `pf-row ${state}`
  row.querySelector('.pf-ic').textContent = { checking: '…', ok: '✓', warn: '!', fail: '✕', skip: '–' }[state] || '…'
  row.querySelector('.pf-label').textContent = label
  row.querySelector('.pf-detail').textContent = detail
  renderMute()
}

function clearPreflightMeter() {
  if (preflightMeter) { preflightMeter.stop(); preflightMeter = null }
}

function stopPreflightMeter() {
  preflightGeneration += 1
  clearPreflightMeter()
}

function startPreflightMeter(stream) {
  clearPreflightMeter()
  let ctx
  try { ctx = new AudioContext() } catch { return }
  const src = ctx.createMediaStreamSource(stream)
  const analyser = ctx.createAnalyser()
  analyser.fftSize = 512
  src.connect(analyser)
  const data = new Uint8Array(analyser.fftSize)
  let raf = 0
  const tick = () => {
    analyser.getByteTimeDomainData(data)
    let sum = 0
    for (const v of data) { const x = (v - 128) / 128; sum += x * x }
    const level = Math.min(100, Math.round(Math.sqrt(sum / data.length) * 280))
    const el = $('pf-meter-fill')
    if (el) el.style.width = `${level}%`
    raf = requestAnimationFrame(tick)
  }
  tick()
  show('pf-meter')
  preflightMeter = {
    stop() {
      if (raf) cancelAnimationFrame(raf)
      ctx.close().catch(() => {})
      stream.getTracks().forEach((t) => t.stop())
      const el = $('pf-meter-fill')
      if (el) el.style.width = '0%'
      hide('pf-meter')
    },
  }
}

async function runPreflight() {
  if (rec || startingRecording) return // don't probe devices mid-recording
  const gen = ++preflightGeneration
  const stale = () => gen !== preflightGeneration || Boolean(rec) || startingRecording || $('recorder-view').classList.contains('hidden')
  clearPreflightMeter()
  setPreflightRow('mic', 'checking', 'Microphone', 'Checking…')
  setPreflightRow('output', 'checking', 'Call audio output', 'Checking…')
  setPreflightRow('disk', 'checking', 'Disk space', 'Checking…')

  // Mic: open the selected device and run a live meter so the user can SEE input.
  try {
    const micId = $('mic').value
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { deviceId: micId ? { exact: micId } : undefined, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    })
    if (stale()) {
      stream.getTracks().forEach((t) => t.stop())
      return
    }
    startPreflightMeter(stream)
    setPreflightRow('mic', 'ok', 'Microphone', 'Speak and watch the level move.')
  } catch (e) {
    if (stale()) return
    setPreflightRow('mic', 'fail', 'Microphone', `Not available (${e.name || e.message}). Allow microphone access in Windows Settings → Privacy → Microphone, then re-check.`)
  }

  if (stale()) return
  if (captureProfile() === 'room_single_mic') {
    setPreflightRow('output', 'ok', 'Recording setup', 'Room microphone only. Call audio is not needed.')
  } else {
    // Output device: needed so system/call audio can be captured (loopback) at Start.
    try {
      const outs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput')
      if (stale()) return
      if (outs.length) setPreflightRow('output', 'ok', 'Call audio output', 'The call must play through your default Windows output device.')
      else setPreflightRow('output', 'warn', 'Call audio output', 'No output device detected. Call audio may not be recorded.')
    } catch {
      if (stale()) return
      setPreflightRow('output', 'warn', 'Call audio output', 'Could not check output devices.')
    }
  }

  if (stale()) return
  // Disk space on the recordings volume (long meetings write a lot before upload).
  try {
    const info = await window.desktop.diskFree()
    if (stale()) return
    if (info && typeof info.freeBytes === 'number') {
      const gb = info.freeBytes / (1024 ** 3)
      const label = `${gb.toFixed(1)} GB free`
      if (gb >= 2) setPreflightRow('disk', 'ok', 'Disk space', `${label}: plenty for a long meeting.`)
      else if (gb >= 0.5) setPreflightRow('disk', 'warn', 'Disk space', `${label}: enough for a short meeting. Free up space for long calls.`)
      else setPreflightRow('disk', 'fail', 'Disk space', `${label}: too low. Free up space before recording.`)
    } else {
      setPreflightRow('disk', 'skip', 'Disk space', 'Could not read free space (recording still works).')
    }
  } catch {
    if (stale()) return
    setPreflightRow('disk', 'skip', 'Disk space', 'Could not read free space (recording still works).')
  }
}

async function populateMics() {
  const sel = $('mic')
  try {
    // One permission grant so enumerateDevices returns labels.
    const probe = await navigator.mediaDevices.getUserMedia({ audio: true })
    probe.getTracks().forEach((t) => t.stop())
  } catch {
    // continue; the device may still be selectable by default
  }
  const devices = await navigator.mediaDevices.enumerateDevices()
  const mics = devices.filter((d) => d.kind === 'audioinput')
  sel.innerHTML = ''
  if (!mics.length) {
    const opt = document.createElement('option')
    opt.value = ''
    opt.textContent = 'Default microphone'
    sel.appendChild(opt)
    return
  }
  mics.forEach((d, i) => {
    const opt = document.createElement('option')
    opt.value = d.deviceId
    opt.textContent = d.label || `Microphone ${i + 1}`
    sel.appendChild(opt)
  })
}

// ---------------------------------------------------------------- capture
function pickMime() {
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus']
  for (const m of candidates) {
    if (window.MediaRecorder && MediaRecorder.isTypeSupported(m)) return m
  }
  return ''
}

// The longest stretch one stop-on-silence reading can cover (0.68 s at 48 kHz).
const ROOM_SAMPLES = 32768

// Live RMS meters so you can SEE whether each track is actually receiving audio. Also the
// room's level for stop on silence (read: every captured track, from the audio that arrived
// since the previous reading) and the chime that goes with the "Still there?" question.
function setupMeters(micStream, systemStream) {
  let ctx
  try {
    ctx = new AudioContext()
  } catch {
    return { stop() {}, replace() {}, read() { return null }, chime() {}, audioMs() { return undefined } }
  }
  const make = (stream, fillId, track) => {
    if (!stream) return null
    const src = ctx.createMediaStreamSource(stream)
    const analyser = ctx.createAnalyser()
    analyser.fftSize = 512
    src.connect(analyser)
    const room = ctx.createAnalyser()
    room.fftSize = ROOM_SAMPLES
    src.connect(room)
    return { src, analyser, data: new Uint8Array(analyser.fftSize), fillId, track, room, samples: new Float32Array(room.fftSize) }
  }
  const meters = [make(micStream, 'meter-mic', 'mic'), make(systemStream, 'meter-system', 'system')].filter(Boolean)
  let readAt = ctx.currentTime
  let raf = 0
  const tick = () => {
    for (const m of meters) {
      m.analyser.getByteTimeDomainData(m.data)
      let sum = 0
      for (const v of m.data) {
        const x = (v - 128) / 128
        sum += x * x
      }
      const level = Math.min(100, Math.round(Math.sqrt(sum / m.data.length) * 280))
      const el = document.getElementById(m.fillId)
      if (el) el.style.width = `${level}%`
    }
    raf = requestAnimationFrame(tick)
  }
  tick()
  return {
    stop() {
      if (raf) cancelAnimationFrame(raf)
      ctx.close().catch(() => {})
      for (const id of ['meter-mic', 'meter-system']) {
        const el = document.getElementById(id)
        if (el) el.style.width = '0%'
      }
    },
    replace(track, stream) {
      const idx = meters.findIndex((m) => m.track === track)
      if (idx >= 0) {
        try { meters[idx].src.disconnect() } catch { /* already disconnected */ }
        meters.splice(idx, 1)
      }
      const fillId = track === 'system' ? 'meter-system' : 'meter-mic'
      if (!stream) {
        const el = document.getElementById(fillId)
        if (el) el.style.width = '0%'
        return
      }
      try {
        const next = make(stream, fillId, track)
        if (next) meters.push(next)
      } catch { /* meter tap is non-fatal */ }
    },
    // The audio clock in ms: it advances only while audio flows (not while the computer
    // sleeps), which tells a sleep from timers that were only late.
    audioMs() {
      return ctx.state === 'running' ? ctx.currentTime * 1000 : undefined
    },
    // Levels per track ({ mic, system }) of the audio that arrived since the last call, or
    // null. If the audio clock is not moving there is no reading, and so no silence either.
    read() {
      if (ctx.state !== 'running' || !meters.length) return null
      const fresh = Math.min(ROOM_SAMPLES, Math.round((ctx.currentTime - readAt) * ctx.sampleRate))
      if (fresh < ctx.sampleRate * 0.05) return null
      readAt = ctx.currentTime
      const levels = {}
      for (const m of meters) {
        m.room.getFloatTimeDomainData(m.samples)
        levels[m.track] = FnSilence.measureLevels(m.samples.subarray(m.samples.length - fresh), ctx.sampleRate)
      }
      return levels
    },
    // Two short tones through the default output (the web recorder's chime).
    chime() {
      try {
        const at = ctx.currentTime
        for (const [i, frequency] of [[0, 660], [1, 880]]) {
          const oscillator = ctx.createOscillator()
          const gain = ctx.createGain()
          const from = at + i * 0.22
          oscillator.frequency.value = frequency
          gain.gain.setValueAtTime(0.0001, from)
          gain.gain.exponentialRampToValueAtTime(0.25, from + 0.02)
          gain.gain.exponentialRampToValueAtTime(0.0001, from + 0.2)
          oscillator.connect(gain)
          gain.connect(ctx.destination)
          oscillator.start(from)
          oscillator.stop(from + 0.22)
        }
      } catch { /* no sound is not a reason to do anything else */ }
    },
  }
}

// ---------------------------------------------------------------- recording announcement
// Plays a pre-rendered voice clip of "This meeting is being recorded." once, through the
// computer's default audio output, right after capture has started — so the notice itself
// lands in the recording. The clips ship with the app in renderer/announce/ and are listed
// in voices.json there (ids, labels and the default voice): changing the set of voices is
// an edit to that file plus the matching .mp3, with no code change. Nothing to install: no
// audio driver, no virtual microphone. People on a call only hear it when the speakers
// (not headphones) are on. It is never awaited and every failure is swallowed — the
// announcement must never delay or break a recording.
function announceEnabled() {
  const box = $('announce-recording')
  return box ? box.checked : true
}

function showAnnounceNote(visible) {
  const el = $('announce-note')
  if (el) el.classList.toggle('hidden', !visible)
}

// voices.json → { voices: [{ id, label }], defaultId }. An id is also the clip's file
// name, so anything that is not a plain token is dropped. A missing or unlisted default
// falls back to the first voice.
function normalizeAnnounceVoices(raw) {
  const seen = new Set()
  const voices = []
  for (const v of raw && Array.isArray(raw.voices) ? raw.voices : []) {
    const id = v && typeof v.id === 'string' ? v.id : ''
    if (!/^[A-Za-z0-9_-]+$/.test(id) || seen.has(id)) continue
    seen.add(id)
    voices.push({ id, label: typeof v.label === 'string' && v.label.trim() ? v.label.trim() : id })
  }
  const defaultId = raw && seen.has(raw.default) ? raw.default : voices[0] ? voices[0].id : ''
  return { voices, defaultId }
}

// A stored or selected id that is unknown, or no longer shipped, falls back to the default.
function resolveAnnounceVoice(id) {
  return announceVoices.voices.some((v) => v.id === id) ? id : announceVoices.defaultId
}

function selectedAnnounceVoice() {
  const sel = $('announce-voice')
  return resolveAnnounceVoice(sel ? sel.value : '')
}

// The voice picker only shows while the announcement is switched on.
function renderAnnounceVoiceRow() {
  const row = $('announce-voice-row')
  if (row) row.classList.toggle('hidden', !announceEnabled() || !announceVoices.voices.length)
}

function setAnnouncePreviewDisabled(disabled) {
  const btn = $('announce-preview')
  if (btn) btn.disabled = disabled
}

// The voice list is read by the main process (the page's CSP only lets the renderer
// connect to https:, so it cannot fetch a local file itself). Never rejects.
async function loadAnnounceVoices() {
  try {
    announceVoices = normalizeAnnounceVoices(await window.desktop.announceVoices())
    const sel = $('announce-voice')
    sel.replaceChildren()
    for (const v of announceVoices.voices) {
      const opt = document.createElement('option')
      opt.value = v.id
      opt.textContent = v.label
      sel.appendChild(opt)
    }
    let stored = ''
    try { stored = localStorage.getItem(ANNOUNCE_VOICE_KEY) || '' } catch { /* storage unavailable: use the default */ }
    sel.value = resolveAnnounceVoice(stored)
  } catch (e) {
    console.warn('[forgenotes] could not load the announcement voices:', (e && e.message) || e)
  }
  renderAnnounceVoiceRow()
}

function stopAnnounceClip() {
  if (!announceClip) return
  const clip = announceClip
  announceClip = null
  clip.cancel()
}

// Plays one clip at full volume, replacing any clip already playing. onFail(why) is called
// at most once: the file fails to load or decode, play() is refused, or playback has not
// begun within ANNOUNCE_START_TIMEOUT_MS. A clip that is stopped on purpose is not a failure.
function playAnnounceClip(id, onFail) {
  stopAnnounceClip()
  let watchdog = 0
  let reported = false
  const fail = (why) => {
    clearTimeout(watchdog)
    if (reported) return
    reported = true
    onFail(why)
  }
  try {
    const audio = new Audio(`announce/${id}.mp3`)
    const clip = {
      cancel() {
        reported = true
        clearTimeout(watchdog)
        try { audio.pause() } catch { /* already stopped */ }
      },
    }
    audio.volume = 1
    audio.onplaying = () => clearTimeout(watchdog)
    audio.onended = () => {
      clearTimeout(watchdog)
      if (announceClip === clip) announceClip = null
    }
    audio.onerror = () => fail((audio.error && audio.error.message) || 'the clip could not be loaded')
    announceClip = clip // also keeps the element alive until it has finished
    watchdog = setTimeout(() => fail('playback did not start'), ANNOUNCE_START_TIMEOUT_MS)
    const started = audio.play()
    if (started && typeof started.catch === 'function') {
      started.catch((e) => fail((e && e.message) || 'playback was refused'))
    }
  } catch (e) {
    fail((e && e.message) || e)
  }
}

async function announceRecording(current) {
  const failed = (why) => {
    console.warn('[forgenotes] recording announcement did not play:', why)
    if (rec === current) showAnnounceNote(true)
  }
  try {
    // The voice list loads at boot, long before anyone can press Start; the short race
    // only covers a list that never arrives, so that case still ends in the note.
    await Promise.race([announceVoicesLoaded, new Promise((resolve) => setTimeout(resolve, ANNOUNCE_VOICES_WAIT_MS))])
    if (rec !== current || current.stopping) return // stopped before it could be played
    const id = selectedAnnounceVoice()
    if (!id) {
      failed('no announcement voice is available')
      return
    }
    playAnnounceClip(id, failed)
  } catch (e) {
    failed((e && e.message) || e)
  }
}

// The "Preview" button next to the voice picker. Not available while recording, so a
// preview can never be mistaken for (or captured as) the real announcement.
function previewAnnounceVoice() {
  if (rec) return
  const failed = (why) => {
    console.warn('[forgenotes] voice preview did not play:', why)
    setStatus("Couldn't play the voice preview.", 'warn')
  }
  try {
    const id = selectedAnnounceVoice()
    if (id) playAnnounceClip(id, failed)
    else failed('no announcement voice is available')
  } catch (e) {
    failed((e && e.message) || e)
  }
}

// ---------------------------------------------------------------- screen video
// Record video (screen-video.js): an Online call recording can carry a video of the one window
// or screen the person picks at Start. Off unless turned on; offered on a paid plan (or when the
// plan cannot be read: the server then has the last word, and the audio is never at stake).
let screenVideoPlan = 'unknown' // true | false | 'unknown'

async function loadScreenVideoPlan() {
  if (!auth || !CFG || !CFG.supabaseUrl) { screenVideoPlan = false; renderScreenVideo(); return }
  try {
    screenVideoPlan = FnScreenVideo.planAllows(await callRpc('forgenotes_plan_features', {}))
  } catch (e) {
    screenVideoPlan = 'unknown'
    void diag(`plan could not be read for Record video: ${e.message}`)
  }
  renderScreenVideo()
}

function screenVideoWanted() {
  return captureProfile() === 'remote_dual_track' && screenVideoPlan !== false && $('screen-video').checked
}

function renderScreenVideo() {
  const online = captureProfile() === 'remote_dual_track'
  const offered = Boolean(auth) && online && screenVideoPlan !== false
  $('screen-video-row').classList.toggle('hidden', !offered)
  $('screen-video').checked = offered && FnScreenVideo.readPreference(prefs())
  $('screen-video').disabled = Boolean(rec)
  $('screen-video-hint').classList.toggle('hidden', !offered || !$('screen-video').checked)
}

// The picker: resolves { id, name } for the pick, 'audio' for "Record without video", or null
// for Cancel (the recording does not start).
function pickScreenSource() {
  return new Promise((resolve) => {
    const dialog = $('screen-picker')
    const list = $('screen-picker-list')
    list.replaceChildren()
    const done = (value) => {
      dialog.classList.add('hidden')
      document.removeEventListener('keydown', onKey, true)
      list.replaceChildren()
      resolve(value)
    }
    const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); done(null) } }
    document.addEventListener('keydown', onKey, true)
    $('screen-picker-cancel').onclick = () => done(null)
    $('screen-picker-audio').onclick = () => done('audio')
    dialog.classList.remove('hidden')
    window.desktop.screenSources().then((sources) => {
      const items = FnScreenVideo.pickerSources(sources)
      if (!items.length) {
        const note = document.createElement('p'); note.className = 'hint'
        note.textContent = 'No window or screen can be recorded right now.'
        list.appendChild(note)
        return
      }
      for (const source of items) {
        const tile = document.createElement('button')
        tile.type = 'button'; tile.className = 'screen-tile'; tile.setAttribute('role', 'option')
        const img = document.createElement('img'); img.src = source.thumbnail; img.alt = ''
        const name = document.createElement('span'); name.textContent = source.name; name.title = source.name
        tile.append(img, name)
        tile.onclick = () => done({ id: source.id, name: source.name })
        list.appendChild(tile)
      }
      list.querySelector('button')?.focus()
    }).catch((e) => {
      const note = document.createElement('p'); note.className = 'hint'
      note.textContent = `The windows could not be listed (${e.message}). You can record without video.`
      list.appendChild(note)
    })
  })
}

// The video stopped (the window closed, the screen went away): the recording carries on with
// its audio, and says so.
function onVideoEnded(current) {
  if (rec !== current || current.stopping || !current.videoStream) return
  current.videoStream = null
  const seg = current.video
  current.video = null
  if (seg) void endTrackSegment(seg, offsetNow(current))
  sayVideo(current, 'Video stopped: the window or screen is no longer there. Audio carries on.')
  void diag(`${current.localId}: the recorded window or screen went away; video stopped`)
}

function sayVideo(current, text) {
  const el = $('cap-video')
  el.textContent = text || ''
  el.classList.toggle('hidden', !text)
}

// ---------------------------------------------------------------- segmented recording
// One MediaRecorder per track per segment. On stop (rotation, sleep or final), its onstop
// pushes the completed, independently-decodable webm blob to the recording's segments.
// Offsets and durations are on the recording's clock: paused and asleep time is not audio.
function bankSegment(current, track, blob, startOffsetMs, durationMs) {
  if (!blob.size || !current) return Promise.resolve()
  const seq = current.nextSeq[track] || 0
  current.nextSeq[track] = seq + 1
  const entry = { track, seq, startOffsetMs, durationMs }
  current.segments.push(entry)
  // Recover the chain after a rejected checkpoint so remaining final segments still write
  // and finishRecording() is never skipped because of an earlier failure.
  const writing = current.writes.catch(() => {}).then(async () => {
    await window.desktop.checkpoint(current.localId, { ...current.meta, createdAt: new Date(current.startedAt).toISOString() }, { ...entry, data: await blob.arrayBuffer() })
  })
  current.writes = writing.catch(() => {})
  writing.catch((e) => {
    void diag(`${current.localId}: checkpoint failed for ${track}-${seq}: ${(e && e.message) || e}`)
    if (current.saveError) return
    current.saveError = e
    setStatus('Local saving failed. Capture is stopping; completed checkpoints remain on disk. ' + e.message, 'error')
    if (rec === current && !current.stopping) void stopRecording('save_failed').catch(() => {})
  })
  return writing
}

// Where the recording is now, on its own clock.
function offsetNow(current) {
  return current.clock.elapsed(Date.now())
}

// A stream whose track has ended (device unplugged, Bluetooth profile switch, capture lost)
// cannot be recorded: that track simply has no segment until reopened (reacquireAudioTrack).
function startTrackSegment(current, track, stream, sharedOffsetMs = null) {
  const video = track === FnScreenVideo.TRACK
  if (video ? !videoLive(current) : !streamLive(stream)) return null
  const chunks = []
  const startOffsetMs = sharedOffsetMs !== null ? sharedOffsetMs : offsetNow(current)
  const type = video ? (current.videoMime || 'video/webm') : (current.mime || 'audio/webm')
  let recorder
  try {
    recorder = video
      ? new MediaRecorder(stream, FnScreenVideo.recorderOptions(current.videoMime))
      : new MediaRecorder(stream, current.mime ? { mimeType: current.mime } : undefined)
  } catch (e) {
    void diag(`capture: could not start a ${track} segment (${(e && e.message) || e})`)
    return null
  }
  const seg = { recorder, chunks, startOffsetMs, endOffsetMs: null, done: null }
  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size) chunks.push(e.data)
  }
  seg.done = new Promise((resolve) => {
    // Also runs when the track ends by itself: what was captured up to then is kept.
    recorder.onstop = () => {
      const blob = new Blob(chunks, { type })
      // The end is fixed when the segment is ended (endTrackSegment), not when the encoder
      // gets round to stopping: after a suspend that can be after the computer woke up.
      const end = seg.endOffsetMs ?? offsetNow(current)
      if (blob.size) bankSegment(current, track, blob, startOffsetMs, Math.max(0, end - startOffsetMs))
      resolve()
    }
  })
  try {
    recorder.start(1000)
  } catch (e) {
    void diag(`capture: could not start a ${track} segment (${(e && e.message) || e})`)
    return null
  }
  // Stop waits for every segment still being closed (one ended at a suspend may only
  // finish after the computer wakes), so nothing is banked after the recording is finished.
  current.closing.add(seg.done)
  seg.done.then(() => current.closing.delete(seg.done))
  return seg
}

// Stop one track's segment at `endOffsetMs` and resolve once its blob is banked.
function endTrackSegment(seg, endOffsetMs) {
  if (!seg || !seg.recorder) return Promise.resolve()
  if (seg.endOffsetMs === null) seg.endOffsetMs = endOffsetMs
  if (seg.recorder.state === 'inactive') return seg.done
  try {
    seg.recorder.stop()
  } catch (e) {
    void diag(`capture: could not stop segment (${(e && e.message) || e})`)
  }
  return seg.done
}

function startSegments(current) {
  const at = offsetNow(current)
  current.mic = startTrackSegment(current, 'mic', current.micStream, at)
  current.system = startTrackSegment(current, 'system', current.systemStream, at)
  current.video = videoLive(current) ? startTrackSegment(current, FnScreenVideo.TRACK, current.videoStream, at) : null
  current.live = true
  current.segmentStartedAt = Date.now()
  current.muteChangedWhilePaused = false
}

// End the current segment on every track, all at the same point of the recording.
function endSegments(current) {
  const ending = [current.mic, current.system, current.video].filter(Boolean)
  current.mic = null
  current.system = null
  current.video = null
  current.live = false
  const at = offsetNow(current)
  return Promise.all(ending.map((seg) => endTrackSegment(seg, at)))
}

const REACQUIRE_DELAYS_MS = [500, 1500, 3000]

async function openWindowsMicStream(micId) {
  return navigator.mediaDevices.getUserMedia({
    audio: {
      deviceId: micId ? { exact: micId } : undefined,
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    },
  })
}

async function openWindowsSystemStream() {
  const disp = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true })
  disp.getVideoTracks().forEach((t) => t.stop())
  const audioTracks = disp.getAudioTracks()
  if (!audioTracks.length) return null
  return new MediaStream(audioTracks)
}

function adoptAudioStream(current, kind, stream) {
  const old = current[`${kind}Stream`]
  if (old) old.getTracks().forEach((t) => t.stop())
  current[`${kind}Stream`] = stream
  if (kind === 'mic' && current.mute && current.mute.muted()) setMicTracks(current, false)
  current.streams.push(stream)
  watchAudioTrackEnd(current, kind)
  if (current.live) {
    void endTrackSegment(current[kind], offsetNow(current))
    current[kind] = startTrackSegment(current, kind, stream)
    if (current.paused && current[kind]) {
      try { current[kind].recorder.pause() } catch { /* noop */ }
    }
  }
  if (current.meters && typeof current.meters.replace === 'function') current.meters.replace(kind, stream)
  if (kind === 'system') {
    const sysEl = $('cap-system')
    sayCallAudio(sysEl, 'Call audio: capturing')
    sysEl.className = 'cap ok'
  }
  syncSilenceHold(current)
  renderMute()
}

async function reacquireAudioTrack(current, kind) {
  if (!current || rec !== current || current.stopping || current.clock.asleep()) return
  if (current.reacquiring[kind]) return
  current.reacquiring[kind] = true
  let reopened = false
  try {
    for (let attempt = 0; attempt < REACQUIRE_DELAYS_MS.length; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, REACQUIRE_DELAYS_MS[attempt]))
      if (rec !== current || current.stopping || current.clock.asleep()) return
      let stream = null
      try {
        if (kind === 'mic') {
          // Last attempt falls back to system default mic if the chosen device was unplugged.
          stream = await openWindowsMicStream(attempt < REACQUIRE_DELAYS_MS.length - 1 ? current.micId : '')
        } else if (kind === 'system' && current.wantSystem) {
          stream = await openWindowsSystemStream()
        }
      } catch (e) {
        await diag(`capture: reopening ${kind} failed on attempt ${attempt + 1} (${(e && e.name) || ''} ${(e && e.message) || e})`)
        stream = null
      }
      if (!stream || !streamLive(stream)) {
        if (stream) stream.getTracks().forEach((t) => t.stop())
        continue
      }
      if (rec !== current || current.stopping) {
        stream.getTracks().forEach((t) => t.stop())
        return
      }
      adoptAudioStream(current, kind, stream)
      reopened = true
      await diag(`capture: ${kind} reopened on attempt ${attempt + 1}; recording continues in a new segment`)
      return
    }
  } finally {
    current.reacquiring[kind] = false
    if (!reopened && rec === current && !current.stopping && !current.clock.asleep()) {
      void diag(`capture: ${kind} could not be reopened`)
      if (kind === 'system') {
        current.systemStream = null
        if (current.meters && typeof current.meters.replace === 'function') current.meters.replace('system', null)
        const sysEl = $('cap-system')
        sayCallAudio(sysEl, 'Call audio: NOT captured, mic only')
        sysEl.className = 'cap bad'
        setStatus('Call audio stopped and could not be reconnected. Recording the microphone only.', 'warn')
        syncSilenceHold(current)
        renderMute()
      } else if (kind === 'mic') {
        current.micStream = null
        if (current.meters && typeof current.meters.replace === 'function') current.meters.replace('mic', null)
        if (streamLive(current.systemStream)) {
          setStatus('Microphone disconnected and could not be reconnected. Call audio continues recording.', 'warn')
        } else {
          void stopRecording('device_lost')
        }
      }
    }
  }
}

function onAudioTrackEnded(current, kind) {
  if (rec !== current || current.stopping || current.clock.asleep()) return
  void diag(`${current.localId}: ${kind} audio track ended unexpectedly; attempting recovery`)
  if (current[kind]) {
    const seg = current[kind]
    current[kind] = null
    void endTrackSegment(seg, offsetNow(current))
  }
  void reacquireAudioTrack(current, kind)
}

function watchAudioTrackEnd(current, kind) {
  const stream = current[`${kind}Stream`]
  if (!stream) return
  for (const track of stream.getAudioTracks()) {
    track.addEventListener('ended', () => onAudioTrackEnded(current, kind), { once: true })
  }
}

// Rotate every ROTATE_MS: stop the current segment recorders (their onstop banks the
// segment) and immediately start fresh ones. The ~ms gap is negligible for transcription.
function rotate() {
  const current = rec
  if (!current || current.paused || current.stopping || !current.live) return
  if (current.micStream && !streamLive(current.micStream)) void reacquireAudioTrack(current, 'mic')
  if (current.systemStream && !streamLive(current.systemStream)) void reacquireAudioTrack(current, 'system')
  void endSegments(current)
  try {
    startSegments(current)
  } catch (e) {
    void diag(`${current.localId}: rotation could not restart segments: ${(e && e.message) || e}`)
  }
}

// ---------------------------------------------------------------- mute my microphone
// Online call recordings only (mic-mute.js). The microphone track is disabled, not closed:
// the device stays open (so the system's microphone-in-use light stays on) and the track
// goes on delivering audio on the recording's clock, every sample of it a digital zero. So
// the microphone keeps its segments and uploads, nothing it hears is written, and unmuting
// is instant. Both tracks start a new segment at the moment of muting and of unmuting (the
// rotation every minute does the same), so a muted stretch is encoded from scratch and holds
// nothing from before it.
function setMicTracks(current, enabled) {
  for (const track of current.micStream ? current.micStream.getAudioTracks() : []) track.enabled = enabled
}

// Call audio is being recorded right now.
// Before Start: will the next recording have call audio to keep recording? Only with "Record
// the call audio" on, and not when the device check says the call-audio output is missing.
// 'checking' while the device check has no answer yet: no claim then.
function callAudioExpected() {
  if (!$('system').checked) return false
  const row = document.getElementById('pf-output')
  if (!row || row.classList.contains('checking')) return 'checking'
  return !(row.classList.contains('fail') || row.classList.contains('warn'))
}

// Call audio right now: 'live' (being recorded) or 'none'. On Windows it is known before the
// recording starts (Start waits for the call-audio request), so it is never 'starting'.
function callAudioState(current) {
  return callAudioLive(current) ? 'live' : 'none'
}

function callAudioLive(current) {
  return Boolean(current) && streamLive(current.systemStream)
}

function newSegmentForMute(current) {
  // Paused: the encoders hold still; the new segment starts when the recording resumes.
  if (current.paused) { current.muteChangedWhilePaused = true; return }
  rotate()
}

function setMicMuted(current, on) {
  if (!current.canMute || current.stopping || on === current.mute.muted()) return
  const at = offsetNow(current)
  if (on) {
    setMicTracks(current, false)
    current.mute.mute(at)
    newSegmentForMute(current)
  } else {
    current.mute.unmute(at)
    newSegmentForMute(current)
    setMicTracks(current, true)
  }
  current.meta.micMutedSpans = current.mute.spans()
  // Kept with the recording at once: a crash keeps what was muted.
  Promise.resolve().then(() => window.desktop.muteSpans(current.localId, current.meta.micMutedSpans)).catch((e) => void diag(`${current.localId}: muted stretches not saved yet (${(e && e.message) || e})`))
  void diag(`${current.localId}: microphone ${on ? 'muted' : 'unmuted'} at ${Math.round(at / 1000)} s of audio`)
  syncSilenceHold(current)
  renderMute()
}

// The Mute button, the bar, the popover and the shortcut. Before Start it chooses whether
// the next recording starts muted.
function toggleMute() {
  const current = rec
  if (!current) {
    if (!FnMicMute.canMute(captureProfile())) return
    armedMute = !armedMute
    renderMute()
    return
  }
  setMicMuted(current, !current.mute.muted())
}

// Said in words wherever it is seen: the button, a sentence, and the microphone's meter.
function renderMute() {
  const current = rec
  const available = current ? Boolean(current.canMute) : FnMicMute.canMute(captureProfile())
  const muted = available && (current ? current.mute.muted() : armedMute)
  const btn = $('mute-btn')
  btn.classList.toggle('hidden', !available)
  if (btn.getAttribute('aria-pressed') !== String(muted)) btn.setAttribute('aria-pressed', String(muted))
  const label = muted ? 'Unmute microphone' : 'Mute microphone'
  if (btn.textContent !== label) btn.textContent = label
  // Before Start the sentence belongs beside the record controls, which are there only once
  // someone has signed in or chosen to record without an account: never on the sign-in screen.
  const signedIn = !$('recorder-view').classList.contains('hidden')
  const expected = current ? null : callAudioExpected()
  const text = !muted ? '' : current ? FnMicMute.mutedSentence(callAudioState(current)) : signedIn ? FnMicMute.armedSentence(expected) : ''
  const state = $('mute-state')
  if (state.textContent !== text) state.textContent = text
  // The popover keeps one line for this before Start: the same in fewer words.
  const short = text && !current ? FnMicMute.armedShort(expected) : ''
  if (state.dataset.short !== short) state.dataset.short = short
  state.classList.toggle('hidden', !text)
  const cap = $('cap-mic')
  const live = Boolean(current) && muted
  const capText = live ? 'Microphone muted' : captureProfile() === 'room_single_mic' ? 'Room mic' : 'You'
  if (cap.textContent !== capText) cap.textContent = capText
  cap.classList.toggle('bad', live)
  cap.closest('.meter-row').classList.toggle('muted', live)
  refreshCallAudioWords()
}

// Words about call audio, kept as they were said and shown so that, while the microphone is
// muted and no call audio is being recorded (nothing is), none of them claims the microphone
// is being recorded (mic-mute.js). Unmuted, they read as they were said.
const CALL_AUDIO_WORDS = ['status', 'cap-system']
function mutedWithoutCall() {
  return Boolean(rec) && Boolean(rec.mute) && rec.mute.muted() && callAudioState(rec) !== 'live'
}
function sayCallAudio(el, words) {
  el.dataset.said = words
  const shown = mutedWithoutCall() ? FnMicMute.withoutMicClaim(words) : words
  if (el.textContent !== shown) el.textContent = shown
}
function refreshCallAudioWords() {
  for (const id of CALL_AUDIO_WORDS) {
    const el = $(id)
    if (el && el.dataset.said !== undefined) sayCallAudio(el, el.dataset.said)
  }
}

// ---------------------------------------------------------------- sleep and wake
// Nothing is captured while the computer sleeps. At suspend the segment ends (its length is
// what was captured up to then) and the clock stops; at resume a new segment starts.
// main.js forwards powerMonitor's suspend and resume with the times they fired; the
// heartbeat below catches a sleep whose events were missed.
function videoLive(current) {
  return Boolean(current && current.videoStream) && current.videoStream.getVideoTracks().some((t) => t.readyState === 'live')
}

function streamLive(stream) {
  return Boolean(stream) && stream.getAudioTracks().some((t) => t.readyState === 'live')
}

function onPower(event) {
  const current = rec
  if (!current || current.stopping || !event) return
  const at = Number.isFinite(event.at) ? event.at : Date.now()
  if (event.state === 'suspend') {
    // False for news of a sleep the heartbeat already found (delivered after waking).
    if (!current.clock.suspend(at)) return
    void diag(`${current.localId}: computer going to sleep at ${Math.round(offsetNow(current) / 1000)} s of audio; segment ended`)
    if (current.live) void endSegments(current)
  } else if (event.state === 'resume') {
    current.clock.wake(at)
    void diag(`${current.localId}: computer woke up; recording continues`)
    resumeAfterSleep(current)
  }
}

// After a sleep (or a gap): start new segments, if the inputs survived it.
function resumeAfterSleep(current) {
  if (rec !== current || current.stopping || current.clock.asleep() || current.paused) return
  if (current.silence && !current.silenceHeld) current.silence.resume()
  if (current.live) return
  if (!streamLive(current.micStream)) {
    void diag(`${current.localId}: microphone not available after waking; stopping`)
    void stopRecording('device_lost')
    return
  }
  if (current.systemStream && !streamLive(current.systemStream)) {
    current.systemStream = null
    const sysEl = $('cap-system')
    sayCallAudio(sysEl, 'Call audio: NOT captured, mic only')
    sysEl.className = 'cap bad'
    setStatus('Call audio was not available after the computer woke up. Recording the microphone only.', 'warn')
  }
  try {
    startSegments(current)
  } catch (e) {
    void diag(`${current.localId}: could not restart capture after waking: ${e.message}`)
    void endSegments(current)
    void stopRecording('device_lost')
  }
}

// Runs every HEARTBEAT_MS while recording: the timer display, and the clock's check for
// time in which this process was frozen (a sleep whose suspend was not seen).
function heartbeat() {
  const current = rec
  if (!current || current.stopping) return
  const found = current.clock.beat(Date.now(), current.meters ? current.meters.audioMs() : undefined)
  if (found.gapMs) {
    void diag(`${current.localId}: ${Math.round(found.gapMs / 1000)} s with no timers (computer asleep?) left out of the recording's length`)
    if (current.silence && !current.silenceHeld) current.silence.resume()
    // The segment that spans the gap ends here and a new one starts (not one that a resume
    // already started after the gap).
    if (current.segmentStartedAt < Date.now() - found.gapMs) rotate()
  }
  if (found.woke) resumeAfterSleep(current)
  // Call audio can be lost (after a sleep): the muted sentence and the silence timer follow.
  syncSilenceHold(current)
  renderMute()
  updateTimer()
}

async function startRecording() {
  if (rec || startingRecording) return
  startingRecording = true
  $('start-btn').disabled = true
  try {
    setStatus('', null)
    showAnnounceNote(false)
    showStopNote('')
    stopAnnounceClip() // a voice preview must not run into the recording
    hide('open-link')
    stopLocalPlayback()
    stopPreflightMeter() // release the preflight mic before opening the recording streams
    const micId = $('mic').value
    const profile = captureProfile()
    const wantSystem = profile === 'remote_dual_track' && $('system').checked
    // Record video: the window or screen is picked before anything is opened. Cancel does not
    // start the recording; "Record without video" starts it with audio only.
    let videoSource = null
    if (screenVideoWanted()) {
      const pick = await pickScreenSource()
      if (!pick || $('recorder-view').classList.contains('hidden')) { setStatus('Not started.', null); return }
      if (pick !== 'audio') videoSource = pick
    }

    let micStream
    try {
      micStream = await openWindowsMicStream(micId)
    } catch (e) {
      setStatus(`Could not open the microphone: ${e.message}`, 'error')
      return
    }
    if ($('recorder-view').classList.contains('hidden')) {
      micStream.getTracks().forEach((t) => t.stop())
      return
    }

    let systemStream = null
    let videoStream = null
    let warning = null
    if (wantSystem || videoSource) {
      try {
        // The main process answers with the picked window or screen when there is one
        // (screen:choose holds it for this one request), else with a screen whose video is dropped.
        if (videoSource) await window.desktop.chooseScreenSource(videoSource.id)
        const disp = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true })
        if ($('recorder-view').classList.contains('hidden')) {
          disp.getTracks().forEach((t) => t.stop())
          micStream.getTracks().forEach((t) => t.stop())
          return
        }
        const videoTracks = disp.getVideoTracks()
        // Only the person's pick is ever recorded: when it was gone, main answered with a screen
        // for the call audio, and that video is dropped here.
        const grant = videoSource ? await window.desktop.screenGrant().catch(() => null) : null
        if (videoSource && !(grant && grant.honoured)) {
          warning = `The window you picked (${videoSource.name}) is no longer there. Recording without video.`
          void diag('the picked window or screen was gone at Start; no video recorded')
          videoSource = null
        }
        if (videoSource && videoTracks.length) {
          for (const t of videoTracks) {
            try { await t.applyConstraints(FnScreenVideo.trackConstraints()) } catch (e) { void diag(`video constraints not applied: ${e.message}`) }
          }
          videoStream = new MediaStream(videoTracks)
        } else {
          videoTracks.forEach((t) => t.stop()) // audio only
        }
        const audioTracks = wantSystem ? disp.getAudioTracks() : []
        if (!wantSystem) disp.getAudioTracks().forEach((t) => t.stop())
        console.log(
          '[forgenotes] getDisplayMedia tracks:',
          disp.getTracks().map((t) => `${t.kind}:${t.label || '(no label)'}`),
        )
        if (!wantSystem) {
          // Video only: the call audio was not asked for.
        } else if (audioTracks.length) {
          systemStream = new MediaStream(audioTracks)
          console.log('[forgenotes] system-audio track settings:', audioTracks[0].getSettings())
        } else {
          warning =
            'Windows returned no call audio. Recording the microphone only. Make sure the call plays through your DEFAULT Windows output device.'
          console.warn('[forgenotes] getDisplayMedia returned no audio track')
        }
      } catch (e) {
        warning = videoSource
          ? `The window or screen could not be captured (${e.name}: ${e.message}). Recording the microphone only.`
          : `System audio was unavailable (${e.name}: ${e.message}). Recording the microphone only.`
        console.error('[forgenotes] getDisplayMedia failed:', e)
      }
    }

    const mime = pickMime()
    const startedAt = Date.now()
    rec = {
      localId: `rec_${startedAt}`,
      micId,
      wantSystem,
      reacquiring: {},
      micStream,
      systemStream,
      videoStream,
      videoName: videoSource ? videoSource.name : null,
      videoMime: videoStream ? FnScreenVideo.pickVideoMime((m) => MediaRecorder.isTypeSupported(m)) : '',
      streams: [micStream, systemStream, videoStream].filter(Boolean),
      mime: mime || 'audio/webm',
      startedAt,
      // Counts captured time only: stops while paused and while the computer is asleep.
      clock: FnCaptureClock.createCaptureClock(startedAt),
      paused: false,
      meta: {
        title: $('title').value.trim(),
        source_type: $('source').value,
        capture_profile: profile,
        visibility: $('visibility').value,
        template_key: $('template').value,
        // When recording began, kept with the local copy and sent as started_at, however
        // late (or after however many restarts) the upload happens.
        startedAt: new Date(startedAt).toISOString(),
      },
      mic: null,
      system: null,
      video: null,
      live: false,
      segmentStartedAt: 0,
      closing: new Set(),
      segments: [],
      nextSeq: {},
      writes: Promise.resolve(),
      saveError: null,
      rotateTimer: null,
      timer: null,
      meters: null,
      plan: FnSilence.silencePlan(0),
      silence: null,
      silenceHeld: false, // the silence timer stands still (paused, or muted with no call audio)
      previousTitle: null,
      stopping: false,
      // Mute my microphone: Online call recordings only, starting from the setting (or the
      // Mute button pressed before Start).
      canMute: FnMicMute.canMute(profile),
      mute: FnMicMute.createMuteSpans(),
      muteChangedWhilePaused: false,
    }
    rec.meta.micMutedSpans = []
    if (rec.canMute && armedMute) {
      // Before the first segment starts: not one sample from the microphone is recorded.
      setMicTracks(rec, false)
      rec.mute.mute(0)
      rec.meta.micMutedSpans = rec.mute.spans()
      void diag(`${rec.localId}: recording starts with the microphone muted`)
    }
    watchAudioTrackEnd(rec, 'mic')
    watchAudioTrackEnd(rec, 'system')
    if (videoStream) {
      const current = rec
      for (const t of videoStream.getVideoTracks()) t.onended = () => onVideoEnded(current)
      rec.meta.video = { name: videoSource.name }
    }
    startSegments(rec)
    void analytics?.capture('recording_started')
    rec.rotateTimer = setInterval(rotate, ROTATE_MS)

    // Capture is live — say the notice now so it is part of the recording. Only here, on a
    // fresh start: resuming from pause and segment rotation never repeat it. This runs well
    // after stopLocalPlayback() above, which only touches the saved-recording player.
    // Fire-and-forget: it must never delay or endanger the recording.
    if (announceEnabled()) void announceRecording(rec)

    if (warning) setStatus(warning, 'warn')

    // Persistent capture status + live meters — the "Call audio" bar moving means the
    // meeting is actually being captured; flat means mic-only.
    const sysEl = $('cap-system')
    if (profile === 'room_single_mic') {
      sayCallAudio(sysEl, 'Room microphone only')
      sysEl.className = 'cap ok'
    } else {
      sayCallAudio(sysEl, systemStream ? 'Call audio: capturing' : 'Call audio: NOT captured, mic only')
      sysEl.className = systemStream ? 'cap ok' : 'cap bad'
    }
    rec.meters = setupMeters(micStream, systemStream)
    sayVideo(rec, videoStream ? `Recording video: ${videoSource.name}` : '')
    show('meters')
    startSilenceWatch(rec)
    // Live captions (transcriber.js) hear a merged copy of both tracks. Fire-and-forget: they
    // must never delay or endanger the recording. While the microphone is muted its track
    // delivers zeros, so the captions hear only the call.
    if (window.fnLive) { liveClear(); window.fnLive.start({ micStream, systemStream }) }

    $('start-btn').classList.add('hidden')
    $('pause-btn').classList.remove('hidden')
    $('stop-btn').classList.remove('hidden')
    $('stop-btn').disabled = false
    $('stop-btn').textContent = 'Stop and save'
    $('signout-btn').disabled = true
    setAnnouncePreviewDisabled(true)
    show('rec-indicator')
    rec.timer = setInterval(heartbeat, HEARTBEAT_MS)
    syncSilenceHold(rec)
    renderMute()
    updateTimer()
  } finally {
    startingRecording = false
    $('start-btn').disabled = false
  }
}

// ---------------------------------------------------------------- stop on silence: the question
// Uses the setting as last seen on this computer (Start never waits for the network). Off
// means never ask, never stop. Every captured track is read: silence is all of them quiet.
function startSilenceWatch(current) {
  current.plan = FnSilence.silencePlan(FnSilence.readCachedSilenceMinutes(prefs()))
  if (!current.plan.enabled) return
  current.silence = FnSilence.createSilenceWatch({
    plan: current.plan,
    clock: () => offsetNow(current),
    wall: () => Date.now(),
    // While muted the microphone carries zeros: the call alone says whether anyone talks.
    read: () => FnMicMute.silenceLevels(current.meters ? current.meters.read() : null, { muted: current.mute.muted() }),
    chime: () => { if (current.meters) current.meters.chime() },
    ask: (s) => showSilenceQuestion(current, s),
    update: (s) => { if (rec === current) $('silence-question-text').textContent = FnSilence.questionSentence(s.silentMs, s.secondsLeft) },
    clear: () => hideSilenceQuestion(current),
    stop: () => {
      void diag(`${current.localId}: stopped by itself after ${FnSilence.describeDuration(current.plan.stopAfterMs)} of silence with no answer`)
      void stopRecording('silence')
    },
  })
  current.silence.start()
}

// The silence timer stands still while paused, and while muted with no call audio being
// recorded (a deliberate mute is not silence, and nothing is being recorded to judge).
function syncSilenceHold(current) {
  if (!current || !current.silence) return
  const hold = FnMicMute.silenceHold({ paused: current.paused, muted: current.mute.muted(), callAudio: callAudioLive(current) })
  if (hold === current.silenceHeld) return
  current.silenceHeld = hold
  if (hold) current.silence.pause()
  else current.silence.resume()
}

// Noticed by someone who is not looking at the app: the chime (silence.js), the window
// title, and a notification plus a flashing taskbar button from main.
function showSilenceQuestion(current, s) {
  if (rec !== current) return
  $('silence-question-text').textContent = FnSilence.questionSentence(s.silentMs, s.secondsLeft)
  show('silence-question')
  if (document.title !== FnSilence.WARNING_TITLE) current.previousTitle = document.title
  document.title = FnSilence.WARNING_TITLE
  window.desktop.silenceAsk(FnSilence.notificationBody(current.plan)).catch(() => {})
}

function hideSilenceQuestion(current) {
  hide('silence-question')
  if (document.title === FnSilence.WARNING_TITLE) document.title = (current && current.previousTitle) || 'ForgeNotes Recorder'
  window.desktop.silenceClear().catch(() => {})
}

// "Keep recording", from the button or the notification. It counts as sound.
function keepRecording() {
  if (rec && rec.silence && !rec.stopping) rec.silence.keep()
}

// Why a recording stopped by itself, left on screen until the next Start.
function showStopNote(text) {
  const el = $('stop-note')
  el.textContent = text || ''
  el.classList.toggle('hidden', !text)
}

function togglePause() {
  const current = rec
  if (!current || current.stopping) return
  const segments = [current.mic, current.system, current.video].filter(Boolean)
  const now = Date.now()
  if (!current.paused) {
    segments.forEach((s) => {
      if (s.recorder.state === 'recording') {
        try { s.recorder.pause() } catch (e) { void diag(`capture: could not pause segment (${(e && e.message) || e})`) }
      }
    })
    current.paused = true
    current.clock.pause(now)
    syncSilenceHold(current)
    if (window.fnLive) window.fnLive.setPaused(true)
    $('pause-btn').textContent = 'Resume'
    $('rec-indicator').classList.add('hidden')
  } else {
    current.clock.resume(now)
    current.paused = false
    if (current.live && current.muteChangedWhilePaused) {
      // Muted or unmuted while paused: carry on in a new segment, as at any mute.
      current.muteChangedWhilePaused = false
      rotate()
    } else if (current.live) {
      segments.forEach((s) => {
        if (s.recorder.state === 'paused') {
          try { s.recorder.resume() } catch (e) { void diag(`capture: could not resume segment (${(e && e.message) || e})`) }
        }
      })
    }
    syncSilenceHold(current)
    if (window.fnLive) window.fnLive.setPaused(false)
    $('pause-btn').textContent = 'Pause'
    show('rec-indicator')
    // The computer slept while paused, which ended the segment: start a new one.
    if (!current.live) resumeAfterSleep(current)
  }
}

function elapsedMs() {
  return rec ? offsetNow(rec) : 0
}

function elapsedSec() {
  return Math.round(elapsedMs() / 1000)
}

function updateTimer() {
  const s = elapsedSec()
  const mm = String(Math.floor(s / 60)).padStart(2, '0')
  const ss = String(s % 60).padStart(2, '0')
  $('rec-timer').textContent = `${mm}:${ss}`
}

// reason: 'manual' (Stop), 'silence' (nobody answered "Still there?"), 'save_failed'
// (the disk refused a segment) or 'device_lost' (the microphone did not survive a sleep).
async function stopRecording(reason = 'manual') {
  if (!rec || rec.stopping) return
  const current = rec
  current.stopping = true
  const endedAt = new Date().toISOString()
  // A muted stretch still running ends with the recording.
  current.mute.close(offsetNow(current))
  current.meta.micMutedSpans = current.mute.spans()
  if (current.silence) current.silence.dispose()
  hideSilenceQuestion(current)
  if (window.fnLive) window.fnLive.stop()
  clearInterval(current.rotateTimer)
  clearInterval(current.timer)
  if (current.meters) current.meters.stop()
  hide('meters')
  hide('rec-indicator')
  $('pause-btn').classList.add('hidden')
  $('stop-btn').classList.add('hidden')
  $('pause-btn').textContent = 'Pause'

  // End the in-progress segment on each track (if a sleep has not already), wait for every
  // segment still closing, then collect everything. A recorder that never reports back
  // cannot hold Stop forever.
  await endSegments(current)
  await Promise.race([Promise.all([...current.closing]), new Promise((resolve) => setTimeout(resolve, 15000))])

  current.streams.forEach((stream) => stream.getTracks().forEach((t) => t.stop()))

  const segments = current.segments
  const localId = current.localId
  rec = null
  // The next recording starts from the setting again.
  armedMute = startMuted
  resetControls()
  renderMute()
  sayVideo(null, '')
  renderScreenVideo()

  if (!segments.length) {
    setStatus('Nothing was recorded.', 'error')
    return
  }

  const uploading = $('auto-upload').checked && Boolean(auth)
  if (reason === 'silence') showStopNote(FnSilence.stoppedSentence(current.plan, { uploading }))
  else if (reason === 'device_lost') showStopNote('The recording stopped because the microphone was not available after the computer woke up. Everything recorded before that is kept on this computer.')

  try {
    await current.writes
    await window.desktop.finishRecording(localId, { endedAt, stopReason: reason, micMutedSpans: current.meta.micMutedSpans })
    void analytics?.capture('recording_stopped')
    await refreshPending()
  } catch (e) {
    await refreshPending().catch(() => {})
    setStatus(`Could not finish saving. Completed checkpoints remain on disk: ${e.message}`, 'error')
    return
  }
  if (current.saveError) {
    setStatus(`Could not save every segment. Completed checkpoints remain on disk: ${current.saveError.message}`, 'error')
    return
  }
  setStatus('Saved on this device. Play or upload it from Recordings.', 'ok')
  void loadSilenceSetting() // the next Start uses the account's current choice
  void loadScreenVideoPlan()
  // No button of its own: the Stop button is hidden now and must come back ready for the next
  // recording (it was once handed over here and stayed disabled, so Stop did nothing next time).
  if (uploading) await retryPending(localId, null)

}

function resetControls() {
  $('start-btn').classList.remove('hidden')
  $('signout-btn').disabled = false
  setAnnouncePreviewDisabled(false)
}

// ---------------------------------------------------------------- upload
// Recordings whose upload run is currently in flight. Guards the pending list's Retry
// button from starting a second parallel run of the same recording — the source of
// duplicate double-uploaded (and double-transcribed) meetings.
const activeUploads = new Set()

const CHUNK_ATTEMPTS = 3
const CHUNK_RETRY_DELAYS_MS = [1000, 4000, 10000]

async function sha256Hex(buf) {
  const digest = await crypto.subtle.digest('SHA-256', buf)
  return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

// Local diagnostics trail (userData/upload-log.txt) so a failed upload leaves the REAL
// error on disk, not just a transient status line. Must never break the upload itself.
async function diag(line) {
  try { await window.desktop.appendLog(line) } catch { /* diagnostics only */ }
}

// Chromium-efficient blob→base64 for the WAF-dodge fallback below.
function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '')
    reader.onerror = () => reject(reader.error || new Error('could not read audio for upload'))
    reader.readAsDataURL(blob)
  })
}

// One segment with retry: network drops and 5xx are transient — back off and retry;
// a 4xx is a real rejection — fail fast, with ONE exception: a 403 means an upstream
// WAF content signature matched the raw multipart audio bytes (the request never
// reaches ForgeNotes — this is what stranded "TCF Team Call 8/4" at chunk 20). The
// same chunk re-sent as base64 JSON is plain text those signatures don't match, so
// flip to that encoding and keep going.
async function uploadSegmentWithRetry(sessionId, s, sha) {
  let lastErr = null
  let useB64 = false
  for (let attempt = 1; attempt <= CHUNK_ATTEMPTS; attempt++) {
    try {
      if (useB64) {
        return await callFn('forgenotes-upload-file', {
          body: {
            session_id: sessionId,
            track: s.track,
            seq: String(s.seq),
            start_offset_ms: s.startOffsetMs != null ? String(s.startOffsetMs) : undefined,
            duration_ms: s.durationMs != null ? String(s.durationMs) : undefined,
            sha256: sha,
            mime_type: FnScreenVideo.segmentType(s.track),
            file_name: `${s.track}-${s.seq}.webm`,
            file_b64: await blobToBase64(s.blob),
          },
        })
      }
      const fd = new FormData()
      fd.append('session_id', sessionId)
      fd.append('track', s.track)
      fd.append('seq', String(s.seq))
      if (s.startOffsetMs != null) fd.append('start_offset_ms', String(s.startOffsetMs))
      if (s.durationMs != null) fd.append('duration_ms', String(s.durationMs))
      fd.append('sha256', sha)
      fd.append('file', s.blob, `${s.track}-${s.seq}.webm`)
      return await callFn('forgenotes-upload-file', { formData: fd })
    } catch (e) {
      lastErr = e
      const status = e.httpStatus || 0
      await diag(`upload ${s.track}-${s.seq}${useB64 ? ' (b64)' : ''} attempt ${attempt}/${CHUNK_ATTEMPTS} failed: ${e.message}${status ? ` (HTTP ${status})` : ' (network)'}`)
      if (status === 403 && !useB64) {
        useB64 = true
        setStatus(`${s.track}-${s.seq} blocked in transit. Retrying with safe encoding…`, 'warn')
        continue
      }
      const retryable = !status || status >= 500
      if (!retryable || attempt === CHUNK_ATTEMPTS) throw e
      setStatus(`${s.track}-${s.seq} failed (${e.message}). Retrying…`, 'warn')
      await new Promise((resolve) => setTimeout(resolve, CHUNK_RETRY_DELAYS_MS[attempt - 1]))
    }
  }
  throw lastErr
}

function showUploaded(sessionId, message) {
  // Land on the Notes tab — the forged-notes document — matching the iPhone app.
  const url = `${CFG.forgenotesHost}/notes/m/${sessionId}?tab=notes`
  setStatus(message, 'ok')
  const link = $('open-link')
  link.classList.remove('hidden')
  link.onclick = (e) => {
    e.preventDefault()
    window.desktop.openExternal(url)
  }
}

async function uploadSegments(localId, meta, seqd) {
  if (activeUploads.has(localId)) {
    setStatus('This recording is already uploading.', 'warn')
    return
  }
  activeUploads.add(localId)
  try {
    setStatus(`Uploading ${seqd.length} segment${seqd.length === 1 ? '' : 's'} to ForgeNotes…`, 'busy')
    const times = FnCaptureClock.createSessionTimes(meta, localId)
    const body = {
      title: meta.title || 'Untitled meeting',
      source_type: meta.source_type || 'other',
      capture_profile: meta.capture_profile || (meta.source_type === 'in_person' ? 'room_single_mic' : 'remote_dual_track'),
      visibility: meta.visibility || 'private',
      tags: [],
      // Stable per-recording ref: a retry reattaches to the SAME server session and
      // skips chunks the server already has, instead of re-uploading everything into
      // a fresh duplicate session.
      client_ref: localId,
      // started_at: when recording began (kept in meta.json), not when this upload runs.
      ...times,
    }
    // Which install recorded it, for ForgeNotes' one-live-recording-at-a-time rule. Only with
    // the real start: the rule compares meeting times, and without one the server would date
    // this upload by now. The server applies the same condition. Never blocks the upload.
    if (times.started_at) {
      const deviceId = await Promise.resolve().then(() => window.desktop.deviceId()).catch(() => null)
      if (deviceId) body.device_id = deviceId
    }
    // Empty pick = "Use my account default": OMIT template_key entirely so the server
    // (forgenotes-create-session) applies forgenotes_user_settings.default_template_key.
    // An explicit pick — including General — is always sent and always wins.
    if (meta.template_key) body.template_key = meta.template_key
    const created = await callFn('forgenotes-create-session', { body })
    const sessionId = created.session && created.session.id
    if (!sessionId) throw new Error('No session id returned')

    // A previous run may have fully uploaded + finalized this recording (e.g. a retry
    // that raced the automatic post-stop upload). Nothing to upload — clear the local
    // copy and link to the meeting.
    const sessionStatus = String((created.session && created.session.status) || '')
    if (created.existing && sessionStatus && sessionStatus !== 'created' && sessionStatus !== 'uploading') {
      await window.desktop.markUploaded(localId, sessionId)
      void analytics?.capture('upload_completed')
      await refreshPending()
      await diag(`upload skipped for ${localId}: session ${sessionId} already ${sessionStatus}`)
      showUploaded(sessionId, 'Already uploaded: ForgeNotes has this meeting.')
      return
    }

    const have = new Map()
    for (const c of created.chunks || []) have.set(`${c.track}:${c.seq}`, c)

    let done = 0
    let resumed = 0
    let videoDropped = null
    for (const saved of FnScreenVideo.audioFirst(seqd)) {
      if (saved.track === FnScreenVideo.TRACK && videoDropped) { done += 1; continue }
      let s
      try {
        s = { ...saved, blob: saved.blob || new Blob([await window.desktop.readSegment(localId, saved)], { type: FnScreenVideo.segmentType(saved.track) }) }
      } catch (e) {
        // A damaged video part on this computer drops the rest of the video, never the meeting.
        if (saved.track !== FnScreenVideo.TRACK) throw e
        videoDropped = e.message || 'video part unreadable'
        await diag(`video for ${localId} not uploaded from part ${saved.seq}: ${videoDropped}`)
        done += 1
        continue
      }
      const sha = await sha256Hex(await s.blob.arrayBuffer())
      const prev = have.get(`${s.track}:${s.seq}`)
      const alreadyUploaded = prev && (prev.sha256 ? prev.sha256 === sha : Number(prev.bytes) === s.blob.size)
      if (alreadyUploaded) {
        resumed += 1
      } else if (s.track === FnScreenVideo.TRACK) {
        // The video is a courtesy beside the meeting: a part the server refuses (a plan without
        // video, a part it will not take) or that will not go up after every retry drops the
        // rest of the video, and the meeting is finished with its audio.
        if (videoDropped) { done += 1; continue }
        try {
          await uploadSegmentWithRetry(sessionId, s, sha)
        } catch (e) {
          videoDropped = e.message || 'upload failed'
          await diag(`video for ${localId} not uploaded from part ${s.seq}: ${videoDropped}`)
        }
      } else {
        await uploadSegmentWithRetry(sessionId, s, sha)
      }
      done += 1
      setStatus(`Uploading… ${done}/${seqd.length}${resumed ? ` (${resumed} already done)` : ''}`, 'busy')
    }

    // duration_seconds is captured audio (the recording clock leaves out pauses and sleep);
    // ended_at is when recording stopped, not when this upload finished. mic_muted_spans: the
    // stretches in which the microphone was muted, on the same clock ([] when never muted).
    await callFn('forgenotes-finalize-session', {
      body: {
        session_id: sessionId,
        duration_seconds: meta.durationSec || 0,
        ...FnCaptureClock.finalizeTimes(meta, localId, seqd),
        mic_muted_spans: FnMicMute.finalizeMutedSpans(meta, seqd),
      },
    })

    await window.desktop.markUploaded(localId, sessionId)
      void analytics?.capture('upload_completed')
    await refreshPending()
    await diag(`upload complete ${localId} -> session ${sessionId} (${seqd.length} segments, ${resumed} resumed)`)

    showUploaded(sessionId, 'Uploaded. ForgeNotes is transcribing it now.')
    $('title').value = ''
  } catch (e) {
    setStatus(`Upload failed. It is saved on this device: retry from Recordings. (${e.message})`, 'error')
    await diag(`upload run failed for ${localId}: ${e.message}${e.httpStatus ? ` (HTTP ${e.httpStatus})` : ''}`)
  } finally {
    activeUploads.delete(localId)
    await refreshPending()
  }
}

// ---------------------------------------------------------------- saved recordings
// The list in the sidebar, and the pane for the one that is chosen: its facts, a player
// and what can be done with it. layout.js decides which pane is showing.
let pendingItems = [] // the last list read from disk
let selectedLocalId = null // the recording in the pane, if any
let playingLocalId = null // the recording in the player, if any
let stopLocalPlayback = () => {}

function clockText(seconds) {
  const whole = Math.max(0, Math.floor(seconds))
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`
}

function trackLabel(track) {
  return { mic: 'You', system: 'Call audio', video: 'Video' }[track] || track
}

function formatLength(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0))
  if (total < 60) return `${total} sec`
  const minutes = Math.round(total / 60)
  if (minutes < 60) return `${minutes} min`
  return minutes % 60 ? `${Math.floor(minutes / 60)} hr ${minutes % 60} min` : `${Math.floor(minutes / 60)} hr`
}

function formatDay(iso, { time = true } = {}) {
  if (!iso) return 'Unknown time'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return 'Unknown time'
  const clock = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  const midnight = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const days = Math.round((midnight(new Date()) - midnight(d)) / 86400000)
  const day = days === 0 ? 'Today' : days === 1 ? 'Yesterday' : d.toLocaleDateString(undefined, days < 7 ? { weekday: 'short' } : { month: 'short', day: 'numeric' })
  return time ? `${day}, ${clock}` : day
}

function isRecordingNow(item) {
  return Boolean(rec && `rec_${rec.startedAt}` === item.localId)
}

// What there is to say about a recording beyond its date and length, in words. Nothing
// for one that is safely uploaded.
function pendingStatus(item) {
  if (isRecordingNow(item)) return 'Recording now'
  if (activeUploads.has(item.localId)) return 'Uploading'
  const state = item.meta.state
  if (state === 'uploaded') return ''
  if (state === 'recording') return 'Interrupted, recovered'
  if (state === 'damaged') return 'Cannot be read'
  return 'Not uploaded'
}

// Which heading a recording sits under in the list.
function dayGroup(iso) {
  const d = new Date(iso || '')
  if (Number.isNaN(d.getTime())) return 'Earlier'
  const midnight = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const days = Math.round((midnight(new Date()) - midnight(d)) / 86400000)
  if (days <= 0) return 'Today'
  if (days === 1) return 'Yesterday'
  if (days < 7) return 'This week'
  return d.getFullYear() === new Date().getFullYear() ? d.toLocaleDateString(undefined, { month: 'long' }) : d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
}

function rowFacts(item) {
  const d = new Date(item.meta.createdAt || '')
  if (Number.isNaN(d.getTime())) return formatLength(item.meta.durationSec)
  const group = dayGroup(item.meta.createdAt)
  const when = group === 'Today' || group === 'Yesterday'
    ? d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
    : group === 'This week' ? d.toLocaleDateString(undefined, { weekday: 'long' }) : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  return `${when} · ${formatLength(item.meta.durationSec)}`
}

// Open folder and Delete, in the system's own menu.
async function recordingMenu(item) {
  const busy = activeUploads.has(item.localId) || isRecordingNow(item)
  const choice = await window.desktop.popupMenu([
    { id: 'folder', label: 'Open Folder' },
    { type: 'separator' },
    { id: 'delete', label: 'Delete…', enabled: !busy },
  ])
  if (choice === 'folder') window.desktop.openRecordingFolder(item.localId).catch((e) => setStatus(e.message, 'error'))
  else if (choice === 'delete') void discardPending(item.localId)
}

const PLAY_ICON = '<svg viewBox="0 0 14 14" fill="currentColor" aria-hidden="true"><path d="M3 1.6v10.8a.6.6 0 0 0 .9.5l9-5.4a.6.6 0 0 0 0-1L3.900 1.100a.6.6 0 0 0-.9.5z"/></svg>'
const PAUSE_ICON = '<svg viewBox="0 0 14 14" fill="currentColor" aria-hidden="true"><rect x="2.5" y="1.500" width="3.200" height="11" rx="1"/><rect x="8.300" y="1.500" width="3.200" height="11" rx="1"/></svg>'

// The player as it stands before anything is loaded: a Play button and the length.
function renderIdlePlayer(item) {
  const panel = $('local-player')
  panel.replaceChildren()
  const play = document.createElement('button')
  play.type = 'button'; play.className = 'play'; play.innerHTML = PLAY_ICON
  play.setAttribute('aria-label', 'Play')
  play.disabled = item.meta.state === 'damaged' || isRecordingNow(item)
  play.onclick = () => playLocalRecording(item.localId).catch((e) => setStatus(e.message, 'error'))
  const seek = document.createElement('input'); seek.type = 'range'; seek.min = '0'; seek.max = '1'; seek.value = '0'; seek.disabled = true
  seek.setAttribute('aria-label', 'Playback position')
  const clock = document.createElement('span'); clock.className = 'time'
  clock.textContent = `0:00 / ${clockText(item.meta.durationSec || 0)}`
  panel.append(play, seek, clock)
}

async function playLocalRecording(localId) {
  stopLocalPlayback()
  const files = (await window.desktop.playback(localId)).files.filter((f) => f.track !== FnScreenVideo.TRACK)
  if (!files.length) throw new Error('No playable audio is saved.')
  if (selectedLocalId !== localId) return // another recording was chosen while this one loaded
  const panel = $('local-player'); panel.replaceChildren()
  playingLocalId = localId
  const toggle = document.createElement('button'); toggle.className = 'play'; toggle.type = 'button'
  const select = document.createElement('select'); select.setAttribute('aria-label', 'Who to hear')
  const trackNames = [...new Set(files.map((f) => f.track))]
  for (const name of ['everyone', ...trackNames]) {
    const option = document.createElement('option'); option.value = name; option.textContent = name === 'everyone' ? 'Everyone' : trackLabel(name); select.appendChild(option)
  }
  const seek = document.createElement('input'); seek.type = 'range'; seek.min = '0'; seek.step = '0.1'
  const total = Math.max(...files.map((f) => (f.startOffsetMs + f.durationMs) / 1000))
  seek.max = String(total); seek.value = '0'
  seek.setAttribute('aria-label', 'Playback position')
  const clock = document.createElement('span'); clock.className = 'time'
  const showClock = (seconds) => { clock.textContent = `${clockText(seconds)} / ${clockText(total)}` }
  showClock(0)
  let players = []; let pendingTimers = []; let position = 0; let playing = true; let playGeneration = 0
  const showPlaying = (on) => { playing = on; toggle.innerHTML = on ? PAUSE_ICON : PLAY_ICON; toggle.setAttribute('aria-label', on ? 'Pause' : 'Play') }
  showPlaying(true)
  function clearTimers() { pendingTimers.forEach((t) => clearTimeout(t)); pendingTimers = [] }
  function pause() { clearTimers(); players.forEach((p) => p.pause()) }
  function dispose() { clearTimers(); players.forEach(p => { p.onended = null; p.ontimeupdate = null; p.onerror = null; p.onloadedmetadata = null; p.removeAttribute('src'); p.load() }) }
  function playAt(seconds) {
    pause(); dispose(); players = []; position = seconds
    const gen = ++playGeneration
    const selected = select.value === 'everyone' ? trackNames : [select.value]
    const plan = FnPlaybackSync.planPlaybackStep(files, selected, seconds)
    if (!plan.active.length || !plan.master) { showPlaying(false); return }
    position = plan.effectiveSec
    seek.value = String(position)
    showClock(position)
    const masterFile = plan.master
    const activeEntries = []
    let readyCount = 0
    const startAligned = () => {
      if (gen !== playGeneration || !playing) return
      for (const entry of activeEntries) {
        entry.audio.currentTime = entry.offsetSec
      }
      for (const entry of activeEntries) {
        entry.audio.play().catch(() => { if (gen === playGeneration) showPlaying(false) })
      }
      // Schedule tracks that begin later than effectiveSec so they join at their real
      // startOffsetMs instead of playing early at t=0.
      for (const later of plan.upcoming) {
        const timer = setTimeout(() => {
          if (gen !== playGeneration || !playing) return
          const audio = new Audio(later.file.url)
          players.push(audio)
          audio.onloadedmetadata = () => {
            if (gen !== playGeneration || !playing) return
            audio.currentTime = Math.max(0, position - later.file.startOffsetMs / 1000)
            audio.play().catch(() => {})
          }
          audio.onerror = () => { if (gen === playGeneration) { pause(); setStatus('A saved segment could not be played. Open its folder to inspect it.', 'error') } }
        }, later.delayMs)
        pendingTimers.push(timer)
      }
    }
    for (const item of plan.active) {
      const { file, offsetSec } = item
      const audio = new Audio(file.url)
      players.push(audio)
      activeEntries.push({ audio, file, offsetSec })
      audio.onloadedmetadata = () => {
        if (gen !== playGeneration) return
        readyCount += 1
        if (readyCount === activeEntries.length) startAligned()
      }
      audio.onerror = () => { if (gen === playGeneration) { pause(); setStatus('A saved segment could not be played. Open its folder to inspect it.', 'error') } }
      if (file === masterFile) {
        audio.ontimeupdate = () => { if (gen !== playGeneration) return; position = file.startOffsetMs / 1000 + audio.currentTime; seek.value = String(position); showClock(position) }
        audio.onended = () => {
          if (gen !== playGeneration) return
          const nextSec = FnPlaybackSync.nextPlaybackSeconds(files, selected, (file.startOffsetMs + file.durationMs) / 1000)
          if (nextSec !== null) playAt(nextSec)
          else { showPlaying(false); pause() }
        }
      }
    }
  }
  toggle.onclick = () => { showPlaying(!playing); if (playing) playAt(position >= Number(seek.max) ? 0 : position); else pause() }
  seek.oninput = () => playAt(Number(seek.value))
  select.onchange = () => playAt(position)
  stopLocalPlayback = () => {
    pause(); dispose()
    playingLocalId = null
    stopLocalPlayback = () => {}
    const item = pendingItems.find((x) => x.localId === selectedLocalId)
    if (item) renderIdlePlayer(item)
    else panel.replaceChildren()
  }
  panel.append(toggle, seek, clock, select)
  playAt(0)
}

// Fills the pane for the chosen recording.
function renderDetail() {
  const item = pendingItems.find((x) => x.localId === selectedLocalId)
  if (!item) return
  const damaged = item.meta.state === 'damaged'
  const uploaded = item.meta.state === 'uploaded'
  const uploading = activeUploads.has(item.localId)
  const recordingNow = isRecordingNow(item)
  $('d-title').textContent = item.meta.title || 'Untitled meeting'
  $('d-title').title = $('d-title').textContent
  const setup = item.meta.capture_profile === 'room_single_mic' ? 'In person' : 'Online call'
  $('d-facts').textContent = damaged
    ? 'Open its folder to inspect the saved files'
    : `${formatDay(item.meta.createdAt)} · ${formatLength(item.meta.durationSec)} · ${setup}`
  const said = pendingStatus(item)
  $('d-status').textContent = said && !damaged ? ` · ${said}` : ''
  if (playingLocalId !== item.localId) renderIdlePlayer(item)

  // While this recording's upload run is in flight, the button must not start a second
  // parallel run (that's how duplicate meetings were created).
  const upload = $('d-upload')
  upload.classList.toggle('hidden', uploaded || damaged)
  upload.textContent = uploading ? 'Uploading…' : 'Upload and transcribe'
  upload.disabled = uploading || recordingNow
  upload.onclick = () => retryPending(item.localId, upload)
  const open = $('d-open')
  const sessionId = uploaded && typeof item.meta.sessionId === 'string' ? item.meta.sessionId : ''
  open.classList.toggle('hidden', !sessionId || !CFG || !CFG.forgenotesHost)
  open.onclick = () => window.desktop.openExternal(`${CFG.forgenotesHost}/notes/m/${sessionId}?tab=notes`)
  $('d-more').onclick = () => void recordingMenu(item)
}

function selectRecording(localId) {
  if (selectedLocalId !== localId) stopLocalPlayback()
  selectedLocalId = localId
  for (const li of $('pending-list').querySelectorAll('li[data-local-id]')) li.firstElementChild.classList.toggle('sel', li.dataset.localId === localId)
  renderDetail()
  if (window.fnLayout) window.fnLayout.showDetail($('d-title').textContent)
}

let pendingRequest = 0

async function refreshPending() {
  const list = $('pending-list')
  const scope = currentRecordingScope()
  const req = ++pendingRequest
  if (!scope) {
    pendingItems = []
    $('pending-count').textContent = ''
    $('pending-empty').classList.remove('hidden')
    $('pending-note').classList.add('hidden')
    $('pending-view').classList.add('hidden')
    list.innerHTML = ''
    if (selectedLocalId) {
      stopLocalPlayback()
      selectedLocalId = null
      if (window.fnLayout) window.fnLayout.closeDetail()
    }
    if (window.fnLayout) window.fnLayout.changed()
    return
  }
  const items = await window.desktop.listPending()
  if (req !== pendingRequest || currentRecordingScope() !== scope) return
  pendingItems = items
  $('pending-count').textContent = items.length ? String(items.length) : ''
  $('pending-empty').classList.toggle('hidden', items.length > 0)
  $('pending-note').classList.toggle('hidden', !items.length)
  $('pending-view').classList.toggle('hidden', !items.length)
  list.innerHTML = ''
  let group = null
  for (const item of items) {
    const heading = dayGroup(item.meta.createdAt)
    if (heading !== group) {
      group = heading
      const head = document.createElement('li')
      head.className = 'group-head'
      head.textContent = heading
      list.appendChild(head)
    }
    const li = document.createElement('li')
    li.dataset.localId = item.localId
    const row = document.createElement('button')
    row.type = 'button'
    row.className = `row${item.localId === selectedLocalId ? ' sel' : ''}`
    const txt = document.createElement('span'); txt.className = 'txt'
    const title = document.createElement('span'); title.className = 't clip'
    title.textContent = item.meta.title || 'Untitled meeting'
    const sub = document.createElement('span'); sub.className = 'm clip'
    const said = pendingStatus(item)
    sub.textContent = item.meta.state === 'damaged' ? said : said ? `${rowFacts(item)} · ${said}` : rowFacts(item)
    txt.append(title, sub)
    row.appendChild(txt)
    row.onclick = () => selectRecording(item.localId)
    row.oncontextmenu = (e) => { e.preventDefault(); void recordingMenu(item) }
    li.appendChild(row)
    list.appendChild(li)
  }
  // The chosen recording may have changed (uploaded, renamed) or gone (deleted).
  if (selectedLocalId) {
    if (items.some((item) => item.localId === selectedLocalId)) renderDetail()
    else {
      stopLocalPlayback()
      selectedLocalId = null
      if (window.fnLayout) window.fnLayout.closeDetail()
    }
  }
  if (window.fnLayout) window.fnLayout.changed()
}

async function retryPending(localId, btn) {
  if (!auth) {
    setStatus('Sign in first, then retry.', 'warn')
    return
  }
  if (activeUploads.has(localId)) {
    setStatus('This recording is already uploading.', 'warn')
    return
  }
  if (btn) {
    btn.disabled = true
    btn.textContent = 'Uploading…'
  }
  try {
    const { meta, files } = await window.desktop.playback(localId)
    const seqd = files.map(({ url, ...segment }) => segment)
    if (!seqd.length) throw new Error('No audio on disk')
    await uploadSegments(localId, meta, seqd)
  } catch (e) {
    setStatus(`Retry failed: ${e.message}`, 'error')
    if (btn) {
      btn.disabled = false
      btn.textContent = 'Retry'
    }
  }
}

async function discardPending(localId) {
  if (!window.confirm('Delete this local recording permanently?')) return
  await window.desktop.deleteRecording(localId)
  await refreshPending()
}

// ---------------------------------------------------------------- helpers
function setStatus(text, kind) {
  const el = $('status')
  if (!text) {
    el.classList.add('hidden')
    el.textContent = ''
    delete el.dataset.said
    return
  }
  sayCallAudio(el, text)
  el.className = `msg ${kind || 'busy'}`
  el.classList.remove('hidden')
}

// ---------------------------------------------------------------- events
function wireEvents() {
  $('login-btn').onclick = async () => {
    const email = $('login-email').value.trim()
    const password = $('login-password').value
    hide('login-error')
    if (!email || !password) {
      $('login-error').textContent = 'Enter your email and password.'
      show('login-error')
      return
    }
    $('login-btn').disabled = true
    $('login-btn').textContent = 'Signing in…'
    try {
      await signIn(email, password)
      $('login-password').value = ''
      await enterRecorderOrMfa()
    } catch (e) {
      $('login-error').textContent = e.message
      show('login-error')
    } finally {
      $('login-btn').disabled = false
      $('login-btn').textContent = 'Sign in'
    }
  }
  $('login-password').onkeydown = (e) => {
    if (e.key === 'Enter') $('login-btn').click()
  }
  $('sso-btn').onclick = async () => {
    const email = $('login-email').value.trim()
    hide('login-error')
    if (!email || !email.includes('@')) {
      $('login-error').textContent = 'Enter your work email address to sign in with SSO.'
      show('login-error')
      $('login-email').focus()
      return
    }
    setSsoWaiting(true)
    try {
      const res = await window.desktop.ssoStart(email)
      if (!res?.ok) {
        setSsoWaiting(false)
        $('login-error').textContent = res?.message || 'Single sign-on could not start. Try again.'
        show('login-error')
      }
    } catch {
      setSsoWaiting(false)
      $('login-error').textContent = 'Single sign-on could not start. Try again.'
      show('login-error')
    }
  }
  const startOAuthProvider = async (provider) => {
    if (ssoWaiting) return
    hide('login-error')
    setSsoWaiting(true)
    const typedEmail = $('login-email').value.trim()
    if (ssoEnabledOnServer && typedEmail.includes('@')) {
      try {
        const policy = await window.desktop.ssoDomainPolicy?.(typedEmail)
        if (policy?.policy === 'enforced') {
          setSsoWaiting(false)
          $('sso-btn').click()
          return
        }
      } catch { /* fall through to server hook enforcement */ }
    }
    try {
      const res = await window.desktop.oauthStart(provider)
      if (!res?.ok) {
        setSsoWaiting(false)
        $('login-error').textContent = res?.message || 'Sign-in could not start. Try again.'
        show('login-error')
      }
    } catch {
      setSsoWaiting(false)
      $('login-error').textContent = 'Sign-in could not start. Try again.'
      show('login-error')
    }
  }
  if ($('google-btn')) $('google-btn').onclick = () => startOAuthProvider('google')
  if ($('apple-btn')) $('apple-btn').onclick = () => startOAuthProvider('apple')
  $('sso-cancel-btn').onclick = () => {
    cancelSsoIfWaiting()
    hide('login-error')
  }
  window.desktop.onSsoResult?.(async (result) => {
    setSsoWaiting(false)
    if (result?.status === 'success' && result.session) {
      hide('login-error')
      if ($('login-password')) $('login-password').value = ''
      localMode = false
      setAuth(result.session, { pendingMfa: true, bumpGeneration: true })
      await enterRecorderOrMfa()
      return
    }
    if (result?.message) {
      $('login-error').textContent = result.message
      show('login-error')
    }
  })

  startMuted = FnMicMute.readStartMuted(prefs())
  armedMute = startMuted
  $('start-muted').checked = startMuted
  // Auto-upload is strictly scoped per signed-in user; never read legacy unscoped storage.
  applyAutoUploadPreference()
  $('auto-upload').onchange = (e) => {
    if (auth && auth.mfaVerified && auth.user_id) {
      FnAuthSession.writeAutoUpload(prefs(), auth.user_id, e.target.checked)
    }
  }
  // Live captions: the same choice as the panel's Turn off, so it can be turned back on.
  $('live-captions').onchange = (e) => setLiveCaptions(e.target.checked)
  // "Announce recording aloud" — on unless the user switched it off. Set before
  // setCaptureProfile() below so the consent line renders with the right wording.
  let announceOn = true
  try { announceOn = localStorage.getItem(ANNOUNCE_KEY) !== 'false' } catch { /* storage unavailable: stay on */ }
  $('announce-recording').checked = announceOn
  $('announce-recording').onchange = (e) => {
    try { localStorage.setItem(ANNOUNCE_KEY, String(e.target.checked)) } catch { /* applies to this session only */ }
    renderAnnounceVoiceRow()
    renderConsentCopy()
  }
  $('announce-voice').onchange = (e) => {
    try { localStorage.setItem(ANNOUNCE_VOICE_KEY, e.target.value) } catch { /* applies to this session only */ }
  }
  $('announce-preview').onclick = previewAnnounceVoice
  // Read the voice list now so the picker is filled long before recording starts.
  announceVoicesLoaded = loadAnnounceVoices()
  $('local-record-btn').onclick = async () => {
    localMode = true
    applyAutoUploadPreference()
    await window.desktop.setRecordingAccount?.('local')
    await enterRecorder()
    await refreshPending()
  }
  $('signout-btn').onclick = signOut
  $('mfa-signout-btn').onclick = signOut
  $('mfa-enroll-signout-btn').onclick = signOut
  $('mfa-toggle-mode-btn').onclick = () => setMfaRecoveryMode(!mfaRecoveryMode)
  $('mfa-code').oninput = (e) => { e.target.value = FnMfa.normalizeTotpCode(e.target.value) }
  $('mfa-code').onkeydown = (e) => { if (e.key === 'Enter') $('mfa-verify-btn').click() }
  $('mfa-recovery-code').onkeydown = (e) => { if (e.key === 'Enter') $('mfa-verify-btn').click() }
  $('mfa-verify-btn').onclick = async () => {
    if (!auth?.access_token) return
    hide('mfa-error')
    $('mfa-verify-btn').disabled = true
    try {
      if (mfaRecoveryMode) {
        await FnMfa.redeemRecoveryCode({
          supabaseUrl: CFG.supabaseUrl,
          anonKey: CFG.supabaseAnonKey,
          accessToken: auth.access_token,
          code: $('mfa-recovery-code').value,
        })
        await refreshSession(auth.refresh_token, { pendingMfa: true })
      } else {
        if (!pendingMfaFactorId) {
          const reloaded = await FnMfa.checkMfaGate({
            supabaseUrl: CFG.supabaseUrl,
            anonKey: CFG.supabaseAnonKey,
            accessToken: auth.access_token,
          })
          pendingMfaFactorId = reloaded.factorId
        }
        const upgraded = await FnMfa.verifyTotpCode({
          supabaseUrl: CFG.supabaseUrl,
          anonKey: CFG.supabaseAnonKey,
          accessToken: auth.access_token,
          factorId: pendingMfaFactorId,
          code: $('mfa-code').value,
        })
        setAuth(upgraded, { pendingMfa: true })
      }
      await enterRecorderOrMfa()
    } catch (e) {
      $('mfa-error').textContent = e?.message || 'Verification failed. Try again.'
      show('mfa-error')
    } finally {
      $('mfa-verify-btn').disabled = false
    }
  }
  $('mfa-open-web-btn').onclick = () => window.desktop.openExternal(FnMfa.MFA_SETTINGS_URL)
  if ($('settings-mfa-btn')) $('settings-mfa-btn').onclick = () => window.desktop.openExternal(FnMfa.MFA_SETTINGS_URL)
  $('mfa-retry-btn').onclick = async () => {
    if (!auth?.refresh_token) return
    hide('mfa-enroll-error')
    $('mfa-retry-btn').disabled = true
    try {
      await refreshSession(auth.refresh_token, { pendingMfa: true })
      await enterRecorderOrMfa()
      if (!$('mfa-enroll-view').classList.contains('hidden')) {
        $('mfa-enroll-error').textContent = 'Two-factor authentication is still not enabled on this account.'
        show('mfa-enroll-error')
      }
    } catch {
      $('mfa-enroll-error').textContent = 'Could not check your account status. Try again.'
      show('mfa-enroll-error')
    } finally {
      $('mfa-retry-btn').disabled = false
    }
  }
  $('start-btn').onclick = startRecording
  $('pause-btn').onclick = togglePause
  $('stop-btn').onclick = () => stopRecording('manual')
  // Stop on silence: the setting, and the answer to "Still there?" (button or notification).
  renderSilenceSetting(FnSilence.readCachedSilenceMinutes(prefs()))
  $('silence-minutes').onchange = (e) => saveSilenceSetting(Number(e.target.value))
  $('silence-retry').onclick = () => loadSilenceSetting()
  $('silence-keep').onclick = keepRecording
  window.desktop.onSilenceKeep(keepRecording)
  // The computer going to sleep and waking up (main.js forwards powerMonitor).
  window.desktop.onPower(onPower)
  // Calendar prompt to record: the two settings (main keeps them).
  $('cal-remind').onchange = (e) => saveCalendarSettings({ remind: e.target.checked })
  $('cal-auto').onchange = (e) => saveCalendarSettings({ autoStart: e.target.checked })
  void loadCalendarSettings()
  renderCalendarGroup()
  $('preflight-btn').onclick = runPreflight
  $('mic').onchange = () => { if (!rec) runPreflight() }
  // Mute my microphone: the button (pressed by the bar, the popover and the shortcut too) and
  // the setting every recording starts from.
  $('mute-btn').onclick = toggleMute
  $('start-muted').onchange = (e) => {
    startMuted = e.target.checked
    FnMicMute.saveStartMuted(startMuted, prefs())
    if (!rec) armedMute = startMuted
    renderMute()
  }
  $('system').addEventListener('change', renderMute)
  $('screen-video').addEventListener('change', (e) => {
    FnScreenVideo.writePreference(prefs(), e.target.checked)
    renderScreenVideo()
  })
  $('mode-online').onclick = () => { setCaptureProfile('remote_dual_track'); renderScreenVideo() }
  $('mode-room').onclick = () => setCaptureProfile('room_single_mic')
  $('source').onchange = () => setCaptureProfile($('source').value === 'in_person' ? 'room_single_mic' : 'remote_dual_track', { syncSource: false })
  setCaptureProfile(localStorage.getItem('forgenotes_capture_profile') === 'room_single_mic' ? 'room_single_mic' : 'remote_dual_track', { check: false })

  // Guard against losing an in-progress recording on accidental close.
  window.addEventListener('beforeunload', (e) => {
    if (rec) {
      e.preventDefault()
      e.returnValue = ''
    }
  })
}

boot()


// ── Live captions panel ──────────────────────────────────────────────────────
// The engine lives in transcriber.js (a module); this owns only pixels.
//
// The panel follows the newest words by itself: nobody should have to scroll down to keep up.
// It stops following only when the person scrolls up (wheel, trackpad, keys or the scrollbar),
// because reading what was said two minutes ago is what the panel is for, and it follows again
// when they scroll back to the end or press Latest. A scroll the person did not make (new
// text, the panel or the window changing size) never turns following off.
let liveFollowing = true
let liveUserScrollAt = 0
const LIVE_USER_SCROLL_MS = 400
const LIVE_END_SLACK_PX = 24

function liveAtEnd(el) { return el.scrollTop + el.clientHeight >= el.scrollHeight - LIVE_END_SLACK_PX }
function liveToEnd() {
  const el = $('live-scroll')
  el.scrollTop = el.scrollHeight
}
function liveFollow(on) {
  liveFollowing = on
  $('live-latest').classList.toggle('hidden', on)
}

function liveSetState(text) { $('live-state').textContent = text }

// Settings > Recording and the panel's Turn off say the same thing, so captions turned off can
// be turned back on. Turned on during a recording, they start for it (unless it is paused:
// then from the next recording).
function setLiveCaptions(on) {
  if (!window.fnLive) { $('live-captions').checked = true; return }
  window.fnLive.setEnabled(on)
  const current = rec
  // Turned off during a recording: the panel goes, and a line says where to turn them back on.
  $('live-off-note').classList.toggle('hidden', on || !current || current.stopping)
  if (on && current && !current.stopping && !current.paused) { liveClear(); window.fnLive.start({ micStream: current.micStream, systemStream: current.systemStream }) }
}

// Each start of the captions begins with an empty panel: never the last recording's words.
function liveClear() {
  $('live-text').textContent = ''
  liveSetState('')
  $('live-off-note').classList.add('hidden')
}

// What the engine last said it is doing ('listening', 'paused', ...).
let liveState = 'idle'

// Muted with no call audio, there is nothing to caption, and the state line says so.
function liveMutedWords() {
  const current = rec
  if (!current || !current.mute || typeof current.mute.muted !== 'function' || !current.mute.muted()) return ''
  const call = current.systemStream && current.systemStream.getAudioTracks().some((t) => t.readyState === 'live')
  return call ? '' : 'muted, nothing to caption'
}
function liveShowListening() {
  if (liveState === 'listening') liveSetState(liveMutedWords() || 'listening')
}

window.addEventListener('fn-live', (event) => {
  const d = event.detail || {}
  const panel = $('live-panel')
  if (d.type === 'ready') {
    $('live-toggle').textContent = window.fnLive.enabled() ? 'Turn off' : 'Turn on'
    $('live-captions').checked = window.fnLive.enabled()
    return
  }
  if (d.type === 'enabled') {
    $('live-toggle').textContent = d.enabled ? 'Turn off' : 'Turn on'
    $('live-captions').checked = d.enabled
    if (!d.enabled) panel.classList.add('hidden')
    return
  }
  if (d.type === 'progress') {
    panel.classList.remove('hidden')
    liveSetState(`downloading model… ${d.progress}%`)
    return
  }
  if (d.type === 'state') {
    liveState = d.state
    if (d.state === 'idle') { panel.classList.add('hidden'); $('live-off-note').classList.add('hidden'); return }
    panel.classList.remove('hidden')
    if (d.state === 'loading') liveSetState('loading model…')
    else if (d.state === 'listening') { liveShowListening(); liveFollow(true) }
    else if (d.state === 'paused') liveSetState('paused')
    else if (d.state === 'unsupported') { liveSetState('unavailable on this machine'); $('live-text').textContent = 'Live captions need WebGPU, which this machine does not offer. Recording is unaffected.' }
    else if (d.state === 'failed') { liveSetState('stopped'); if (d.message) $('live-text').textContent = d.message }
    return
  }
  if (d.type === 'text') {
    panel.classList.remove('hidden')
    $('live-text').textContent = d.text
    if (liveFollowing) liveToEnd()
  }
})

{
  const scroller = $('live-scroll')
  // Chromium would otherwise keep an older line in place as text is added, which is a scroll
  // the person did not make.
  scroller.style.overflowAnchor = 'none'
  const byPerson = () => { liveUserScrollAt = Date.now() }
  for (const type of ['wheel', 'touchmove', 'pointerdown', 'keydown']) scroller.addEventListener(type, byPerson, { passive: true })
  scroller.addEventListener('scroll', () => {
    if (liveAtEnd(scroller)) { liveFollow(true); return }
    if (Date.now() - liveUserScrollAt <= LIVE_USER_SCROLL_MS) liveFollow(false)
    else if (liveFollowing) liveToEnd()
  })
  // The panel or the text changing size (a taller window, a sentence appearing above the
  // panel) moves the end without any scroll event.
  if (typeof ResizeObserver === 'function') {
    const stay = new ResizeObserver(() => { if (liveFollowing) liveToEnd() })
    stay.observe(scroller)
    stay.observe($('live-text'))
  }
}

// Mute and call audio change what there is to caption (mic-mute.js, where the app has it).
{
  const sync = () => liveShowListening()
  if ($('mute-btn')) new MutationObserver(sync).observe($('mute-btn'), { attributes: true, attributeFilter: ['aria-pressed'] })
  if ($('cap-system')) new MutationObserver(sync).observe($('cap-system'), { childList: true, characterData: true, subtree: true })
}

$('live-latest').addEventListener('click', () => {
  liveFollow(true)
  liveToEnd()
})

$('live-toggle').addEventListener('click', () => {
  setLiveCaptions(!window.fnLive.enabled())
})
