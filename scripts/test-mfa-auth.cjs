'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const FnMfa = require('../renderer/mfa-auth')

function makeJwt(payload) {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return `${b64({ alg: 'ES256' })}.${b64(payload)}.sig`
}

test('parses AAL and SAML SSO claims from JWT', () => {
  assert.equal(FnMfa.getTokenAal(makeJwt({ aal: 'aal2' })), 'aal2')
  assert.equal(FnMfa.getTokenAal(makeJwt({ aal: 'aal1' })), 'aal1')
  assert.equal(FnMfa.getTokenAal('invalid'), 'aal1')

  assert.equal(FnMfa.isSamlSsoToken(makeJwt({ amr: [{ method: 'sso/saml' }] }), null), true)
  assert.equal(FnMfa.isSamlSsoToken(makeJwt({ amr: [{ method: 'password' }] }), { is_sso_user: true }), true)
  assert.equal(FnMfa.isSamlSsoToken(makeJwt({ amr: [{ method: 'oauth' }] }), { is_sso_user: false }), false)
})

test('normalizes TOTP code and maps errors without raw codes or em dashes', () => {
  assert.equal(FnMfa.normalizeTotpCode(' 12-34 5678 '), '123456')
  const msgs = [
    FnMfa.mfaErrorMessage({ error: 'forgenotes_mfa_rate_limited' }),
    FnMfa.mfaErrorMessage({ error: 'forgenotes_mfa_invalid_recovery_code' }),
    FnMfa.mfaErrorMessage({ error_code: 'mfa_verification_failed' }),
    FnMfa.mfaErrorMessage({ error: 'forgenotes_mfa_enrollment_required' }),
  ]
  for (const m of msgs) {
    assert.ok(!m.includes('forgenotes_mfa_'))
    assert.ok(!m.includes('—'))
  }
})

test('checkMfaGate respects server enroll/verify gates and falls back to verified factor check', async () => {
  const aal1 = makeJwt({ aal: 'aal1', amr: [{ method: 'password' }] })
  const aal2 = makeJwt({ aal: 'aal2', amr: [{ method: 'password' }, { method: 'totp' }] })
  const sso = makeJwt({ aal: 'aal1', amr: [{ method: 'sso/saml' }] })

  const mockFetch = (gate, factors) => async (url) => ({
    ok: true,
    json: async () => (url.includes('forgenotes_my_access') ? { mfa_gate: gate } : { factors }),
  })

  const enrollRes = await FnMfa.checkMfaGate({
    supabaseUrl: 'https://api.thecontentforge.io',
    anonKey: 'anon',
    accessToken: aal1,
    fetchFn: mockFetch('enroll', []),
  })
  assert.deepEqual(enrollRes, { gate: 'enroll', factorId: null })

  const verifyRes = await FnMfa.checkMfaGate({
    supabaseUrl: 'https://api.thecontentforge.io',
    anonKey: 'anon',
    accessToken: aal1,
    fetchFn: mockFetch('verify', [{ id: 'f1', factor_type: 'totp', status: 'verified' }]),
  })
  assert.deepEqual(verifyRes, { gate: 'verify', factorId: 'f1' })

  const passAal2 = await FnMfa.checkMfaGate({
    supabaseUrl: 'https://api.thecontentforge.io',
    anonKey: 'anon',
    accessToken: aal2,
    fetchFn: mockFetch('none', [{ id: 'f1', factor_type: 'totp', status: 'verified' }]),
  })
  assert.deepEqual(passAal2, { gate: 'none', factorId: 'f1' })

  const passSso = await FnMfa.checkMfaGate({
    supabaseUrl: 'https://api.thecontentforge.io',
    anonKey: 'anon',
    accessToken: sso,
    fetchFn: mockFetch('none', [{ id: 'f1', factor_type: 'totp', status: 'verified' }]),
  })
  assert.deepEqual(passSso, { gate: 'none', factorId: 'f1' })

  const failClosed = await FnMfa.checkMfaGate({
    supabaseUrl: 'https://api.thecontentforge.io',
    anonKey: 'anon',
    accessToken: aal1,
    fetchFn: async () => { throw new Error('offline') },
  })
  assert.equal(failClosed.gate, 'error')
})

test('verifyTotpCode runs challenge then verify and redeemRecoveryCode posts action=redeem', async () => {
  const calls = []
  const fetchFn = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body || '{}') })
    if (url.endsWith('/challenge')) return { ok: true, json: async () => ({ id: 'ch-1' }) }
    if (url.endsWith('/verify')) return { ok: true, json: async () => ({ access_token: 'aal2-tok', refresh_token: 'ref-2' }) }
    if (url.endsWith('/forgenotes-mfa-recovery')) return { ok: true, json: async () => ({ recovered: true, remaining: 9 }) }
    throw new Error(`unexpected ${url}`)
  }

  const verified = await FnMfa.verifyTotpCode({
    supabaseUrl: 'https://api.thecontentforge.io',
    anonKey: 'anon',
    accessToken: 'aal1',
    factorId: 'fac-1',
    code: '654321',
    fetchFn,
  })
  assert.equal(verified.access_token, 'aal2-tok')
  assert.equal(calls[0].url, 'https://api.thecontentforge.io/auth/v1/factors/fac-1/challenge')
  assert.deepEqual(calls[1].body, { challenge_id: 'ch-1', code: '654321' })

  const redeemed = await FnMfa.redeemRecoveryCode({
    supabaseUrl: 'https://api.thecontentforge.io',
    anonKey: 'anon',
    accessToken: 'aal1',
    code: '23456-789AB',
    fetchFn,
  })
  assert.equal(redeemed.recovered, true)
  assert.deepEqual(calls[2].body, { action: 'redeem', code: '23456-789AB' })
})
