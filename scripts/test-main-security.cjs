'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  configSearchPaths,
  isPermissionRequestAllowed,
  isPermissionCheckAllowed,
  hasWindowsPublisherSigning,
  shouldEnableAutoUpdater,
} = require('../main-security')

const ROOT = path.resolve(__dirname, '..')
const APP_URL = 'file:///C:/app/renderer/index.html'
const isAppPage = (url) => String(url || '').toLowerCase().startsWith(APP_URL.toLowerCase())

test('F-22: packaged installs ignore writable userData/config.json', () => {
  const packaged = configSearchPaths({ isPackaged: true, userDataDir: '/user/data', appDir: '/app/bundle' })
  assert.deepEqual(packaged, [path.join('/app/bundle', 'config.json')])

  const dev = configSearchPaths({ isPackaged: false, userDataDir: '/user/data', appDir: '/app/bundle' })
  assert.deepEqual(dev, [path.join('/user/data', 'config.json'), path.join('/app/bundle', 'config.json')])
})

test('F-22: renderer/index.html and surfaces pin CSP connect-src without wildcard https:', () => {
  const indexHtml = fs.readFileSync(path.join(ROOT, 'renderer', 'index.html'), 'utf8')
  const cspMatch = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(indexHtml)
  assert.ok(cspMatch, 'index.html has a CSP meta tag')
  const connectMatch = /connect-src\s+([^;]+)/.exec(cspMatch[1])
  assert.ok(connectMatch, 'index.html CSP defines connect-src')
  const connectTokens = connectMatch[1].trim().split(/\s+/)
  assert.equal(connectTokens.includes('https:'), false, 'connect-src must not allow arbitrary https:')
  assert.ok(connectTokens.includes('https://andrimdaxlxcqgqdqrbz.supabase.co'))
  assert.ok(connectTokens.includes('https://notes.thecontentforge.io'))
  assert.ok(connectTokens.includes('https://huggingface.co'))
  assert.ok(connectTokens.includes('https://*.hf.co'))

  for (const surface of ['bar.html', 'note.html', 'popover.html']) {
    const html = fs.readFileSync(path.join(ROOT, 'renderer', 'surfaces', surface), 'utf8')
    assert.match(html, /connect-src 'none'/, `${surface} explicitly sets connect-src 'none'`)
  }
})

test('F-24: unsigned Windows NSIS builds disable auto-updater until publisher signing is configured', (t) => {
  const resDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgenotes-updater-test-'))
  t.after(() => fs.rmSync(resDir, { recursive: true, force: true }))

  assert.equal(hasWindowsPublisherSigning(resDir), false)
  fs.writeFileSync(path.join(resDir, 'app-update.yml'), 'provider: github\nowner: fecktk1\nrepo: forgenotes-recorder\n')
  assert.equal(hasWindowsPublisherSigning(resDir), false)
  assert.equal(shouldEnableAutoUpdater({
    isPackaged: true, windowsStore: false, mas: false, platform: 'win32',
    hasPublisherSigning: hasWindowsPublisherSigning(resDir),
  }), false)

  fs.writeFileSync(path.join(resDir, 'app-update.yml'), 'provider: github\npublisherName: []\n')
  assert.equal(hasWindowsPublisherSigning(resDir), false, 'empty publisherName list stays disabled')
  fs.writeFileSync(path.join(resDir, 'app-update.yml'), 'provider: github\npublisherName:\nother: value\n')
  assert.equal(hasWindowsPublisherSigning(resDir), false, 'blank publisherName followed by another key stays disabled')
  fs.writeFileSync(path.join(resDir, 'app-update.yml'), 'provider: github\npublisherName:\n  - TheContentForge\n')
  assert.equal(hasWindowsPublisherSigning(resDir), true, 'YAML list publisherName enables verified updater')
  fs.writeFileSync(path.join(resDir, 'app-update.yml'), 'provider: github\npublisherName: TheContentForge\n')
  assert.equal(hasWindowsPublisherSigning(resDir), true)
  assert.equal(shouldEnableAutoUpdater({
    isPackaged: true, windowsStore: false, mas: false, platform: 'win32',
    hasPublisherSigning: hasWindowsPublisherSigning(resDir),
  }), true)

  // Never enabled in Microsoft Store or unpackaged dev runs.
  assert.equal(shouldEnableAutoUpdater({
    isPackaged: true, windowsStore: true, mas: false, platform: 'win32', hasPublisherSigning: true,
  }), false)
  assert.equal(shouldEnableAutoUpdater({
    isPackaged: false, windowsStore: false, mas: false, platform: 'win32', hasPublisherSigning: true,
  }), false)
})

test('F-29: permission handlers allow only audio/display-capture for the trusted app page', () => {
  // Trusted app page: audio media & display-capture allowed
  assert.equal(isPermissionRequestAllowed({
    permission: 'media', details: { mediaTypes: ['audio'] }, requestingUrl: APP_URL, webContentsUrl: APP_URL, isAppPage,
  }), true)
  assert.equal(isPermissionRequestAllowed({
    permission: 'display-capture', details: {}, requestingUrl: APP_URL, webContentsUrl: APP_URL, isAppPage,
  }), true)
  assert.equal(isPermissionCheckAllowed({
    permission: 'media', details: { mediaType: 'audio' }, requestingOrigin: 'file://', webContentsUrl: APP_URL, isAppPage,
  }), true)

  // Camera/video and other sensitive permissions denied even on trusted page
  assert.equal(isPermissionRequestAllowed({
    permission: 'media', details: { mediaTypes: ['video'] }, requestingUrl: APP_URL, webContentsUrl: APP_URL, isAppPage,
  }), false)
  assert.equal(isPermissionRequestAllowed({
    permission: 'media', details: { mediaTypes: ['audio', 'video'] }, requestingUrl: APP_URL, webContentsUrl: APP_URL, isAppPage,
  }), false)
  assert.equal(isPermissionCheckAllowed({
    permission: 'media', details: { mediaType: 'video' }, requestingOrigin: 'file://', webContentsUrl: APP_URL, isAppPage,
  }), false)
  for (const denied of ['geolocation', 'notifications', 'clipboard-read', 'midi', 'hid', 'usb', 'serial', 'openExternal']) {
    assert.equal(isPermissionRequestAllowed({
      permission: denied, details: {}, requestingUrl: APP_URL, webContentsUrl: APP_URL, isAppPage,
    }), false, `${denied} request must be denied`)
    assert.equal(isPermissionCheckAllowed({
      permission: denied, details: {}, requestingOrigin: 'file://', webContentsUrl: APP_URL, isAppPage,
    }), false, `${denied} check must be denied`)
  }

  // Foreign origins and surface pages denied even for audio
  for (const foreign of ['https://evil.example/', 'file:///C:/app/renderer/surfaces/note.html', 'data:text/html,hi']) {
    assert.equal(isPermissionRequestAllowed({
      permission: 'media', details: { mediaTypes: ['audio'] }, requestingUrl: foreign, webContentsUrl: foreign, isAppPage,
    }), false, `foreign request ${foreign} must be denied`)
    assert.equal(isPermissionCheckAllowed({
      permission: 'media', details: { mediaType: 'audio' }, requestingOrigin: foreign, webContentsUrl: foreign, isAppPage,
    }), false, `foreign check ${foreign} must be denied`)
  }
})

test('F-29: transcriber pins Whisper model to a verified 40-char commit SHA', () => {
  const src = fs.readFileSync(path.join(ROOT, 'renderer', 'transcriber.js'), 'utf8')
  assert.match(src, /const MODEL_REVISION = '[0-9a-f]{40}'/)
  assert.match(src, /revision:\s*MODEL_REVISION/)
})

test('F-23 & F-24: app.js clears password, pauses video, recovers writes, and guards Start/preflight races', () => {
  const appSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'app.js'), 'utf8')
  assert.match(appSrc, /const segments = \[current\.mic, current\.system, current\.video\]\.filter\(Boolean\)/)
  assert.match(appSrc, /current\.writes\.catch\(\(\) => \{\}\)\.then/)
  assert.match(appSrc, /current\.writes = writing\.catch\(\(\) => \{\}\)/)
  assert.match(appSrc, /if \(rec \|\| startingRecording\) return/)
  assert.match(appSrc, /const gen = \+\+preflightGeneration/)
  assert.match(appSrc, /watchAudioTrackEnd\(rec, 'mic'\)/)
  assert.match(appSrc, /watchAudioTrackEnd\(rec, 'system'\)/)
  assert.match(appSrc, /\$\('login-password'\)\.value = ''/)
  assert.match(appSrc, /const value = auth && auth\.mfaVerified && auth\.user_id && auth\.access_token/)
  assert.doesNotMatch(appSrc, /localStorage\.getItem\('fn_auto_upload'\)/)
})

test('CC-4: GitHub Actions workflows pin actions to 40-char SHAs, disable persist-credentials, and isolate contents: write', () => {
  for (const wf of ['release-windows.yml', 'security-checks.yml']) {
    const yml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', wf), 'utf8')
    assert.match(yml, /^permissions:\s*\r?\n\s+contents:\s*read\b/m, `${wf} has top-level contents: read`)
    const usesLines = [...yml.matchAll(/uses:\s*([^\s#]+)/g)].map((m) => m[1])
    assert.ok(usesLines.length >= 2, `${wf} uses actions`)
    for (const ref of usesLines) {
      assert.match(ref, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}$/, `${wf} pins ${ref} to 40-char SHA`)
    }
    assert.match(yml, /persist-credentials:\s*false/, `${wf} disables persist-credentials on checkout`)
  }
  const releaseYml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release-windows.yml'), 'utf8')
  const writeMatches = [...releaseYml.matchAll(/contents:\s*write/g)]
  assert.equal(writeMatches.length, 1, 'contents: write appears only once (isolated to publish job)')
  assert.ok(releaseYml.indexOf('  publish:') < releaseYml.indexOf('contents: write'), 'contents: write is inside publish job')
})
