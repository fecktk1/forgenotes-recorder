// The app around the recorder window. Shared by the macOS and Windows apps: keep the two
// copies identical.
//
// The recorder itself is one page (renderer/index.html in the main window): it captures,
// checkpoints and uploads, and it stays loaded for as long as the app runs. Everything here
// is a way to see it and reach it without that window in front:
//   - the menu bar (macOS) or tray (Windows) icon, with a popover to start and stop;
//   - a small bar that floats over the call while a recording runs;
//   - the application and tray menus, with Check for Updates;
//   - a quick note: a shortcut that works from any app opens a small panel, Enter keeps
//     the note on this computer (notes-outbox.js) and the recorder page uploads it;
//   - a shortcut that mutes and unmutes the microphone from any app, held only while an
//     Online call is being recorded;
//   - closing the window hides it, so a recording is never ended by a stray click.
// The popover and the bar are separate pages with their own tiny preload
// (preload-surface.js). They are shown the recorder's state and can ask for a handful of
// named actions; they cannot reach recordings, the sign-in token or anything else.
'use strict'

const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const crypto = require('node:crypto')
const { app, BrowserWindow, Menu, Tray, dialog, globalShortcut, ipcMain, nativeImage, nativeTheme, screen, shell: desktop } = require('electron')
const { createOutbox } = require('./notes-outbox')

const IS_MAC = process.platform === 'darwin'
const SURFACE_DIR = path.join(__dirname, 'renderer', 'surfaces')
const STORE_PAGE = 'ms-windows-store://pdp/?productid=9P45688V8XJJ' // ForgeNotes in the Microsoft Store
// What a surface may ask for. Anything else is dropped.
const TO_RECORDER = new Set(['start', 'stop', 'pause', 'mute', 'mode', 'keep', 'captions', 'title'])
const TO_SHELL = new Set(['recordings', 'settings', 'open', 'updates', 'hide', 'quit', 'new-note', 'note', 'open-note'])
// Links other things on this computer can open: forgenotes-recorder://note/new (the quick
// note panel) and forgenotes-recorder://note/<id> (that note, in the browser). The macOS
// widget uses them; so can a shortcut or a script.
const LINK_SCHEME = 'forgenotes-recorder'
const NOTE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// What a link asks for: { type: 'new-note' }, { type: 'open-note', id }, or null.
function parseLink(value) {
  if (typeof value !== 'string' || value.length > 200) return null
  const match = /^forgenotes-recorder:\/\/note\/([A-Za-z0-9-]+)\/?$/i.exec(value.trim())
  if (!match) return null
  if (match[1].toLowerCase() === 'new') return { type: 'new-note' }
  return NOTE_ID.test(match[1]) ? { type: 'open-note', id: match[1].toLowerCase() } : null
}

// The few latest notes, as the recorder page reports them: only an id, a one-line title and
// a time ever leave the page, and only for the signed-in account.
function cleanNoteList(value) {
  if (!Array.isArray(value)) return []
  const list = []
  for (const row of value.slice(0, 5)) {
    if (!row || typeof row.id !== 'string' || !NOTE_ID.test(row.id)) continue
    const title = String(row.title || '').replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120)
    const at = typeof row.at === 'string' && Number.isFinite(Date.parse(row.at)) ? new Date(row.at).toISOString() : null
    list.push({ id: row.id.toLowerCase(), title: title || 'Untitled note', at })
  }
  return list
}

// The next meetings on the calendar, as main hands them over: a key to ask for one by, a
// one-line title, the start time, and whether it has begun. Nothing else reaches a surface.
function cleanMeetingList(value) {
  if (!Array.isArray(value)) return []
  const list = []
  for (const row of value.slice(0, 3)) {
    if (!row || typeof row.key !== 'string' || !row.key || row.key.length > 400) continue
    const at = typeof row.at === 'string' && Number.isFinite(Date.parse(row.at)) ? new Date(row.at).toISOString() : null
    if (!at) continue
    const title = String(row.title || '').replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120)
    list.push({ key: row.key, title: title || 'Your meeting', at, now: row.now === true })
  }
  return list
}
const STOP_FOR_QUIT_MS = 20000
// The floating bar's width, and the most it may ask for (bar.js asks for room for a title).
const BAR_WIDTH = 440
const BAR_WIDTH_MAX = 640
// The quick note shortcut: the first of these the system lets the app have. Another app
// may already hold one (a shortcut belongs to whoever asked first).
const NOTE_KEYS = IS_MAC ? ['Control+Alt+N', 'Control+Alt+Command+N'] : ['Alt+Shift+N', 'Control+Alt+Shift+N']
// The mute shortcut: the person chooses the usual one, the other one, or none, in Settings.
// Held only while an Online call is being recorded (an In person recording has nothing to
// mute), so the keys are free for other apps the rest of the time. There is no automatic
// fallback: macOS reports a registration as made even when another app takes the keys, so
// "it worked" cannot be known here. Windows does report a refusal, and it is said in words.
const MUTE_KEYS = IS_MAC ? ['Control+Alt+M', 'Control+Alt+Command+M'] : ['Alt+Shift+M', 'Control+Alt+Shift+M']
const NOTE_SEND_MS = 45000 // how long one upload may take before it is tried again
const NOTE_RETRY_MS = 60000

// 'Control+Alt+N' as the system writes it: ⌃⌥N on macOS, Ctrl+Alt+N on Windows.
function keyLabel(accelerator) {
  const parts = String(accelerator || '').split('+').filter(Boolean)
  if (!parts.length) return ''
  if (IS_MAC) return parts.map((part) => ({ Control: '⌃', Alt: '⌥', Shift: '⇧', Command: '⌘' })[part] || part).join('')
  return parts.map((part) => ({ Control: 'Ctrl', Super: 'Win' })[part] || part).join('+')
}

// A shortcut a person may choose for the quick note, in the one order it is stored in:
// modifiers (at least one of Control, Alt, Command or the Windows key; Shift alone would
// swallow a capital letter in every app), then one letter, digit, function key or Space.
// Returns the accelerator, or '' when it is not one.
const NOTE_MODIFIERS = IS_MAC ? ['Control', 'Alt', 'Shift', 'Command'] : ['Control', 'Alt', 'Shift', 'Super']
function noteShortcut(value) {
  if (typeof value !== 'string' || value.length > 40) return ''
  const parts = value.split('+')
  const key = parts.pop()
  if (!/^([A-Z]|[0-9]|F([1-9]|1[0-9]|2[0-4])|Space)$/.test(key || '')) return ''
  if (!parts.length || new Set(parts).size !== parts.length || parts.some((part) => !NOTE_MODIFIERS.includes(part))) return ''
  if (!parts.some((part) => part !== 'Shift')) return ''
  return [...NOTE_MODIFIERS.filter((part) => parts.includes(part)), key].join('+')
}

// The system's own glass behind a window: vibrancy on macOS, Mica and Acrylic on Windows 11
// 22H2 and later. Elsewhere the pages paint a plain background.
const HAS_GLASS = IS_MAC || (process.platform === 'win32' && Number(os.release().split('.')[2]) >= 22621)
const glassQuery = () => ({ query: { glass: HAS_GLASS ? '1' : '0' } })

// 1.10.0 is newer than 1.9.3.
function isNewer(candidate, current) {
  const parts = (v) => String(v || '').split('-')[0].split('.').map((n) => parseInt(n, 10) || 0)
  const a = parts(candidate); const b = parts(current)
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0)
  }
  return false
}

// options:
//   getMainWindow()        the recorder window, or null
//   isRecorderFrame(frame) true for the recorder page's own top frame
//   handle(channel, fn)    registers an IPC handler answered only for the recorder page
//   getUpdater()           electron-updater's autoUpdater, or null when it cannot be used
//   log(line)              the diagnostics log
//   quitWhileRecording     'ask' when the shell must ask before quitting during a recording
//                          (Windows); omitted where main already does (macOS)
//   meetings()             optional: the next calendar meetings for the popover
//                          ([{ key, title, at, now }]); call refresh() when they change
//   recordMeeting(key)     optional: the popover's Record beside one of them
function createShell(options) {
  const { getMainWindow, isRecorderFrame, getUpdater, log, canHandleLink, onExternalLink } = options
  let tray = null
  let popover = null
  let bar = null
  let barPlaced = false
  let note = null // the quick note panel
  let noteKey = null // the shortcut the system gave the app, or null
  let noteChoice = 'default' // what the person asked for: 'default', 'off', or an accelerator
  let recentNotes = [] // the latest notes, for the popover and the macOS widget
  let pendingLink = null // a link that arrived before the app was ready
  let started = false
  let openExternal = (url) => desktop.openExternal(url)
  let account = null // who is signed in, as the recorder page says
  let sending = null // the note being uploaded: { ref, timer }
  let retryTimer = null
  let outbox = null
  const notes = () => outbox || (outbox = createOutbox(path.join(app.getPath('userData'), 'notes-outbox.json')))
  let quitting = false
  let state = { signedIn: false, recording: false, paused: false, timer: '00:00', recent: [], count: 0 }
  let muteKey = null // the mute shortcut the system gave the app for this recording, or null
  let muteRefused = false // this recording asked for the chosen one and the system refused it
  let muteChoice = 'usual' // what the person chose: 'usual', 'other' or 'off'
  let menuShape = '' // what the menus were last built for

  const mainWindow = () => { const w = getMainWindow(); return w && !w.isDestroyed() ? w : null }
  const alive = (w) => Boolean(w) && !w.isDestroyed()

  // ---------------------------------------------------------------- the recorder window
  function showMain(command) {
    const w = mainWindow()
    if (!w) return
    if (w.isMinimized()) w.restore()
    w.show()
    w.focus()
    if (command) w.webContents.send('shell:command', command)
  }

  function toRecorder(command) {
    const w = mainWindow()
    if (w) w.webContents.send('shell:command', command)
  }

  // Closing the window hides it: the recorder keeps running and stays one click away.
  function attach(window) {
    window.on('close', (event) => {
      if (quitting) return
      event.preventDefault()
      window.hide()
      noteStillRunning()
    })
    for (const name of ['focus', 'blur', 'show', 'hide', 'minimize', 'restore']) window.on(name, syncBar)
  }

  // Windows gives no sign that an app with no window is still running. Say so, once.
  function noteStillRunning() {
    if (IS_MAC || !tray) return
    const flag = path.join(app.getPath('userData'), 'tray-notice-shown')
    try {
      if (fs.existsSync(flag)) return
      fs.writeFileSync(flag, '1')
      tray.displayBalloon({ title: 'ForgeNotes is still running', content: 'Find it in the system tray, next to the clock. Right-click it to quit.' })
    } catch {
      // not worth interrupting anyone
    }
  }

  // ---------------------------------------------------------------- surfaces
  function surfaceWindow(file, material, extra) {
    // Windows draws Acrylic only for the active window, and the bar never is: it gets a
    // plain background in the theme's colour there.
    const glass = IS_MAC || (HAS_GLASS && material.win !== 'plain')
    const window = new BrowserWindow({
      show: false,
      frame: false,
      // The system rounds the corners, casts the shadow and supplies the glass.
      ...(IS_MAC
        ? { vibrancy: material.mac, visualEffectState: 'active', backgroundColor: '#00000000' }
        : glass ? { backgroundMaterial: 'acrylic' } : { backgroundColor: nativeTheme.shouldUseDarkColors ? '#202020' : '#f3f3f3' }),
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      ...extra,
      webPreferences: {
        preload: path.join(__dirname, 'preload-surface.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    })
    window.loadFile(path.join(SURFACE_DIR, file), { query: { glass: glass ? '1' : '0' } })
    return window
  }

  const surfaces = () => [popover, bar, note].filter(alive)
  const isSurface = (event) => {
    const frame = event.senderFrame
    return Boolean(frame) && !frame.parent && surfaces().some((w) => w.webContents === event.sender)
  }
  // What the surfaces are shown: the recorder's state, how the quick note stands, and the
  // next meetings on the calendar where main has them (options.meetings; none otherwise).
  const meetings = () => {
    if (typeof options.meetings !== 'function') return []
    try { return cleanMeetingList(options.meetings()) } catch { return [] }
  }
  const accountScope = () => (account ? crypto.createHash('sha256').update(account).digest('hex').slice(0, 16) : null)
  const shared = () => ({
    ...state,
    muteKey: keyLabel(muteKey),
    muteShortcut: keyLabel(chosenMuteKey()),
    popoverMax: popoverMaxHeight(),
    notes: {
      waiting: account ? notes().count(account) : 0,
      key: keyLabel(noteKey),
      recent: state.signedIn && account ? recentNotes.slice(0, 3) : [],
      scope: accountScope(),
    },
    meetings: state.signedIn ? meetings() : [],
  })
  function broadcast() {
    const next = shared()
    for (const w of surfaces()) w.webContents.send('surface:state', next)
    publishNotes()
  }

  // The macOS widget reads a small file the app keeps (main.js says where). Written only
  // when it would change, and never with anything but ids, titles and times.
  let lastPublished = ''
  function publishNotes() {
    if (typeof options.writeNotesSnapshot !== 'function') return
    const snapshot = { signedIn: Boolean(state.signedIn), key: keyLabel(noteKey), waiting: account ? notes().count(account) : 0, notes: state.signedIn && account ? recentNotes : [] }
    const text = JSON.stringify(snapshot)
    if (text === lastPublished) return
    lastPublished = text
    try {
      options.writeNotesSnapshot({ ...snapshot, updatedAt: new Date().toISOString() })
    } catch (e) {
      void log(`note: widget snapshot not written (${(e && e.message) || e})`)
    }
  }

  // The work area of the screen the popover opens on (tests may stand in a smaller one).
  let testArea = null
  function popoverArea() {
    if (testArea) return testArea
    const icon = tray ? tray.getBounds() : null
    const at = icon && icon.width ? { x: icon.x, y: icon.y } : screen.getCursorScreenPoint()
    return screen.getDisplayNearestPoint(at).workArea
  }
  // The most the popover may be: its screen's work area, less a margin. Past that the page's
  // middle lists scroll (popover.js), so nothing in it is ever out of reach.
  const POPOVER_MARGIN = 24
  const popoverMaxHeight = () => Math.max(200, popoverArea().height - POPOVER_MARGIN)

  // The popover hangs from the icon: under the menu bar on macOS, above the tray on Windows.
  function placePopover() {
    if (!alive(popover) || !tray) return
    const icon = tray.getBounds()
    const [width, height] = popover.getSize()
    const area = popoverArea()
    let x = Math.round(icon.x + icon.width / 2 - width / 2)
    let y = icon.y < area.y + area.height / 2 ? icon.y + icon.height + 6 : icon.y - height - 12
    if (!icon.width) { x = area.x + area.width - width - 8; y = IS_MAC ? area.y + 4 : area.y + area.height - height - 8 }
    x = Math.max(area.x + 4, Math.min(x, area.x + area.width - width - 4))
    y = Math.max(area.y + 4, Math.min(y, area.y + area.height - height - 4))
    popover.setPosition(x, y, false)
  }

  function togglePopover() {
    if (alive(popover) && popover.isVisible()) { popover.hide(); return }
    if (!alive(popover)) {
      popover = surfaceWindow('popover.html', { mac: 'popover' }, { width: 300, height: 300, movable: false })
      popover.on('blur', () => { if (alive(popover) && !popover.webContents.isDevToolsOpened()) popover.hide() })
      for (const name of ['show', 'hide', 'move', 'resize']) popover.on(name, syncBar)
      popover.once('ready-to-show', () => { placePopover(); popover.show() })
      return
    }
    toRecorder({ type: 'sync' })
    placePopover()
    popover.show()
  }

  // The bar is there while a recording runs and the recorder window is not what the person
  // is looking at. It never takes the keyboard away from the call.
  // Do two windows' rectangles share any pixel?
  const overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
  // The popover is open where the bar is: the bar steps aside (hidden, not moved) until the
  // popover closes, so neither covers the other and no control moves under the pointer.
  const popoverOverBar = () => alive(popover) && popover.isVisible() && alive(bar) && overlaps(popover.getBounds(), bar.getBounds())
  function syncBar() {
    const w = mainWindow()
    const inFront = Boolean(w) && w.isVisible() && !w.isMinimized() && w.isFocused()
    const wanted = Boolean(state.recording) && !inFront && !quitting && !popoverOverBar()
    if (!wanted) { if (alive(bar) && bar.isVisible()) bar.hide(); return }
    if (!alive(bar)) {
      // Wide enough for the clock, the name and every button (Mute or Unmute, Pause or Resume,
      // Stop). With Captions as well, bar.js asks for more, so that a title such as "Untitled
      // meeting" still shows whole (see surface:size).
      bar = surfaceWindow('bar.html', { mac: 'hud', win: 'plain' }, { width: BAR_WIDTH, height: 44, focusable: !IS_MAC })
      barPlaced = false
      bar.setAlwaysOnTop(true, 'floating')
      if (IS_MAC) bar.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
      bar.once('ready-to-show', () => { placeBar(); if (state.recording && !popoverOverBar()) bar.showInactive() })
      return
    }
    if (!bar.isVisible()) { placeBar(); bar.showInactive() }
  }

  // Top centre of the screen the pointer is on, until the person drags it somewhere else.
  function placeBar() {
    if (!alive(bar) || barPlaced) return
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
    const [width] = bar.getSize()
    bar.setPosition(Math.round(area.x + (area.width - width) / 2), area.y + 12, false)
    barPlaced = true
  }

  // ---------------------------------------------------------------- quick note shortcut
  // The person's choice is one small file. 'default' means the first of NOTE_KEYS the
  // system will give; 'off' means no system-wide shortcut (New Note stays in the menus).
  const noteChoiceFile = () => path.join(app.getPath('userData'), 'quick-note.json')
  function readNoteChoice() {
    try {
      const stored = JSON.parse(fs.readFileSync(noteChoiceFile(), 'utf8'))
      const value = stored && stored.shortcut
      if (value === 'off' || value === 'default') return value
      return noteShortcut(value) || 'default'
    } catch {
      return 'default'
    }
  }

  // Ask the system for the shortcut. A shortcut belongs to whichever app asked first, so
  // this can be refused; then the one held before is taken back and nothing changes.
  function claimNoteKey(choice) {
    const before = noteKey
    if (before) { try { globalShortcut.unregister(before) } catch { /* already gone */ } }
    noteKey = null
    if (choice === 'off') return true
    for (const key of choice === 'default' ? NOTE_KEYS : [choice]) {
      try {
        if (globalShortcut.register(key, showNote)) { noteKey = key; return true }
      } catch {
        // try the next one
      }
    }
    if (before) { try { if (globalShortcut.register(before, showNote)) noteKey = before } catch { /* left without one */ } }
    return false
  }

  // What Settings shows: the shortcut in use, what was asked for, and whether they differ.
  const noteKeyStatus = (extra) => ({
    key: noteKey || '',
    label: keyLabel(noteKey),
    choice: noteChoice,
    off: noteChoice === 'off',
    isDefault: noteChoice === 'default',
    // Asked for one shortcut and holding another: the one asked for was taken at startup.
    wanted: noteChoice !== 'off' && noteChoice !== 'default' && noteChoice !== noteKey ? keyLabel(noteChoice) : '',
    ...extra,
  })

  // request: nothing (read), or { set: 'default' | 'off' | accelerator }.
  options.handle('note:shortcut', (event, request) => {
    if (!isRecorderFrame(event.senderFrame)) return null
    if (!request || request.set === undefined) return noteKeyStatus({ ok: true })
    const choice = request.set === 'default' || request.set === 'off' ? request.set : noteShortcut(request.set)
    if (!choice) return noteKeyStatus({ ok: false, reason: 'invalid' })
    if (!claimNoteKey(choice)) {
      return noteKeyStatus({ ok: false, reason: choice === 'default' ? 'none_free' : 'taken', asked: choice === 'default' ? '' : keyLabel(choice) })
    }
    noteChoice = choice
    try {
      fs.writeFileSync(noteChoiceFile(), JSON.stringify({ shortcut: choice }))
    } catch (e) {
      void log(`note: shortcut choice not saved (${(e && e.message) || e})`)
    }
    buildMenus()
    broadcast()
    return noteKeyStatus({ ok: true })
  })

  // ---------------------------------------------------------------- mute shortcut
  // The chosen keys are asked for when an Online call recording starts (state.mute.available)
  // and let go at Stop. Returns true when what Settings shows has changed.
  const MUTE_CHOICES = ['usual', 'other', 'off']
  const muteChoiceFile = () => path.join(app.getPath('userData'), 'mute-shortcut.json')
  function readMuteChoice() {
    try {
      const stored = JSON.parse(fs.readFileSync(muteChoiceFile(), 'utf8'))
      return MUTE_CHOICES.includes(stored && stored.shortcut) ? stored.shortcut : 'usual'
    } catch {
      return 'usual'
    }
  }
  const chosenMuteKey = () => (muteChoice === 'off' ? null : muteChoice === 'other' ? MUTE_KEYS[1] : MUTE_KEYS[0])
  const muteWanted = () => Boolean(state.recording) && Boolean(state.mute && state.mute.available) && !quitting
  function releaseMuteKey() {
    const changed = Boolean(muteKey) || muteRefused
    if (muteKey) { try { globalShortcut.unregister(muteKey) } catch { /* already gone */ } }
    muteKey = null
    muteRefused = false
    return changed
  }
  function syncMuteKey() {
    const wanted = muteWanted() ? chosenMuteKey() : null
    if (!wanted) return releaseMuteKey()
    if (muteKey === wanted || muteRefused) return false
    releaseMuteKey()
    let held = false
    try {
      // The quick note's own keys are never taken from it.
      held = wanted !== noteKey && globalShortcut.register(wanted, pressMuteKey)
    } catch {
      held = false
    }
    if (held) muteKey = wanted
    else {
      muteRefused = true
      void log(`mute: ${keyLabel(wanted)} was refused; the Mute button still works`)
    }
    return true
  }
  function pressMuteKey() {
    if (muteWanted()) toRecorder({ type: 'mute' })
  }
  // What Settings shows: the choice, the keys of each, and whether this recording holds them.
  const muteKeyStatus = (extra) => ({
    choice: muteChoice,
    usual: keyLabel(MUTE_KEYS[0]),
    other: keyLabel(MUTE_KEYS[1]),
    held: Boolean(muteKey),
    key: muteKey || '',
    label: keyLabel(muteKey),
    refused: muteRefused,
    chosen: keyLabel(chosenMuteKey()),
    mac: IS_MAC,
    ...extra,
  })
  function announceMuteKey() {
    toRecorder({ type: 'mute-key', ...muteKeyStatus() })
    buildMenus()
    broadcast()
  }
  // request: nothing (read), or { set: 'usual' | 'other' | 'off' }.
  options.handle('mute:shortcut', (event, request) => {
    if (!isRecorderFrame(event.senderFrame)) return null
    if (!request || request.set === undefined) return muteKeyStatus({ ok: true })
    if (!MUTE_CHOICES.includes(request.set)) return muteKeyStatus({ ok: false, reason: 'invalid' })
    muteChoice = request.set
    try {
      fs.writeFileSync(muteChoiceFile(), JSON.stringify({ shortcut: muteChoice }))
    } catch (e) {
      void log(`mute: shortcut choice not saved (${(e && e.message) || e})`)
    }
    // During a call recording the new keys are asked for at once.
    releaseMuteKey()
    syncMuteKey()
    announceMuteKey()
    return muteKeyStatus({ ok: true })
  })

  // ---------------------------------------------------------------- notes: list and links
  ipcMain.on('shell:note-snapshot', (event, rows) => {
    if (!isRecorderFrame(event.senderFrame)) return
    recentNotes = cleanNoteList(rows)
    broadcast()
  })

  // A note is read and edited on the web: open it there.
  function openNote(id) {
    if (typeof id !== 'string' || !NOTE_ID.test(id)) return
    const host = String((typeof options.notesHost === 'function' && options.notesHost()) || 'https://notes.thecontentforge.io').replace(/\/+$/, '')
    if (!/^https:\/\//.test(host)) return
    void Promise.resolve(openExternal(`${host}/notes/personal/${id.toLowerCase()}`)).catch(() => {})
  }

  function followLink(url) {
    if (typeof canHandleLink === 'function' && canHandleLink(url)) {
      if (!started) { pendingLink = url; return true }
      void Promise.resolve(onExternalLink?.(url)).catch(() => {})
      return true
    }
    const link = parseLink(url)
    if (!link) return false
    if (!started) { pendingLink = url; return true }
    if (link.type === 'new-note') showNote()
    else openNote(link.id)
    return true
  }
  // macOS hands a link to the running app (or the app it launches) with this event, which
  // can fire before the app is ready. Windows passes it as an argument: see 'second-instance'.
  app.on('open-url', (event, url) => { if (followLink(url)) event.preventDefault() })

  // ---------------------------------------------------------------- quick note
  // A small panel over whatever is in front: type, Enter, gone. Upper middle of the screen
  // the pointer is on. On macOS it is a panel, so the app that was in front stays in front.
  function placeNote() {
    if (!alive(note)) return
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
    const [width] = note.getSize()
    note.setPosition(Math.round(area.x + (area.width - width) / 2), Math.round(area.y + area.height * 0.22), false)
  }

  function showNote() {
    if (quitting) return
    if (alive(popover) && popover.isVisible()) popover.hide()
    if (!alive(note)) {
      note = surfaceWindow('note.html', { mac: 'popover' }, { width: 520, height: 120, ...(IS_MAC ? { type: 'panel' } : {}) })
      note.setAlwaysOnTop(true, 'floating')
      if (IS_MAC) note.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
      note.on('blur', () => { if (alive(note) && !note.webContents.isDevToolsOpened()) note.hide() })
      note.once('ready-to-show', () => { placeNote(); note.show(); note.focus() })
      return
    }
    if (note.isVisible()) { note.focus(); return }
    note.webContents.send('surface:state', shared())
    placeNote()
    note.show()
    note.focus()
  }

  // Enter was pressed: keep the note on this computer first, then say so. Only then is it
  // sent, so nothing typed is ever lost to a connection. Requires an active signed-in account
  // so unscoped notes cannot leak across users.
  function keepNote(event, text) {
    if (!account) {
      event.sender.send('surface:note', { ok: false, reason: 'signed_out' })
      void log('note: not kept (signed_out)')
      return
    }
    const kept = notes().add(text, account)
    event.sender.send('surface:note', kept.ok ? { ok: true } : { ok: false, reason: kept.reason })
    if (!kept.ok) { void log(`note: not kept (${kept.reason})`); return }
    if (alive(note) && note.isVisible()) note.hide()
    broadcast()
    sendNotes()
  }

  // One note at a time, oldest first, to the recorder page, which holds the sign-in. A note
  // leaves the file only when the page says the server has it.
  function sendNotes() {
    if (sending || quitting || !state.signedIn || !account) return
    const w = mainWindow()
    const item = w && notes().next(account)
    if (!item) return
    sending = { ref: item.ref, account, timer: setTimeout(() => { sending = null; sendNotesLater(NOTE_RETRY_MS) }, NOTE_SEND_MS) }
    w.webContents.send('shell:command', { type: 'note', ref: item.ref, text: item.text })
  }

  function sendNotesLater(ms) {
    if (retryTimer) return
    retryTimer = setTimeout(() => { retryTimer = null; sendNotes() }, ms)
    if (retryTimer.unref) retryTimer.unref()
  }

  ipcMain.on('shell:note-result', (event, result) => {
    if (!isRecorderFrame(event.senderFrame) || !result || !sending || result.ref !== sending.ref) return
    clearTimeout(sending.timer)
    sending = null
    if (result.ok === true) {
      notes().remove(result.ref)
      broadcast()
      sendNotes()
      return
    }
    void log(`note: upload waiting (${String(result.reason || 'unknown').slice(0, 80)})`)
    sendNotesLater(NOTE_RETRY_MS)
  })

  // Who is signed in. A note written under one account is never uploaded to another.
  ipcMain.on('shell:note-account', (event, id) => {
    if (!isRecorderFrame(event.senderFrame)) return
    const next = typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id) ? id.toLowerCase() : null
    if (next !== account) {
      if (sending) {
        clearTimeout(sending.timer)
        sending = null
      }
      if (retryTimer) {
        clearTimeout(retryTimer)
        retryTimer = null
      }
      recentNotes = []
    }
    account = next
    broadcast()
    sendNotes()
  })

  // ---------------------------------------------------------------- state and commands
  ipcMain.on('shell:state', (event, next) => {
    if (!isRecorderFrame(event.senderFrame) || !next || typeof next !== 'object') return
    let text
    try { text = JSON.stringify(next) } catch { return }
    if (text.length > 20000) return
    const wasRecording = state.recording
    state = JSON.parse(text)
    const muted = Boolean(state.recording && state.mute && state.mute.muted)
    if (tray) {
      if (IS_MAC) tray.setTitle(state.recording ? ` ${state.timer}${muted ? ' Muted' : ''}` : '', { fontType: 'monospacedDigit' })
      const said = muted && state.mute.text ? ` ${state.mute.text}` : ''
      tray.setToolTip(state.recording ? `ForgeNotes: ${state.paused ? 'paused at' : 'recording'} ${state.timer}.${said}` : 'ForgeNotes')
    }
    if (wasRecording !== Boolean(state.recording) && state.recording) barPlaced = false
    if (syncMuteKey()) toRecorder({ type: 'mute-key', ...muteKeyStatus() })
    const shape = JSON.stringify([Boolean(state.recording), Boolean(state.paused), Boolean(state.mute && state.mute.available), muted, muteKey])
    if (shape !== menuShape) buildMenus()
    broadcast()
    syncBar()
    sendNotes()
  })

  ipcMain.handle('surface:ready', (event) => (isSurface(event) ? shared() : null))

  ipcMain.on('surface:size', (event, size) => {
    if (!isSurface(event)) return
    const window = BrowserWindow.fromWebContents(event.sender)
    const most = window === popover ? popoverMaxHeight() : 640
    const height = Math.max(44, Math.min(most, Math.round(Number(size && size.height) || 0)))
    if (!window || !height) return
    const [width, current] = window.getSize()
    // The bar's width follows what it asks for, only when that changes (Captions coming or
    // going), never on mute or pause: those keep every control's size (bar.js).
    let wanted = width
    if (window === bar && Number(size && size.width) > 0) {
      const asked = Math.max(BAR_WIDTH, Math.min(BAR_WIDTH_MAX, Math.ceil(Number(size.width))))
      if (asked !== bar.__askedWidth) { bar.__askedWidth = asked; wanted = asked }
    }
    if (current === height && wanted === width) return
    // A window that cannot be resized by hand will not shrink from code either on Windows.
    window.setResizable(true)
    window.setSize(wanted, height, false)
    window.setResizable(false)
    if (window === bar && wanted !== width) {
      // Mute, Pause and Stop sit at the bar's right end: the bar grows and shrinks on its left,
      // so they stay where they are on the screen. Only a bar that would leave the screen is
      // moved back onto it.
      const at = bar.getBounds()
      const area = screen.getDisplayMatching(at).workArea
      let x = at.x - (wanted - width)
      x = Math.max(area.x, Math.min(x, area.x + area.width - at.width))
      if (x !== at.x) bar.setPosition(x, at.y, false)
    }
    if (window === popover) placePopover()
  })

  ipcMain.on('surface:command', (event, command) => {
    if (!isSurface(event) || !command || typeof command.type !== 'string') return
    const type = command.type
    if (TO_RECORDER.has(type)) {
      toRecorder({ type, mode: command.mode === 'room' ? 'room' : 'online', title: typeof command.title === 'string' ? command.title.slice(0, 200) : '' })
    } else if (type === 'note') {
      keepNote(event, command.text)
    } else if (type === 'new-note') {
      showNote()
    } else if (type === 'open-note') {
      openNote(String(command.id || ''))
      if (alive(popover)) popover.hide()
    } else if (type === 'meeting' && typeof options.recordMeeting === 'function') {
      // Record one of the listed meetings: main knows it by its key.
      options.recordMeeting(String(command.key || '').slice(0, 400))
      if (alive(popover)) popover.hide()
    } else if (type === 'hide' && alive(note) && event.sender === note.webContents) {
      note.hide()
    } else if (TO_SHELL.has(type)) {
      if (type === 'recordings') showMain({ type: 'recordings' })
      else if (type === 'settings') showMain({ type: 'settings' })
      else if (type === 'open') showMain({ type: 'open', id: String(command.id || '').slice(0, 80) })
      else if (type === 'updates') void checkForUpdates()
      else if (type === 'quit') requestQuit()
      if (type !== 'updates' && alive(popover)) popover.hide()
    }
  })

  // ---------------------------------------------------------------- updates
  // Returns { status, message } and, unless quiet, shows it. Updates download in the
  // background and install on quit (main never restarts the app under a recording); this
  // only lets a person ask now instead of waiting for the next timed check.
  let checking = null
  function checkForUpdates({ quiet = false } = {}) {
    if (checking) return checking
    const run = async () => {
      const current = app.getVersion()
      let answer
      if (process.windowsStore || process.mas) {
        answer = { status: 'store', message: 'This copy of ForgeNotes updates through the Store.' }
        if (process.windowsStore) void desktop.openExternal(STORE_PAGE).catch(() => {})
      } else {
        const updater = app.isPackaged ? getUpdater() : null
        if (!updater) {
          answer = app.isPackaged && process.platform === 'win32'
            ? { status: 'unsigned', message: 'Automatic updates are disabled in unsigned builds. Install updates from the Microsoft Store or download the latest release.' }
            : { status: 'unavailable', message: 'Updates are checked in the installed app.' }
        } else {
          try {
            const result = await updater.checkForUpdates()
            const latest = result && result.updateInfo && result.updateInfo.version
            answer = latest && isNewer(latest, current)
              ? { status: 'downloading', message: `Version ${latest} is downloading. It installs when you quit ForgeNotes.` }
              : { status: 'current', message: `ForgeNotes ${current} is the latest version.` }
          } catch (e) {
            void log(`update: manual check failed ${(e && e.message) || e}`)
            answer = { status: 'error', message: 'Could not check for updates. Try again later.' }
          }
        }
      }
      void log(`update: manual check -> ${answer.status}`)
      if (!quiet) {
        const box = { type: 'info', buttons: ['OK'], message: answer.message }
        const w = mainWindow()
        void (w && w.isVisible() ? dialog.showMessageBox(w, box) : dialog.showMessageBox(box))
      }
      return answer
    }
    checking = run().finally(() => { checking = null })
    return checking
  }
  options.handle('update:check', (_event, request) => checkForUpdates({ quiet: Boolean(request && request.quiet) }))

  // ---------------------------------------------------------------- a menu at the pointer
  // The recorder page describes a short menu and the system draws it. Resolves to the id
  // of what was chosen, or null.
  options.handle('menu:popup', (event, items) => new Promise((resolve) => {
    const window = BrowserWindow.fromWebContents(event.sender)
    if (!window || !Array.isArray(items)) { resolve(null); return }
    let chosen = null
    const template = items.slice(0, 12).map((item) => (item && item.type === 'separator'
      ? { type: 'separator' }
      : { label: String((item && item.label) || '').slice(0, 60), enabled: !item || item.enabled !== false, click: () => { chosen = String(item.id || '') } }))
    Menu.buildFromTemplate(template).popup({ window, callback: () => resolve(chosen) })
  }))

  // ---------------------------------------------------------------- quitting
  function quitNow() {
    quitting = true
    for (const window of BrowserWindow.getAllWindows()) window.destroy()
    app.quit()
  }

  // Quit from a menu. Where main does not already ask (Windows), a recording in progress is
  // never ended without a question, and Stop and Quit saves it first.
  async function requestQuit() {
    if (!state.recording || options.quitWhileRecording !== 'ask') { app.quit(); return }
    const box = {
      type: 'warning',
      buttons: ['Keep Recording', 'Stop and Quit'],
      defaultId: 0,
      cancelId: 0,
      message: 'A recording is in progress.',
      detail: 'Stop and Quit saves the recording on this computer. It is listed under Recordings the next time you open ForgeNotes, ready to upload.',
    }
    const w = mainWindow()
    const { response } = await (w && w.isVisible() ? dialog.showMessageBox(w, box) : dialog.showMessageBox(box))
    if (response !== 1) return
    void log('quit: stopping the recording to quit')
    toRecorder({ type: 'stop' })
    const deadline = Date.now() + STOP_FOR_QUIT_MS
    const wait = setInterval(() => {
      if (state.recording && Date.now() < deadline) return
      clearInterval(wait)
      if (state.recording) void log('quit: the recording did not stop in time; quitting anyway')
      quitNow()
    }, 250)
  }

  // ---------------------------------------------------------------- menus
  function buildMenus() {
    const recording = Boolean(state.recording)
    const muted = Boolean(recording && state.mute && state.mute.muted)
    menuShape = JSON.stringify([recording, Boolean(state.paused), Boolean(state.mute && state.mute.available), muted, muteKey])
    // The mute shortcut is the system-wide one: shown here, not registered a second time.
    const mute = recording && state.mute && state.mute.available
      ? [{ label: muted ? 'Unmute Microphone' : 'Mute Microphone', ...(muteKey ? { accelerator: muteKey, registerAccelerator: false } : {}), click: () => toRecorder({ type: 'mute' }) }]
      : []
    const record = recording
      ? [
        { label: 'Stop and Save', click: () => toRecorder({ type: 'stop' }) },
        { label: state.paused ? 'Resume' : 'Pause', click: () => toRecorder({ type: 'pause' }) },
        ...mute,
      ]
      : [{ label: 'New Recording', accelerator: 'CmdOrCtrl+N', click: () => showMain({ type: 'recordings' }) }]
    // The shortcut is the system-wide one: shown here, not registered a second time.
    const newNote = { label: 'New Note', ...(noteKey ? { accelerator: noteKey, registerAccelerator: false } : {}), click: showNote }
    const updates = { label: IS_MAC ? 'Check for Updates…' : 'Check for updates…', click: () => void checkForUpdates() }
    const settings = { label: IS_MAC ? 'Settings…' : 'Settings', accelerator: 'CmdOrCtrl+,', click: () => showMain({ type: 'settings' }) }

    const template = IS_MAC
      ? [
        { label: app.name, submenu: [{ role: 'about' }, updates, { type: 'separator' }, settings, { type: 'separator' }, { role: 'services' }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { label: `Quit ${app.name}`, accelerator: 'Cmd+Q', click: requestQuit }] },
        { label: 'File', submenu: [...record, newNote, { type: 'separator' }, { role: 'close' }] },
        { role: 'editMenu' },
        { role: 'windowMenu' },
      ]
      : [
        { label: 'File', submenu: [...record, newNote, { type: 'separator' }, settings, updates, { type: 'separator' }, { label: 'Exit', click: requestQuit }] },
        { role: 'editMenu' },
      ]
    Menu.setApplicationMenu(Menu.buildFromTemplate(template))

    if (tray) {
      tray.__menu = Menu.buildFromTemplate([
        ...(recording ? record : [{ label: 'Start Recording', enabled: Boolean(state.signedIn), click: () => toRecorder({ type: 'start' }) }]),
        newNote,
        { type: 'separator' },
        { label: 'Open ForgeNotes', click: () => showMain() },
        { label: IS_MAC ? 'Settings…' : 'Settings', click: () => showMain({ type: 'settings' }) },
        updates,
        { type: 'separator' },
        { label: IS_MAC ? 'Quit ForgeNotes' : 'Exit', click: requestQuit },
      ])
    }
  }

  // ---------------------------------------------------------------- start
  function start() {
    // One recorder per profile: a second copy would write to the same recordings folder.
    if (!app.requestSingleInstanceLock()) { quitting = true; app.quit(); return false }
    app.on('second-instance', (_event, argv) => {
      // On Windows a link opens a second copy, which hands its arguments here and quits.
      const link = (Array.isArray(argv) ? argv : []).find((arg) => typeof arg === 'string' && arg.toLowerCase().startsWith(`${LINK_SCHEME}://`))
      if (!link || !followLink(link)) showMain()
    })
    // Registered by the installed app only: in development this would point the scheme at
    // the bare Electron binary.
    if (app.isPackaged) { try { app.setAsDefaultProtocolClient(LINK_SCHEME) } catch { /* links are a convenience */ } }
    app.on('before-quit', () => { quitting = true; syncBar() })
    noteChoice = readNoteChoice()
    muteChoice = readMuteChoice()
    // The person's own shortcut may have been taken by another app since: the default then.
    if (!claimNoteKey(noteChoice) && noteChoice !== 'default') claimNoteKey('default')
    if (!noteKey && noteChoice !== 'off') void log('note: no shortcut could be registered; New Note is in the menus')
    app.on('will-quit', () => globalShortcut.unregisterAll())
    app.on('activate', () => showMain())
    try {
      const icon = nativeImage.createFromPath(path.join(__dirname, 'renderer', 'brand', IS_MAC ? 'trayTemplate.png' : 'tray.png'))
      if (IS_MAC) icon.setTemplateImage(true)
      tray = new Tray(icon)
      tray.setToolTip('ForgeNotes')
      tray.on('click', togglePopover)
      tray.on('right-click', () => { if (tray.__menu) tray.popUpContextMenu(tray.__menu) })
    } catch (e) {
      // No tray on this system: the window and the menus still do everything.
      void log(`shell: no tray icon (${(e && e.message) || e})`)
      tray = null
    }
    buildMenus()
    nativeTheme.on('updated', () => { for (const fn of themeListeners) fn(nativeTheme.shouldUseDarkColors) })
    started = true
    // A link that launched the app (macOS 'open-url' before ready, or a Windows argument).
    const first = pendingLink || process.argv.find((arg) => typeof arg === 'string' && arg.toLowerCase().startsWith(`${LINK_SCHEME}://`))
    pendingLink = null
    if (first) setTimeout(() => followLink(first), 600)
    publishNotes()
    return true
  }

  const themeListeners = []

  const api = {
    start,
    attach,
    showMain,
    checkForUpdates,
    requestQuit,
    // A quit was called off (Keep Recording): closing the window hides it again.
    quitCancelled: () => { quitting = false; syncBar() },
    isQuitting: () => quitting,
    // Something the surfaces show changed outside the recorder page (the next meetings).
    refresh: () => { if (started) broadcast() },
    onTheme: (fn) => { themeListeners.push(fn) },
    // For tests.
    state: () => state,
    windows: () => ({ popover: alive(popover) ? popover : null, bar: alive(bar) ? bar : null, note: alive(note) ? note : null }),
    BAR_WIDTH,
    BAR_WIDTH_MAX,
    // Tests: stand in a work area for the popover's screen (null for the real one).
    setTestWorkArea: (area) => { testArea = area || null; if (alive(popover)) popover.webContents.send('surface:state', shared()) },
    togglePopover,
    showNote,
    notes: () => notes().list(),
    recentNotes: () => recentNotes.map((row) => ({ ...row })),
    followLink,
    // Tests replace what opens a web page, so nothing leaves the test.
    setOpener: (fn) => { openExternal = fn },
    noteKey: () => noteKey,
    muteKey: () => muteKey,
    muteKeyStatus,
    pressMuteKey,
    MUTE_KEYS,
    trayMenu: () => (tray && tray.__menu) || null,
  }
  // Development and tests only: a way to reach the shell from a script that started main.js.
  if (!app.isPackaged) global.__forgenotesShell = api
  return api
}

// How the recorder window sits in the system, for the current theme: the inset title bar
// and sidebar vibrancy on macOS; on Windows the caption buttons drawn over the page, and
// Mica behind it where Windows has it.
function windowChrome(dark) {
  if (IS_MAC) return { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 15 }, vibrancy: 'sidebar', visualEffectState: 'followWindow', backgroundColor: '#00000000' }
  return {
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#00000000', symbolColor: dark ? '#ffffff' : '#000000', height: 44 },
    ...(HAS_GLASS ? { backgroundMaterial: 'mica' } : { backgroundColor: dark ? '#202020' : '#f3f3f3' }),
  }
}

module.exports = { createShell, windowChrome, isNewer, keyLabel, noteShortcut, parseLink, cleanNoteList, cleanMeetingList, glassQuery, HAS_GLASS }
