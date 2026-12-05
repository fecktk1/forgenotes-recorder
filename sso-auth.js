// Desktop SAML SSO with PKCE (main process).
//
// Starts at POST /auth/v1/sso in the system browser, receives the authorization code at
// forgenotes-recorder://sso-callback, and exchanges it with the in-memory PKCE verifier at
// POST /auth/v1/token?grant_type=pkce. The verifier never touches disk or the renderer.
const crypto = require('node:crypto')
const FnSignIn = require('./renderer/sign-in-errors')

const SSO_REDIRECT_URL = 'forgenotes-recorder://sso-callback'
const OAUTH_REDIRECT_URL = 'forgenotes-recorder://auth-callback'
const OAUTH_PROVIDERS = Object.freeze(['google', 'apple'])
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

function oauthErrorMessage(error) {
  const text = `${error?.error_code || error?.code || error?.error || ''} ${error?.msg || error?.error_description || error?.message || ''}`.toLowerCase()
  if (/requires single sign-on/.test(text)) {
    return 'Your organization requires single sign-on. Use Sign in with SSO and your work email.'
  }
  if (/outside the domains|sso_email_outside_domains/.test(text)) {
    return 'That sign-in was refused: your identity provider sent an address outside the domains it is set up for. Ask your IT team.'
  }
  if (/forgenotes_sso_link_refused/.test(text)) {
    return 'That single sign-on account cannot be joined to an existing password account. Ask your team admin.'
  }
  if (/access_denied|canceled|cancelled/.test(text)) {
    return 'Sign-in was canceled.'
  }
  if (/provider is not enabled|unsupported provider/.test(text)) {
    return 'That sign-in method is not available right now. Sign in with your email instead.'
  }
  if (/rate limit|too many/.test(text)) {
    return 'Too many attempts. Wait a minute and try again.'
  }
  return 'Sign-in did not finish. Try again, or use your email instead.'
}

function callbackHostKind(rawUrl) {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > URL_MAX_LENGTH) return null
  try {
    const u = new URL(trimmed)
    if (u.protocol.toLowerCase() !== 'forgenotes-recorder:') return null
    if (u.pathname !== '' && u.pathname !== '/') return null
    const host = u.hostname.toLowerCase()
    if (host === 'sso-callback') return 'sso'
    if (host === 'auth-callback') return 'oauth'
    return null
  } catch {
    return null
  }
}

function isSsoCallbackUrl(rawUrl) {
  return callbackHostKind(rawUrl) !== null
}

function parseSsoCallback(rawUrl) {
  const kind = callbackHostKind(rawUrl)
  if (!kind) return null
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
      message: kind === 'oauth'
        ? oauthErrorMessage({ error_code: rawError, error_description: read('error_description') })
        : 'Single sign-on did not finish. Try again, or ask your team admin to check the setup.',
    }
  }
  const code = read('code')
  if (!code || code.length > CODE_MAX_LENGTH || /[\s\u0000-\u001F\u007F]/.test(code)) {
    return {
      ok: false,
      error: 'missing_code',
      message: kind === 'oauth'
        ? 'Sign-in did not finish. Try again, or use your email instead.'
        : 'Single sign-on did not finish. Try again, or ask your team admin to check the setup.',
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

  async function checkDomainPolicy(email) {
    const domain = ssoDomainFromEmail(email)
    if (!domain) return { policy: 'none' }
    const cfg = await readSupabaseConfig()
    if (!cfg) return { policy: 'none' }
    try {
      const res = await fetchFn(`${cfg.supabaseUrl}/rest/v1/rpc/forgenotes_sso_domain_policy`, {
        method: 'POST',
        headers: { apikey: cfg.supabaseAnonKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_domain: domain }),
      })
      if (!res.ok) return { policy: 'none' }
      const data = await res.json().catch(() => 'none')
      return { policy: data === 'enforced' || data === 'available' ? data : 'none' }
    } catch {
      return { policy: 'none' }
    }
  }

  async function checkOAuthProviders() {
    const cfg = await readSupabaseConfig()
    if (!cfg) return { google: false, apple: false }
    try {
      const res = await fetchFn(`${cfg.supabaseUrl}/auth/v1/settings`, {
        method: 'GET',
        headers: { apikey: cfg.supabaseAnonKey },
      })
      if (!res.ok) return { google: false, apple: false }
      const data = await res.json().catch(() => ({}))
      const ext = data?.external || {}
      return { google: ext.google === true, apple: ext.apple === true }
    } catch {
      return { google: false, apple: false }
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

    pending = { verifier, timer, startedAt: now(), kind: 'sso' }

    try {
      await openExternal(data.url)
    } catch {
      clearPending()
      return { ok: false, message: 'Could not open your browser for single sign-on. Try again.' }
    }
    return { ok: true }
  }

  async function startOAuth(provider) {
    const normalized = String(provider || '').trim().toLowerCase()
    if (!OAUTH_PROVIDERS.includes(normalized)) {
      return { ok: false, message: 'That sign-in method is not available right now. Sign in with your email instead.' }
    }
    const cfg = await readSupabaseConfig()
    if (!cfg || !/^https:\/\//i.test(cfg.supabaseUrl)) {
      return { ok: false, message: 'Sign-in did not finish. Try again, or use your email instead.' }
    }

    clearPending()
    const { verifier, challenge, method } = generatePkcePair(randomBytesFn)
    const params = new URLSearchParams({
      provider: normalized,
      redirect_to: OAUTH_REDIRECT_URL,
      code_challenge: challenge,
      code_challenge_method: method,
    })
    const url = `${cfg.supabaseUrl}/auth/v1/authorize?${params.toString()}`

    const timer = setTimeoutFn(() => {
      if (!pending) return
      pending = null
      void log?.(`oauth(${normalized}): timed out waiting for browser callback`)
      notify?.({ status: 'timeout', message: 'Sign-in timed out. Try again.' })
    }, SSO_TIMEOUT_MS)

    pending = { verifier, timer, startedAt: now(), kind: 'oauth', provider: normalized }

    try {
      await openExternal(url)
    } catch {
      clearPending()
      return { ok: false, message: 'Could not open your browser to sign in. Try again.' }
    }
    return { ok: true }
  }

  function cancel() {
    clearPending()
    return { ok: true }
  }

  async function handleCallbackUrl(rawUrl) {
    const hostKind = callbackHostKind(rawUrl)
    const parsed = parseSsoCallback(rawUrl)
    if (!parsed || !hostKind) return false
    try { showMain?.() } catch { /* noop */ }
    if (!pending) {
      void log?.('sso: callback ignored (no pending sign-in)')
      return true
    }
    if (pending.kind && pending.kind !== hostKind) {
      void log?.(`sso: callback ignored (expected ${pending.kind}, got ${hostKind})`)
      return true
    }
    const active = clearPending()
    if (!parsed.ok) {
      void log?.(`${hostKind}: callback refused (${parsed.error})`)
      notify?.({ status: 'error', message: parsed.message })
      return true
    }

    const cfg = await readSupabaseConfig()
    if (!cfg) {
      notify?.({
        status: 'error',
        message: hostKind === 'oauth'
          ? 'Sign-in did not finish. Try again, or use your email instead.'
          : 'Single sign-on could not finish. Try again.',
      })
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
      void log?.([`${hostKind}: pkce exchange refused HTTP`, res.status, data.error_code || data.code || data.error].filter(Boolean).join(' '))
      notify?.({
        status: 'error',
        message: hostKind === 'oauth' ? oauthErrorMessage(data) : ssoErrorMessage(data),
      })
      return true
    }

    notify?.({ status: 'success', session: data })
    return true
  }

  return {
    checkAvailable,
    checkDomainPolicy,
    checkOAuthProviders,
    start,
    startOAuth,
    cancel,
    handleCallbackUrl,
    isPending: () => Boolean(pending),
  }
}

module.exports = {
  SSO_REDIRECT_URL,
  OAUTH_REDIRECT_URL,
  OAUTH_PROVIDERS,
  SSO_TIMEOUT_MS,
  CODE_MAX_LENGTH,
  URL_MAX_LENGTH,
  ssoDomainFromEmail,
  base64Url,
  generatePkcePair,
  ssoErrorMessage,
  oauthErrorMessage,
  ssoCallbackError,
  callbackHostKind,
  isSsoCallbackUrl,
  parseSsoCallback,
  findSsoCallbackArg,
  createSsoManager,
}
