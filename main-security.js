// Pure main-process security policy helpers (config loading, media permissions,
// and signed-build auto-updater gating). Tested directly in Node without Electron.
'use strict'

const fs = require('node:fs')
const path = require('node:path')

// When packaged, ignore writable userData/config.json and load only the bundle's config.json.
function configSearchPaths({ isPackaged, userDataDir, appDir }) {
  const bundled = path.join(appDir, 'config.json')
  if (isPackaged) return [bundled]
  return [path.join(userDataDir, 'config.json'), bundled]
}

function isAllowedMediaPermission(permission, details) {
  if (permission === 'display-capture' || permission === 'audioCapture') return true
  if (permission === 'media') {
    if (details && Array.isArray(details.mediaTypes)) {
      return details.mediaTypes.length > 0 && details.mediaTypes.every((t) => t === 'audio')
    }
    return !(details && details.mediaType === 'video')
  }
  return false
}

function isPermissionRequestAllowed({ permission, details, requestingUrl, webContentsUrl, isAppPage }) {
  const url = requestingUrl || webContentsUrl
  if (!url || !isAppPage(url)) return false
  if (webContentsUrl && !isAppPage(webContentsUrl)) return false
  return isAllowedMediaPermission(permission, details)
}

function isPermissionCheckAllowed({ permission, details, requestingOrigin, webContentsUrl, isAppPage }) {
  if (!webContentsUrl || !isAppPage(webContentsUrl)) return false
  if (requestingOrigin && requestingOrigin !== 'file://' && requestingOrigin !== 'null' && !isAppPage(requestingOrigin)) {
    return false
  }
  return isAllowedMediaPermission(permission, details)
}

// electron-builder writes publisherName into resources/app-update.yml only when
// Windows Authenticode signing + publisher verification is configured.
// Supports both inline (`publisherName: Acme`) and YAML list (`publisherName:\n  - Acme`).
function hasWindowsPublisherSigning(resourcesPath) {
  if (!resourcesPath) return false
  try {
    const lines = fs.readFileSync(path.join(resourcesPath, 'app-update.yml'), 'utf8').split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) {
      const m = /^publisherName:[ \t]*(.*)$/.exec(lines[i])
      if (!m) continue
      const inline = m[1].trim()
      if (inline) {
        return inline !== '[]' && inline !== '""' && inline !== "''" && inline !== 'null'
      }
      // Check indented YAML list items on subsequent lines.
      for (let j = i + 1; j < lines.length; j += 1) {
        const next = lines[j]
        if (!next.trim() || /^\s*#/.test(next)) continue
        const item = /^[ \t]+-[ \t]*(.+)$/.exec(next)
        if (!item) break
        const val = item[1].trim()
        if (val && val !== '""' && val !== "''" && val !== 'null') return true
      }
      return false
    }
    return false
  } catch {
    return false
  }
}

function shouldEnableAutoUpdater({ isPackaged, windowsStore, mas, platform, hasPublisherSigning, allowUnsigned = false }) {
  if (!isPackaged || windowsStore || mas) return false
  if (platform === 'win32') return Boolean(hasPublisherSigning || allowUnsigned)
  return true
}

module.exports = {
  configSearchPaths,
  isPermissionRequestAllowed,
  isPermissionCheckAllowed,
  hasWindowsPublisherSigning,
  shouldEnableAutoUpdater,
}
