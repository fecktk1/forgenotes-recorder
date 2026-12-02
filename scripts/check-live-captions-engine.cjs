// A by-hand check, not part of `npm test`: it needs the network (the caption model is
// downloaded from huggingface.co, about 80 MB the first time) and a machine with WebGPU.
//
// It opens the real recorder page, with its real Content-Security-Policy, in a throwaway
// userData folder, starts live captions on a synthetic tone, and passes when captions reach
// "listening". Before the speech engine's files were loaded from inside the app this failed
// with "no available backend found ... Failed to fetch dynamically imported module:
// https://cdn.jsdelivr.net/...". It also fails if the page asks cdn.jsdelivr.net for anything.
// A tone proves only that the engine and the model load; check-live-captions-speech.cjs
// checks what the captions say.
//
//   npm run check:live-captions
//
// FORGENOTES_APP_DIR=<folder> opens the page from another copy of the app instead of this
// one, for example a packaged build's resources\app.asar, to check what the installer ships.
const { app, BrowserWindow, session } = require('electron')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const appDir = process.env.FORGENOTES_APP_DIR ? path.resolve(process.env.FORGENOTES_APP_DIR) : path.join(__dirname, '..')
const userData = path.join(os.tmpdir(), 'forgenotes-live-captions-check')
fs.mkdirSync(userData, { recursive: true }) // kept between runs so the model is downloaded once
app.setPath('userData', userData)
fs.writeFileSync(path.join(userData, 'config.json'), JSON.stringify({ supabaseUrl: '', supabaseAnonKey: '', forgenotesHost: '' }))
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')

const TIMEOUT_MS = 8 * 60 * 1000

app.whenReady().then(async () => {
  const cdn = []
  session.defaultSession.webRequest.onBeforeRequest((details, done) => {
    if (/cdn\.jsdelivr\.net/.test(details.url)) cdn.push(details.url)
    done({})
  })
  const win = new BrowserWindow({
    show: false,
    webPreferences: { preload: path.join(appDir, 'preload.js'), contextIsolation: true, sandbox: true },
  })
  const refused = []
  win.webContents.on('console-message', (event) => {
    const message = event.message || ''
    if (/Content Security Policy|Refused to/i.test(message)) refused.push(message)
  })
  await win.loadFile(path.join(appDir, 'renderer', 'index.html'))

  const result = await win.webContents.executeJavaScript(`new Promise((resolve) => {
    const events = []
    const started = performance.now()
    const finish = (outcome) => resolve({ outcome, events, gpu: !!navigator.gpu, seconds: Math.round((performance.now() - started) / 100) / 10 })
    const timer = setTimeout(() => finish('timeout'), ${TIMEOUT_MS})
    window.addEventListener('fn-live', (event) => {
      const d = event.detail || {}
      if (d.type === 'progress') { if (d.progress === 100 && !events.includes('downloaded ' + d.file)) events.push('downloaded ' + d.file); return }
      events.push(JSON.stringify(d))
      if (d.type === 'state' && (d.state === 'listening' || d.state === 'failed' || d.state === 'unsupported')) {
        clearTimeout(timer); finish(d.state)
      }
    })
    const begin = () => {
      window.fnLive.setEnabled(true)
      const ctx = new AudioContext()
      const tone = ctx.createOscillator()
      const out = ctx.createMediaStreamDestination()
      tone.connect(out); tone.start()
      window.fnLive.start({ micStream: out.stream, systemStream: null })
    }
    if (window.fnLive) begin(); else window.addEventListener('fn-live', function ready(e) {
      if (e.detail && e.detail.type === 'ready') { window.removeEventListener('fn-live', ready); begin() }
    })
  })`, true)

  const adapter = await win.webContents.executeJavaScript(`(async () => {
    try { const a = await navigator.gpu.requestAdapter(); const i = a && (a.info || (a.requestAdapterInfo && await a.requestAdapterInfo())); return i ? [i.vendor, i.architecture, i.description].filter(Boolean).join(' ') : 'none' } catch (e) { return 'unknown (' + e.message + ')' }
  })()`, true)
  console.log(`  page: ${path.join(appDir, 'renderer', 'index.html')}`)
  console.log(`  WebGPU adapter: ${adapter}`)
  for (const line of result.events) console.log('  ' + line)
  for (const line of refused) console.log('  refused: ' + line)
  for (const url of cdn) console.log('  asked the CDN for: ' + url)
  const ok = result.outcome === 'listening' && cdn.length === 0
  console.log(`${ok ? 'PASS' : 'FAIL'}: captions ${result.outcome} after ${result.seconds} s; WebGPU ${result.gpu ? 'present' : 'absent'}; CDN requests ${cdn.length}`)
  app.exit(ok ? 0 : 1)
})
