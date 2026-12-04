// Desktop SAML SSO with PKCE (main process).
//
// Starts at POST /auth/v1/sso in the system browser, receives the authorization code at
// forgenotes-recorder://sso-callback, and exchanges it with the in-memory PKCE verifier at
// POST /auth/v1/token?grant_type=pkce. The verifier never touches disk or the renderer.
const crypto = require('node:crypto')
const FnSignIn = require('./renderer/sign-in-errors')

const SSO_REDIRECT_URL = 'forgenotes-recorder://sso-callback'
const SSO_TIMEOUT_MS = 5 * 60 * 1000
const CODE_MAX_LENGTH = 2048
const URL_MAX_LENGTH = 4096
const DOMAIN_RE = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

function ssoDomainFromEmail(email) {
  const value = String(email || '').trim().toLowerCase()
  const at = value.lastIndexOf('@')
  if (at < 1) return null
  const domain = value.slice(at + 1).replace(/\.+$/, '')
  return DOMAIN_RE.test(domain) ? domain : null
}

function base64Url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function generatePkcePair(randomBytesFn = crypto.randomBytes) {
  const verifier = base64Url(randomBytesFn(32))
  const challenge = base64Url(crypto.createHash('sha256').update(verifier, 'utf8').digest())
  return { verifier, challenge, method: 's256' }
}

function ssoErrorMessage(error) {
  const text = `${error?.error_code || error?.code || ''} ${error?.msg || error?.error_description || error?.message || ''}`.toLowerCase()
  if (/sso_provider_not_found|no sso provider|not found/.test(text)) {
    return 'Single sign-on is not set up for that domain. Sign in with your email instead, or ask your team admin.'
  }
  if (/requires single sign-on/.test(text)) {
    return 'Your organization requires single sign-on. Use Sign in with SSO and your work email.'
  }
  if (/outside the domains|sso_email_outside_domains/.test(text)) {
    return 'That sign-in was refused: your identity provider sent an address outside the domains it is set up for. Ask your IT team.'
  }
  if (/rate limit|too many/.test(text)) {
    return 'Too many attempts. Wait a minute and try again.'
  }
  return 'Single sign-on could not start. Try again.'
}

function ssoCallbackError(search, hash) {
  const params = new URLSearchParams(String(search || '').replace(/^\?/, ''))
  const fragment = new URLSearchParams(String(hash || '').replace(/^#/, ''))
  const read = (name) => fragment.get(name) || params.get(name) || ''
  const code = read('error_code') || read('error')
  const description = read('error_description')
  if (!code && !description) return null
  const text = `${code} ${description}`.toLowerCase()
  if (/requires single sign-on|outside the domains|sso_email_outside_domains|sso_provider_not_found|no sso provider/.test(text)) {
    return ssoErrorMessage({ code, message: description })
  }
  if (/forgenotes_sso_link_refused/.test(text)) {
    return 'That single sign-on account cannot be joined to an existing password account. Ask your team admin.'
  }
  if (/\bsso\b|saml|single sign-on|identity provider/.test(text)) {
    return 'Single sign-on did not finish. Try again, or ask your team admin to check the setup.'
  }
  if (/database error/.test(text)) {
    return "That sign-in was refused. If you used single sign-on, ask your team admin to check that your address is on one of the team's verified domains."
  }
  return null
}

function isSsoCallbackUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > URL_MAX_LENGTH) return false
  try {
    const u = new URL(trimmed)
    return u.protocol.toLowerCase() === 'forgenotes-recorder:'
      && u.hostname.toLowerCase() === 'sso-callback'
      && (u.pathname === '' || u.pathname === '/')
  } catch {
    return false
  }
}

function parseSsoCallback(rawUrl) {
  if (!isSsoCallbackUrl(rawUrl)) return null
  const u = new URL(rawUrl.trim())
  const params = new URLSearchParams(u.search.replace(/^\?/, ''))
  const fragment = new URLSearchParams(u.hash.replace(/^#/, ''))
  const read = (name) => fragment.get(name) || params.get(name) || ''
  const mappedError = ssoCallbackError(u.search, u.hash)
  if (mappedError) {
    return { ok: false, error: read('error_code') || read('error') || 'sso_refused', message: mappedError }
  }
  const rawError = read('error_code') || read('error')
  if (rawError) {
    return {
      ok: false,
      error: rawError,
      message: 'Single sign-on did not finish. Try again, or ask your team admin to check the setup.',
    }
  }
  const code = read('code')
  if (!code || code.length > CODE_MAX_LENGTH || /[\s\u0000-\u001F\u007F]/.test(code)) {
    return {
      ok: false,
      error: 'missing_code',
      message: 'Single sign-on did not finish. Try again, or ask your team admin to check the setup.',
    }
  }
  return { ok: true, code }
}

function findSsoCallbackArg(argv) {
  if (!Array.isArray(argv)) return null
  return argv.find((arg) => isSsoCallbackUrl(arg)) || null
}

function createSsoManager({
  loadConfig,
  openExternal,
  fetchFn = globalThis.fetch,
  showMain,
  notify,
  log,
  now = Date.now,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  randomBytesFn = crypto.randomBytes,
}) {
  let pending = null // { verifier, timer, startedAt }

  function clearPending() {
    if (!pending) return null
    const old = pending
    pending = null
    try { clearTimeoutFn(old.timer) } catch { /* noop */ }
    return old
  }

  async function readSupabaseConfig() {
    const cfg = (await loadConfig?.()) || {}
    const supabaseUrl = String(cfg.supabaseUrl || '').replace(/\/+$/, '')
    const supabaseAnonKey = String(cfg.supabaseAnonKey || '')
    if (!supabaseUrl || !supabaseAnonKey || cfg._parseError) return null
    return { supabaseUrl, supabaseAnonKey }
  }

  async function checkAvailable() {
    const cfg = await readSupabaseConfig()
    if (!cfg) return { available: false }
    try {
      const res = await fetchFn(`${cfg.supabaseUrl}/rest/v1/rpc/forgenotes_sso_available`, {
        method: 'POST',
        headers: { apikey: cfg.supabaseAnonKey, 'Content-Type': 'application/json' },
        body: '{}',
      })
      if (!res.ok) return { available: false }
      const data = await res.json().catch(() => false)
      return { available: data === true }
    } catch {
      return { available: false }
    }
  }

  async function start(email) {
    const domain = ssoDomainFromEmail(email)
    if (!domain) return { ok: false, message: 'Enter your work email address.' }
    const cfg = await readSupabaseConfig()
    if (!cfg) return { ok: false, message: 'Single sign-on could not start. Try again.' }

    clearPending()
    const { verifier, challenge, method } = generatePkcePair(randomBytesFn)

    let res
    let data = {}
    try {
      res = await fetchFn(`${cfg.supabaseUrl}/auth/v1/sso`, {
        method: 'POST',
        headers: { apikey: cfg.supabaseAnonKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          domain,
          redirect_to: SSO_REDIRECT_URL,
          skip_http_redirect: true,
          code_challenge: challenge,
          code_challenge_method: method,
        }),
      })
      data = await res.json().catch(() => ({}))
    } catch {
      return { ok: false, message: FnSignIn.OFFLINE }
    }

    if (FnSignIn.isAppKeyRefused(res.status, data)) {
      return { ok: false, message: FnSignIn.APP_KEY_REFUSED }
    }
    if (!res.ok || typeof data.url !== 'string' || !/^https:\/\//i.test(data.url)) {
      void log?.(['sso: start refused HTTP', res.status, data.error_code || data.code || data.error].filter(Boolean).join(' '))
      return { ok: false, message: ssoErrorMessage(data) }
    }

    const timer = setTimeoutFn(() => {
      if (!pending) return
      pending = null
      void log?.('sso: timed out waiting for browser callback')
      notify?.({ status: 'timeout', message: 'Single sign-on timed out. Try again.' })
    }, SSO_TIMEOUT_MS)

    pending = { verifier, timer, startedAt: now() }

    try {
      await openExternal(data.url)
    } catch {
      clearPending()
      return { ok: false, message: 'Could not open your browser for single sign-on. Try again.' }
    }
    return { ok: true }
  }

  function cancel() {
    clearPending()
    return { ok: true }
  }

  async function handleCallbackUrl(rawUrl) {
    const parsed = parseSsoCallback(rawUrl)
    if (!parsed) return false
    try { showMain?.() } catch { /* noop */ }
    const active = clearPending()
    if (!active) {
      void log?.('sso: callback ignored (no pending sign-in)')
      return true
    }
    if (!parsed.ok) {
      void log?.(`sso: callback refused (${parsed.error})`)
      notify?.({ status: 'error', message: parsed.message })
      return true
    }

    const cfg = await readSupabaseConfig()
    if (!cfg) {
      notify?.({ status: 'error', message: 'Single sign-on could not finish. Try again.' })
      return true
    }

    let res
    let data = {}
    try {
      res = await fetchFn(`${cfg.supabaseUrl}/auth/v1/token?grant_type=pkce`, {
        method: 'POST',
        headers: { apikey: cfg.supabaseAnonKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ auth_code: parsed.code, code_verifier: active.verifier }),
      })
      data = await res.json().catch(() => ({}))
    } catch {
      notify?.({ status: 'error', message: FnSignIn.OFFLINE })
      return true
    }

    if (FnSignIn.isAppKeyRefused(res.status, data)) {
      notify?.({ status: 'error', message: FnSignIn.APP_KEY_REFUSED })
      return true
    }
    if (!res.ok || !data.access_token || !data.refresh_token) {
      void log?.(['sso: pkce exchange refused HTTP', res.status, data.error_code || data.code || data.error].filter(Boolean).join(' '))
      notify?.({ status: 'error', message: ssoErrorMessage(data) })
      return true
    }

    notify?.({ status: 'success', session: data })
    return true
  }

  return {
    checkAvailable,
    start,
    cancel,
    handleCallbackUrl,
    isPending: () => Boolean(pending),
  }
}

module.exports = {
  SSO_REDIRECT_URL,
  SSO_TIMEOUT_MS,
  CODE_MAX_LENGTH,
  URL_MAX_LENGTH,
  ssoDomainFromEmail,
  base64Url,
  generatePkcePair,
  ssoErrorMessage,
  ssoCallbackError,
  isSsoCallbackUrl,
  parseSsoCallback,
  findSsoCallbackArg,
  createSsoManager,
}
