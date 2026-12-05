// ForgeNotes Recorder — Electron main process.
//
// Responsibilities (capture + auth live in the renderer; main is the trusted shell):
//  - create the window with a locked-down, sandboxed preload bridge
//  - answer getDisplayMedia() with SYSTEM LOOPBACK audio (Windows WASAPI loopback /
//    macOS loopback) so the renderer can record system/call audio as its own track
//  - persist the Supabase refresh token encrypted at rest (OS safeStorage), or keep it in
//    memory only when encryption is unavailable (never plaintext on disk)
//  - persist recordings locally so a network failure never loses a capture (offline queue)
//  - refuse navigation/new windows away from the app's own page, and answer IPC only for it
//  - tell the renderer when the computer goes to sleep and wakes (the recording's clock
//    leaves the sleep out), and raise the "Still there?" question outside the window
const { app, BrowserWindow, ipcMain, nativeTheme, shell: desktop, session, desktopCapturer, safeStorage, powerMonitor, Notification } = require('electron')
const path = require('node:path')
const fs = require('node:fs/promises')
const { fileURLToPath } = require('node:url')
const { createTokenStore } = require('./token-store')
const { createShell, windowChrome, glassQuery, HAS_GLASS } = require('./shell')
const { createSsoManager, isSsoCallbackUrl } = require('./sso-auth')
const {
  configSearchPaths,
  isPermissionRequestAllowed,
  isPermissionCheckAllowed,
  hasWindowsPublisherSigning,
  shouldEnableAutoUpdater,
} = require('./main-security')

// Auto-update from GitHub Releases (packaged Windows only). Wrapped so a dev run or a
// missing module never crashes startup.
let autoUpdater = null
try {
  ;({ autoUpdater } = require('electron-updater'))
} catch {
  autoUpdater = null
}

// macOS system-audio-for-screenshare (harmless on Windows; needed for the Mac phase).
app.commandLine.appendSwitch('enable-features', 'MacLoopbackAudioForScreenShare')

const USER_DATA = () => app.getPath('userData')
const AUTH_FILE = () => path.join(USER_DATA(), 'auth.bin')
const REC_DIR = () => path.join(USER_DATA(), 'recordings')

let mainWindow = null

// ---------- shell hardening ----------
// The only page this app shows is its own renderer/index.html. A navigation or a new window
// to anything else is refused, and IPC is answered only when it comes from that page (top
// frame), so a page that somehow got the preload cannot reach the token or the recordings.
const APP_PAGE = path.join(__dirname, 'renderer', 'index.html')

function isAppPage(url) {
  try {
    const u = new URL(String(url || ''))
    if (u.protocol !== 'file:') return false
    const file = path.normalize(fileURLToPath(u)) // ignores ?query and #hash
    return process.platform === 'win32' ? file.toLowerCase() === APP_PAGE.toLowerCase() : file === APP_PAGE
  } catch {
    return false
  }
}

app.on('web-contents-created', (_event, contents) => {
  contents.on('will-navigate', (event, url) => {
    if (isAppPage(url)) return
    event.preventDefault()
    console.warn(`[forgenotes] blocked navigation to ${url}`)
  })
  contents.on('will-attach-webview', (event) => event.preventDefault())
  contents.setWindowOpenHandler(({ url }) => {
    // External links go through the open:external IPC (http/https only); the app never
    // opens windows of its own.
    console.warn(`[forgenotes] blocked new window for ${url}`)
    return { action: 'deny' }
  })
})

function handle(channel, listener) {
  ipcMain.handle(channel, (event, ...args) => {
    const frame = event.senderFrame
    if (!frame || frame.parent || !isAppPage(frame.url)) {
      console.warn(`[forgenotes] refused IPC ${channel} from ${frame ? frame.url : 'a destroyed frame'}`)
      throw new Error('ipc_sender_rejected')
    }
    return listener(event, ...args)
  })
}

async function loadConfig() {
  // Packaged installs only read the bundled config.json (never writable userData/config.json).
  // Development/test runs allow userData/config.json to override repo config.json.
  // If a config file EXISTS but is malformed, surface that loudly instead of silently falling back to
  // the example — otherwise a typo (e.g. an unquoted anon key) just looks like "key not set".
  const candidates = configSearchPaths({ isPackaged: app.isPackaged, userDataDir: USER_DATA(), appDir: __dirname })
  for (const file of candidates) {
    let raw
    try {
      raw = await fs.readFile(file, 'utf8')
    } catch {
      continue // no config at this location
    }
    try {
      return { ...JSON.parse(raw), _source: file }
    } catch (e) {
      return {
        supabaseUrl: '',
        supabaseAnonKey: '',
        forgenotesHost: '',
        _source: file,
        _parseError: `${path.basename(file)} is not valid JSON (${e.message})`,
      }
    }
  }
  // No user config anywhere → committed example (URL/host defaults, empty key = "Setup needed").
  try {
    const example = JSON.parse(await fs.readFile(path.join(__dirname, 'config.example.json'), 'utf8'))
    return { ...example, _source: 'config.example.json' }
  } catch {
    return { supabaseUrl: '', supabaseAnonKey: '', forgenotesHost: '', _source: null }
  }
}

// The window's default and smallest size, and the size it opens at (window-size.js). Nothing
// in the page wraps at any size it allows (scripts/test-layout.cjs).
const { WINDOW_MIN, openingSize } = require('./window-size')
const windowStateFile = () => path.join(app.getPath('userData'), 'window-state.json')

function readWindowSize() {
  let saved = null
  try {
    saved = JSON.parse(require('node:fs').readFileSync(windowStateFile(), 'utf8'))
  } catch {
    // first run, or an unreadable file: the default size
  }
  return openingSize(saved)
}

function rememberWindowSize(window, opening) {
  // Hiding the menu bar after the window is made changes the page's area on Windows, so the
  // size is set again here, where the frame is final.
  window.setContentSize(opening.width, opening.height)
  // The minimum is given for the page too: add what the frame takes on this system.
  const [outerWidth, outerHeight] = window.getSize()
  const [innerWidth, innerHeight] = window.getContentSize()
  window.setMinimumSize(WINDOW_MIN.width + outerWidth - innerWidth, WINDOW_MIN.height + outerHeight - innerHeight)
  let timer = null
  window.on('resize', () => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      if (window.isDestroyed() || window.isMinimized() || window.isMaximized() || window.isFullScreen()) return
      const [width, height] = window.getContentSize()
      try {
        require('node:fs').writeFileSync(windowStateFile(), JSON.stringify({ width, height }))
      } catch {
        // not worth interrupting anyone: the default size is used next time
      }
    }, 400)
  })
}

function createWindow() {
  const opening = readWindowSize()
  mainWindow = new BrowserWindow({
    ...opening,
    useContentSize: true,
    title: 'ForgeNotes',
    ...windowChrome(nativeTheme.shouldUseDarkColors),
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // The preload only uses contextBridge and ipcRenderer, which sandboxed preloads
      // provide; it needs no Node.js access (same as the macOS recorder).
      sandbox: true,
      // A recorder is mostly used minimized, behind the call. Chromium slows the timers of
      // a hidden page (down to one wake-up a minute after a few minutes), and the
      // recording's timers must keep time: segment rotation, the sleep heartbeat and the
      // stop-on-silence readings.
      backgroundThrottling: false,
    },
  })

  mainWindow.setMenuBarVisibility(false)
  rememberWindowSize(mainWindow, opening)
  shell.attach(mainWindow)

  // Restrict Chromium permission requests and checks to the recorder's own trusted page
  // and only the audio/display-capture permissions it needs (deny camera, geolocation, etc.).
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const allowed = Boolean(mainWindow && !mainWindow.isDestroyed() && webContents === mainWindow.webContents) &&
      isPermissionRequestAllowed({
        permission,
        details,
        requestingUrl: details && details.requestingUrl,
        webContentsUrl: webContents && typeof webContents.getURL === 'function' ? webContents.getURL() : '',
        isAppPage,
      })
    if (!allowed) console.warn(`[forgenotes] denied permission request: ${permission}`)
    callback(allowed)
  })
  session.defaultSession.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
    if (!webContents || !mainWindow || mainWindow.isDestroyed() || webContents !== mainWindow.webContents) return false
    return isPermissionCheckAllowed({
      permission,
      details,
      requestingOrigin,
      webContentsUrl: typeof webContents.getURL === 'function' ? webContents.getURL() : '',
      isAppPage,
    })
  })

  // System-audio loopback: when the renderer calls getDisplayMedia({audio:true}),
  // hand back a screen source for video + the loopback audio stream. The video is discarded
  // unless the person turned on Record video and picked a window or screen for this recording
  // (screen:choose below): then that source is the video, and it is recorded (screen-video.js).
  session.defaultSession.setDisplayMediaRequestHandler(
    (request, callback) => {
      if (request && request.frame && !isAppPage(request.frame.url)) {
        console.warn(`[forgenotes] denied display-media request from ${request.frame.url}`)
        callback({})
        return
      }
      const chosen = takeChosenSource()
      lastScreenGrant = { chosen: Boolean(chosen), honoured: false }
      desktopCapturer
        .getSources({ types: chosen ? ['window', 'screen'] : ['screen'] })
        .then((sources) => {
          const picked = chosen ? sources.find((s) => s.id === chosen) : null
          // Whether the video is the person's pick: the renderer records video only then. A screen
          // stands in when the pick is gone (Windows call audio needs a video source), and that
          // screen's video is never recorded.
          lastScreenGrant = { chosen: Boolean(chosen), honoured: Boolean(picked) }
          if (chosen && !picked) console.warn('[forgenotes:main] the chosen window or screen is gone; a screen is used for the call audio only')
          const video = picked || sources.find((s) => s.id.startsWith('screen:')) || sources[0]
          console.log(`[forgenotes:main] capture request: ${sources.length} source(s), ${picked ? 'the chosen source' : 'a screen'} for video`)
          // Windows system-audio loopback needs a video source alongside audio:'loopback'.
          // If none enumerated, still try audio-only loopback rather than returning nothing.
          callback(video ? { video, audio: 'loopback' } : { audio: 'loopback' })
        })
        .catch((err) => {
          console.error('[forgenotes:main] desktopCapturer.getSources failed:', err)
          callback({ audio: 'loopback' })
        })
    },
    { useSystemPicker: false },
  )

  mainWindow.loadFile(APP_PAGE, glassQuery())
}

// ---------- IPC: config ----------
// Where notes are read on the web, as the config says (the shell opens a note there).
let notesHost = ''
handle('config:get', async () => {
  const cfg = await loadConfig()
  notesHost = cfg.forgenotesHost || ''
  return {
    supabaseUrl: cfg.supabaseUrl || '',
    supabaseAnonKey: cfg.supabaseAnonKey || '',
    forgenotesHost: cfg.forgenotesHost || 'https://notes.thecontentforge.io',
    version: app.getVersion(),
    _parseError: cfg._parseError || null,
  }
})

// ---------- IPC: recording-announcement voices ----------
// renderer/announce/voices.json lists the voice clips that ship with the app and names the
// default. The page's CSP only lets the renderer connect to https:, so it cannot fetch the
// file itself; main reads it (this also works from inside app.asar). null = no list, and
// the renderer then reports that the announcement could not be played.
handle('announce:voices', async () => {
  try {
    return JSON.parse(await fs.readFile(path.join(__dirname, 'renderer', 'announce', 'voices.json'), 'utf8'))
  } catch (e) {
    console.warn('[forgenotes] could not read the announcement voices:', (e && e.message) || e)
    return null
  }
})

// ---------- IPC: encrypted token storage ----------
// Encrypted on disk when safeStorage can encrypt; otherwise memory-only for this run (the
// reason is logged to the console and upload-log.txt). See token-store.js.
let tokenStore = null
const tokens = () =>
  tokenStore ||
  (tokenStore = createTokenStore({
    file: AUTH_FILE(),
    safeStorage,
    log: (line) => {
      console.warn(`[forgenotes] ${line}`)
      void appendLog(line)
    },
  }))

handle('secure:get', async () => {
  try {
    return await tokens().get()
  } catch {
    return null
  }
})

handle('secure:set', async (_e, token) => tokens().set(token))

handle('secure:clear', async () => tokens().clear())

// ---------- IPC: this install's device id ----------
// Sent with each recording's real start so ForgeNotes can tell two installs recording at the
// same time on one account (see device-id.js). null when it cannot be kept on disk.
const { createDeviceIdStore } = require('./device-id')
let deviceIdStore = null
const deviceIds = () =>
  deviceIdStore ||
  (deviceIdStore = createDeviceIdStore({
    dir: USER_DATA(),
    prefix: 'win',
    log: (line) => {
      console.warn(`[forgenotes] ${line}`)
      void appendLog(line)
    },
  }))

handle('device:id', async () => deviceIds().get())

// ---------- IPC: external links ----------
handle('open:external', async (_e, url) => {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) await desktop.openExternal(url)
  return true
})

// Free disk space on the recordings volume (preflight). statfs is Node 18.15+/Electron;
// returns null if unavailable so the renderer degrades gracefully (recording still works).
// Screen video (renderer/screen-video.js): the windows and screens the person can pick for one
// recording, with small pictures, leaving out this app's own windows; and the pick itself, held
// for the next capture request only.
let chosenSource = null // { id, at }
let lastScreenGrant = null // { chosen, honoured }: what the last capture request was answered with
const CHOSEN_SOURCE_TTL_MS = 60 * 1000
function takeChosenSource() {
  const pick = chosenSource
  chosenSource = null
  return pick && Date.now() - pick.at < CHOSEN_SOURCE_TTL_MS ? pick.id : null
}
handle('screen:sources', async () => {
  const own = new Set(BrowserWindow.getAllWindows().map((w) => { try { return w.getMediaSourceId() } catch { return null } }).filter(Boolean))
  const sources = await desktopCapturer.getSources({ types: ['window', 'screen'], thumbnailSize: { width: 320, height: 180 }, fetchWindowIcons: false })
  return sources
    .filter((s) => !own.has(s.id) && !(s.thumbnail && s.thumbnail.isEmpty()))
    .map((s) => ({ id: s.id, name: s.name, thumbnail: s.thumbnail.toDataURL() }))
})
handle('screen:grant', async () => lastScreenGrant)
handle('screen:choose', async (_e, id) => {
  chosenSource = typeof id === 'string' && /^(window|screen):[\w:-]{1,80}$/.test(id) ? { id, at: Date.now() } : null
  return Boolean(chosenSource)
})

handle('disk:free', async () => {
  try {
    if (typeof fs.statfs !== 'function') return null
    const s = await fs.statfs(USER_DATA())
    return { freeBytes: s.bavail * s.bsize }
  } catch {
    return null
  }
})

// ---------- IPC: upload diagnostics log ----------
// Failed uploads used to leave only a transient status line; this keeps the real error
// (status, chunk, attempt) on disk at userData/upload-log.txt for support/debugging.
const LOG_FILE = () => path.join(USER_DATA(), 'upload-log.txt')
const LOG_MAX_BYTES = 512 * 1024

async function appendLog(line) {
  try {
    const file = LOG_FILE()
    try {
      const stat = await fs.stat(file)
      if (stat.size > LOG_MAX_BYTES) await fs.rename(file, `${file}.1`) // keep one rotation
    } catch {
      // no log yet
    }
    await fs.appendFile(file, `${new Date().toISOString()} ${String(line ?? '')}\n`, 'utf8')
  } catch {
    // diagnostics only — never fail the caller
  }
  return true
}

handle('log:append', async (_e, line) => appendLog(line))

// ---------- IPC: local recording fallback / offline queue ----------
// Recordings are isolated per signed-in user (recordings/users/<uuid>) or explicit local-only
// mode (recordings/local). Unauthenticated callers (scope null) see an empty list and cannot
// read or write recordings; legacy unscoped recordings/<id> directories never leak across users.
const { recordingStore, normalizeRecordingScope, recordingScopeDir } = require('./recording-store')
let recordingScope = null
const scopedStores = new Map()
function localStore() {
  if (!recordingScope) throw new Error('recording_scope_required')
  let instance = scopedStores.get(recordingScope)
  if (!instance) {
    instance = recordingStore(recordingScopeDir(REC_DIR(), recordingScope))
    scopedStores.set(recordingScope, instance)
  }
  return instance
}
handle('rec:account', (_e, scope) => {
  recordingScope = normalizeRecordingScope(scope)
  return recordingScope
})
handle('rec:checkpoint', (_e, { localId, meta, segment }) => localStore().checkpoint(localId, meta, segment))
// details: { endedAt, stopReason }, filtered by recording-store's finishDetails.
handle('rec:finish', (_e, { localId, details } = {}) => localStore().finish(localId, details))
// The stretches in which the microphone was muted, kept as soon as they change (mic-mute.js).
handle('rec:mute-spans', (_e, { localId, spans } = {}) => localStore().setMutedSpans(localId, spans))
handle('rec:uploaded', (_e, { localId, sessionId }) => localStore().update(localId, { state: 'uploaded', sessionId }))
handle('rec:segment', (_e, { localId, segment }) => localStore().readSegment(localId, segment))
handle('rec:playback', (_e, localId) => localStore().playback(localId))
handle('rec:folder', async (_e, localId) => {
  const dir = localStore().directory(localId)
  if (!(await fs.stat(dir)).isDirectory()) throw new Error('recording_folder_missing')
  const error = await desktop.openPath(dir)
  if (error) throw new Error(error)
})

function safeId(id) {
  if (!/^[a-zA-Z0-9_-]+$/.test(String(id || ''))) throw new Error('invalid_local_id')
  return id
}

handle('rec:save', async (_e, { localId, meta, segments }) => {
  const id = safeId(localId)
  if (!id) throw new Error('invalid_local_id')
  const dir = localStore().directory(id)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'meta.json'), JSON.stringify(meta ?? {}, null, 2), 'utf8')
  for (const s of segments || []) {
    if (!s || !s.track || s.data == null) continue
    const name = `${safeId(s.track)}-${String(s.seq ?? 0).padStart(4, '0')}.webm`
    await fs.writeFile(path.join(dir, name), Buffer.from(s.data))
  }
  return true
})

handle('rec:list', async () => {
  if (!recordingScope) return []
  return localStore().list()
})

handle('rec:read', async (_e, localId) => {
  const id = safeId(localId)
  const dir = localStore().directory(id)
  const meta = JSON.parse(await fs.readFile(path.join(dir, 'meta.json'), 'utf8'))
  const segments = []
  for (const seg of meta.segments || []) {
    try {
      const name = `${safeId(seg.track)}-${String(seg.seq ?? 0).padStart(4, '0')}.webm`
      const buf = await fs.readFile(path.join(dir, name))
      // Fresh ArrayBuffer slice so structured-clone sends bytes, not the Buffer pool.
      segments.push({ track: seg.track, seq: seg.seq ?? 0, data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) })
    } catch {
      throw new Error('Recording is incomplete: a saved audio segment is missing.')
    }
  }
  return { meta, segments }
})

handle('rec:delete', async (_e, localId) => {
  const id = safeId(localId)
  if (!id) return false
  const target = localStore().directory(id)
  await fs.rm(target, { recursive: true, force: true })
  return true
})

// ---------- sleep and wake ----------
// Nothing is captured while the computer sleeps, but the wall clock keeps going. The
// renderer is told when the computer suspends and resumes, with the time each event fired
// here, so it can end the segment at suspend, start a new one at resume and keep the sleep
// out of the recording's clock (renderer/capture-clock.js). Logged for support as well.
function sendPower(state) {
  const at = Date.now()
  void appendLog(`power: ${state}`)
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('power:state', { state, at })
}

// ---------- "Still there?" ----------
// Stop on silence (renderer/silence.js) asks before it stops a recording, and the question
// has to be noticed by someone who is not looking at this window: the renderer chimes and
// changes the window title, and main adds a system notification and flashes the taskbar
// button (Windows) or bounces the Dock icon (macOS). Answering the notification is
// answering "Keep recording".
let silenceNotice = null // kept referenced so its click handler is not collected
let dockBounce = null

function clearSilenceAttention() {
  if (silenceNotice) {
    const note = silenceNotice
    silenceNotice = null
    try { note.close() } catch { /* already gone */ }
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.flashFrame(false) } catch { /* not supported */ }
  }
  if (dockBounce !== null && app.dock) {
    try { app.dock.cancelBounce(dockBounce) } catch { /* not supported */ }
  }
  dockBounce = null
}

handle('silence:ask', async (_e, { body } = {}) => {
  clearSilenceAttention()
  const text = typeof body === 'string' ? body.slice(0, 240) : ''
  try {
    if (Notification.isSupported()) {
      const note = new Notification({ title: 'Still there?', body: text, silent: true, timeoutType: 'never' })
      note.on('click', () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          if (mainWindow.isMinimized()) mainWindow.restore()
          mainWindow.show()
          mainWindow.focus()
          mainWindow.webContents.send('silence:keep')
        }
      })
      note.show()
      silenceNotice = note
    }
  } catch (e) {
    console.warn('[forgenotes] could not show the silence notification:', (e && e.message) || e)
  }
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isFocused()) {
    try { mainWindow.flashFrame(true) } catch { /* not supported */ }
    if (app.dock) {
      try { dockBounce = app.dock.bounce('critical') } catch { dockBounce = null }
    }
  }
  return true
})

handle('silence:clear', async () => {
  clearSilenceAttention()
  return true
})

// ---------- lifecycle ----------
// Windows shows a notification only for an app with an Application User Model ID that
// matches its Start-menu shortcut; the installer creates that shortcut with the appId. A
// Store install has its identity from the package and needs none.
if (process.platform === 'win32' && !process.windowsStore) app.setAppUserModelId('io.thecontentforge.forgenotes.recorder')

// ---------- the app around the recorder window ----------
// Tray icon and popover, the floating bar, the menus and Check for updates (shell.js).
const isRecorderFrame = (frame) =>
  Boolean(frame) && !frame.parent && Boolean(mainWindow) && !mainWindow.isDestroyed() && frame === mainWindow.webContents.mainFrame && isAppPage(frame.url)
let calendar = null // meeting reminders from the calendar (below)
const sso = createSsoManager({
  loadConfig,
  openExternal: (url) => desktop.openExternal(url),
  showMain: () => shell.showMain(),
  notify: (payload) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('sso:result', payload)
  },
  log: appendLog,
})
handle('sso:available', () => sso.checkAvailable())
handle('sso:domain-policy', (_e, email) => sso.checkDomainPolicy(email))
handle('sso:start', (_e, email) => sso.start(email))
handle('sso:cancel', () => sso.cancel())
handle('oauth:providers', () => sso.checkOAuthProviders())
handle('oauth:start', (_e, provider) => sso.startOAuth(provider))
function activeAutoUpdater() {
  if (!autoUpdater) return null
  const enabled = shouldEnableAutoUpdater({
    isPackaged: app.isPackaged,
    windowsStore: Boolean(process.windowsStore),
    mas: Boolean(process.mas),
    platform: process.platform,
    hasPublisherSigning: hasWindowsPublisherSigning(process.resourcesPath),
    allowUnsigned: process.env.FORGENOTES_ALLOW_UNSIGNED_UPDATES === '1',
  })
  return enabled ? autoUpdater : null
}

const shell = createShell({
  getMainWindow: () => mainWindow,
  isRecorderFrame,
  notesHost: () => notesHost,
  handle,
  getUpdater: activeAutoUpdater,
  log: appendLog,
  canHandleLink: isSsoCallbackUrl,
  onExternalLink: (url) => sso.handleCallbackUrl(url),
  // The next meetings on the calendar in the tray popover, with Record beside each.
  meetings: () => (calendar ? calendar.upcoming() : []),
  recordMeeting: (key) => { if (calendar) calendar.recordFromList(key) },
  // The page refuses to unload while it records, and Windows then drops a Quit without a
  // word: the shell asks instead, and Stop and Quit saves the recording first.
  quitWhileRecording: 'ask',
})
shell.onTheme((dark) => {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const chrome = windowChrome(dark)
  if (!HAS_GLASS) mainWindow.setBackgroundColor(chrome.backgroundColor)
  mainWindow.setTitleBarOverlay(chrome.titleBarOverlay)
})

// ---------- meeting reminders from the calendar ----------
// Reminds the signed-in person a minute before a meeting on their connected calendar and,
// when they chose it, starts recording by itself (calendar-service.js; the decisions are
// calendar-schedule.js, shared with the macOS app). Nothing happens while signed out or
// without a connected calendar.
const { createCalendarService } = require('./calendar-service')

const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000

app.whenReady().then(() => {
  if (!shell.start()) return
  calendar = createCalendarService({
    ipcMain,
    Notification,
    handle,
    isRecorderFrame,
    getMainWindow: () => mainWindow,
    showMain: () => shell.showMain(),
    isRecording: () => Boolean(shell.state().recording),
    loadConfig,
    dataDir: USER_DATA(),
    log: appendLog,
    changed: () => shell.refresh(),
    icon: path.join(__dirname, 'icon.png'),
  })
  // Development and tests only, as for the shell: a way to reach it from a script.
  if (!app.isPackaged) {
    global.__forgenotesCalendar = calendar
    global.__forgenotesSso = sso
  }
  createWindow()
  mainWindow.on('focus', () => calendar.poke())
  app.on('will-quit', () => {
    sso.cancel()
    calendar.stop()
  })
  powerMonitor.on('suspend', () => sendPower('suspend'))
  powerMonitor.on('resume', () => {
    sendPower('resume')
    calendar.poke()
  })
  // Auto-update from GitHub Releases ONLY when Windows Authenticode publisher verification
  // is wired (publisherName in app-update.yml) and never in Microsoft Store builds (which
  // are signed and updated by the Store). Unsigned direct NSIS builds stay gated off so
  // the client never downloads and executes unverified installers.
  const updater = activeAutoUpdater()
  if (updater) {
    const check = () => {
      updater.checkForUpdatesAndNotify().catch((e) => {
        console.warn('[forgenotes] update check failed:', (e && e.message) || e)
      })
    }
    check()
    // The app now stays running in the tray for days, so one check at launch is not enough.
    setInterval(check, UPDATE_CHECK_INTERVAL_MS)
  } else if (autoUpdater && app.isPackaged && !process.windowsStore && process.platform === 'win32') {
    void appendLog('update: automatic updates disabled in unsigned Windows build')
  }
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
