// Desktop TOTP 2FA helpers (shared between renderer and Node unit tests).
(function initFnMfa(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory()
  } else {
    root.FnMfa = factory()
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildFnMfa() {
  'use strict'

  const MFA_SETTINGS_URL = 'https://notes.thecontentforge.io/notes/settings?section=account#mfa'

  function decodeBase64Url(input) {
    const base64 = String(input || '').replace(/-/g, '+').replace(/_/g, '/')
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
    if (typeof Buffer !== 'undefined') {
      return Buffer.from(padded, 'base64').toString('utf8')
    }
    const raw = atob(padded)
    const bytes = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
    return new TextDecoder().decode(bytes)
  }

  function decodeJwtPayload(token) {
    if (!token || typeof token !== 'string') return {}
    const parts = token.split('.')
    if (parts.length !== 3 || !parts[1]) return {}
    try {
      const parsed = JSON.parse(decodeBase64Url(parts[1]))
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch {
      return {}
    }
  }

  function getTokenAal(token) {
    return String(decodeJwtPayload(token).aal || '').toLowerCase() === 'aal2' ? 'aal2' : 'aal1'
  }

  function isSamlSsoToken(token, user) {
    if (user && user.is_sso_user === true) return true
    const amr = decodeJwtPayload(token).amr
    if (!Array.isArray(amr)) return false
    return amr.some((entry) => {
      const method = typeof entry === 'string'
        ? entry.toLowerCase()
        : (entry && typeof entry === 'object' && typeof entry.method === 'string' ? entry.method.toLowerCase() : '')
      return method === 'sso/saml' || method === 'sso'
    })
  }

  function normalizeTotpCode(value) {
    return String(value || '').replace(/\D+/g, '').slice(0, 6)
  }

  function getVerifiedTotpFactorId(user) {
    const list = Array.isArray(user?.factors) ? user.factors : []
    const match = list.find(
      (f) => String(f?.factor_type || '').toLowerCase() === 'totp'
        && String(f?.status || '').toLowerCase() === 'verified'
        && typeof f?.id === 'string'
        && f.id.length > 0,
    )
    return match ? match.id : null
  }

  function mfaErrorMessage(error, fallback = 'Verification failed. Try again.') {
    const code = String(error?.error_code || error?.code || error?.error || '').toLowerCase()
    const msg = String(error?.msg || error?.error_description || error?.message || '').toLowerCase()
    const haystack = `${code} ${msg}`
    if (/forgenotes_mfa_rate_limited|too_many_requests|rate limit/.test(haystack)) {
      return 'Too many attempts. Wait 15 minutes and try again.'
    }
    if (/forgenotes_mfa_invalid_recovery_code/.test(haystack)) {
      return 'That recovery code is invalid or has already been used.'
    }
    if (/forgenotes_mfa_enrollment_required/.test(haystack)) {
      return 'Your team requires two-factor authentication. Set up an authenticator app on the web, then click Retry.'
    }
    if (/forgenotes_mfa_required|aal2/.test(haystack)) {
      return 'Enter your authenticator code to continue.'
    }
    if (/mfa_verification_failed|invalid_totp|invalid totp|invalid code|invalid otp/.test(haystack)) {
      return 'That 6-digit code did not match. Check your authenticator app and try again.'
    }
    return fallback
  }

  async function checkMfaGate({ supabaseUrl, anonKey, accessToken, fetchFn = globalThis.fetch }) {
    if (!supabaseUrl || !anonKey || !accessToken) {
      return { gate: 'none', factorId: null }
    }
    const base = String(supabaseUrl).replace(/\/+$/, '')
    const headers = { apikey: anonKey, Authorization: `Bearer ${accessToken}` }

    const [accessRes, userRes] = await Promise.all([
      fetchFn(`${base}/rest/v1/rpc/forgenotes_my_access`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: '{}',
      }).catch(() => null),
      fetchFn(`${base}/auth/v1/user`, { method: 'GET', headers }).catch(() => null),
    ])

    const accessOk = Boolean(accessRes && accessRes.ok)
    const accessData = accessOk ? await accessRes.json().catch(() => null) : null
    const userData = userRes && userRes.ok ? await userRes.json().catch(() => null) : null
    const factorId = getVerifiedTotpFactorId(userData)
    const aal = getTokenAal(accessToken)
    const isSso = isSamlSsoToken(accessToken, userData)

    const serverGate = accessData?.mfa_gate
    if (serverGate === 'verify' || serverGate === 'enroll') {
      return { gate: serverGate, factorId }
    }
    if (!isSso && factorId && aal !== 'aal2') {
      return { gate: 'verify', factorId }
    }
    if (!accessOk && !isSso && aal !== 'aal2') {
      return {
        gate: 'error',
        factorId,
        error: 'Could not verify two-factor status. Check your connection and try again.',
      }
    }
    return { gate: 'none', factorId }
  }

  async function verifyTotpCode({ supabaseUrl, anonKey, accessToken, factorId, code, fetchFn = globalThis.fetch }) {
    const digits = normalizeTotpCode(code)
    if (digits.length !== 6) {
      throw new Error('Enter the 6-digit code from your authenticator app.')
    }
    if (!factorId) {
      throw new Error('No authenticator app was found for this account.')
    }
    const base = String(supabaseUrl).replace(/\/+$/, '')
    const headers = {
      apikey: anonKey,
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    }
    const chRes = await fetchFn(`${base}/auth/v1/factors/${encodeURIComponent(factorId)}/challenge`, {
      method: 'POST',
      headers,
      body: '{}',
    })
    const chData = await chRes.json().catch(() => ({}))
    if (!chRes.ok || !chData?.id) {
      throw new Error(mfaErrorMessage(chData, 'Could not start verification. Try again.'))
    }

    const verRes = await fetchFn(`${base}/auth/v1/factors/${encodeURIComponent(factorId)}/verify`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ challenge_id: chData.id, code: digits }),
    })
    const verData = await verRes.json().catch(() => ({}))
    if (!verRes.ok || !verData?.access_token) {
      throw new Error(mfaErrorMessage(verData, 'That 6-digit code did not match. Check your authenticator app and try again.'))
    }
    return verData
  }

  async function redeemRecoveryCode({ supabaseUrl, anonKey, accessToken, code, fetchFn = globalThis.fetch }) {
    const trimmed = String(code || '').trim()
    if (!trimmed) {
      throw new Error('Enter one of your recovery codes.')
    }
    const base = String(supabaseUrl).replace(/\/+$/, '')
    const res = await fetchFn(`${base}/functions/v1/forgenotes-mfa-recovery`, {
      method: 'POST',
      headers: {
        apikey: anonKey,
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action: 'redeem', code: trimmed }),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      throw new Error(mfaErrorMessage(data, 'That recovery code is invalid or has already been used.'))
    }
    return data
  }

  return {
    MFA_SETTINGS_URL,
    decodeJwtPayload,
    getTokenAal,
    isSamlSsoToken,
    normalizeTotpCode,
    getVerifiedTotpFactorId,
    mfaErrorMessage,
    checkMfaGate,
    verifyTotpCode,
    redeemRecoveryCode,
  }
})
