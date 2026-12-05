// Desktop PKCE SAML SSO unit tests: PKCE S256 vectors, domain parsing, callback parsing
// (query/fragment/errors/host validation), single-instance argv matching, availability RPC,
// start/exchange/cancel/5-min-timeout/replay protection.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const {
  SSO_REDIRECT_URL,
  OAUTH_REDIRECT_URL,
  SSO_TIMEOUT_MS,
  CODE_MAX_LENGTH,
  ssoDomainFromEmail,
  base64Url,
  generatePkcePair,
  ssoCallbackError,
  oauthErrorMessage,
  isSsoCallbackUrl,
  parseSsoCallback,
  findSsoCallbackArg,
  createSsoManager,
} = require('../sso-auth')
const FnSignIn = require('../renderer/sign-in-errors')

test('PKCE generator uses unpadded base64url S256 challenge matching RFC 7636', () => {
  const fixed = Buffer.alloc(32, 0xab)
  const pair = generatePkcePair(() => fixed)
  assert.equal(pair.method, 's256')
  assert.equal(pair.verifier.length, 43)
  assert.doesNotMatch(pair.verifier, /[+/=]/)
  assert.doesNotMatch(pair.challenge, /[+/=]/)
  const expectedChallenge = base64Url(crypto.createHash('sha256').update(pair.verifier, 'utf8').digest())
  assert.equal(pair.challenge, expectedChallenge)
})

test('ssoDomainFromEmail validates work domains and rejects malformed inputs', () => {
  assert.equal(ssoDomainFromEmail('  Alice@Acme.com.  '), 'acme.com')
  assert.equal(ssoDomainFromEmail('bob@sub.corp.co.uk'), 'sub.corp.co.uk')
  assert.equal(ssoDomainFromEmail('not-an-email'), null)
  assert.equal(ssoDomainFromEmail('@acme.com'), null)
  assert.equal(ssoDomainFromEmail('alice@localhost'), null)
  assert.equal(ssoDomainFromEmail(''), null)
})

test('parseSsoCallback parses codes, prioritizes fragment over query, and rejects invalid inputs', () => {
  assert.deepEqual(parseSsoCallback('forgenotes-recorder://sso-callback?code=abc-123'), { ok: true, code: 'abc-123' })
  assert.deepEqual(parseSsoCallback('FORGENOTES-RECORDER://SSO-CALLBACK/#code=frag-999'), { ok: true, code: 'frag-999' })
  assert.deepEqual(parseSsoCallback('forgenotes-recorder://sso-callback?code=q#code=f'), { ok: true, code: 'f' })

  assert.equal(isSsoCallbackUrl('forgenotes-recorder://note/new'), false)
  assert.equal(parseSsoCallback('forgenotes-recorder://note/new'), null)
  assert.equal(parseSsoCallback('https://notes.thecontentforge.io/login?code=123'), null)
  assert.equal(parseSsoCallback('forgenotes-recorder://sso-callback/extra?code=123'), null)

  assert.deepEqual(parseSsoCallback('forgenotes-recorder://sso-callback'), {
    ok: false,
    error: 'missing_code',
    message: 'Single sign-on did not finish. Try again, or ask your team admin to check the setup.',
  })
  assert.deepEqual(parseSsoCallback(`forgenotes-recorder://sso-callback?code=${'a'.repeat(CODE_MAX_LENGTH + 1)}`), {
    ok: false,
    error: 'missing_code',
    message: 'Single sign-on did not finish. Try again, or ask your team admin to check the setup.',
  })
  assert.deepEqual(parseSsoCallback('forgenotes-recorder://sso-callback?code=bad%20space'), {
    ok: false,
    error: 'missing_code',
    message: 'Single sign-on did not finish. Try again, or ask your team admin to check the setup.',
  })
})

test('parseSsoCallback and ssoCallbackError map GoTrue and DB hook error reasons cleanly', () => {
  assert.match(
    ssoCallbackError('?error=access_denied&error_description=requires+single+sign-on', ''),
    /^Your organization requires single sign-on\./,
  )
  assert.match(
    parseSsoCallback('forgenotes-recorder://sso-callback?error_code=sso_email_outside_domains').message,
    /outside the domains/,
  )
  assert.match(
    parseSsoCallback('forgenotes-recorder://sso-callback#error_description=forgenotes_sso_link_refused').message,
    /cannot be joined to an existing password account/,
  )
  assert.match(
    parseSsoCallback('forgenotes-recorder://sso-callback?error=server_error&error_description=Database+error+saving+new+user').message,
    /check that your address is on one of the team's verified domains/,
  )
})

test('findSsoCallbackArg extracts callback URL from Windows single-instance argv', () => {
  const argv = ['C:\\Program Files\\ForgeNotes\\ForgeNotes Recorder.exe', '--allow-file-access', 'forgenotes-recorder://sso-callback?code=win123']
  assert.equal(findSsoCallbackArg(argv), 'forgenotes-recorder://sso-callback?code=win123')
  assert.equal(findSsoCallbackArg(['app.exe', 'forgenotes-recorder://note/new']), null)
})

function makeHarness({
  rpcOk = true,
  rpcBody = true,
  policyOk = true,
  policyBody = 'none',
  settingsOk = true,
  settingsBody = { external: { google: false, apple: false } },
  ssoRes = { ok: true, status: 200, body: { url: 'https://idp.example.com/saml?req=1' } },
  tokenRes = { ok: true, status: 200, body: { access_token: 'at', refresh_token: 'rt', user: { id: 'u1', email: 'alice@acme.com' } } },
} = {}) {
  const calls = []
  const opened = []
  const notified = []
  const logs = []
  const timers = new Map()
  let nextTimerId = 1
  let shown = 0

  const fetchFn = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null })
    if (url.endsWith('/rest/v1/rpc/forgenotes_sso_available')) {
      return { ok: rpcOk, status: rpcOk ? 200 : 500, json: async () => rpcBody }
    }
    if (url.endsWith('/rest/v1/rpc/forgenotes_sso_domain_policy')) {
      return { ok: policyOk, status: policyOk ? 200 : 500, json: async () => policyBody }
    }
    if (url.endsWith('/auth/v1/settings')) {
      return { ok: settingsOk, status: settingsOk ? 200 : 500, json: async () => settingsBody }
    }
    if (url.endsWith('/auth/v1/sso')) {
      return { ok: ssoRes.ok, status: ssoRes.status, json: async () => ssoRes.body }
    }
    if (url.endsWith('/auth/v1/token?grant_type=pkce')) {
      return { ok: tokenRes.ok, status: tokenRes.status, json: async () => tokenRes.body }
    }
    throw new Error(`unexpected fetch: ${url}`)
  }

  const manager = createSsoManager({
    loadConfig: async () => ({ supabaseUrl: 'https://api.example.test', supabaseAnonKey: 'sb_pub_key' }),
    openExternal: async (url) => { opened.push(url) },
    fetchFn,
    showMain: () => { shown += 1 },
    notify: (payload) => notified.push(payload),
    log: (line) => logs.push(line),
    setTimeoutFn: (fn, ms) => { const id = nextTimerId++; timers.set(id, { fn, ms }); return id },
    clearTimeoutFn: (id) => { timers.delete(id) },
    randomBytesFn: () => Buffer.alloc(32, 0x42),
  })

  return { manager, calls, opened, notified, logs, timers, getShown: () => shown }
}

test('checkAvailable fails closed on false or HTTP/network errors', async () => {
  assert.deepEqual(await makeHarness({ rpcBody: true }).manager.checkAvailable(), { available: true })
  assert.deepEqual(await makeHarness({ rpcBody: false }).manager.checkAvailable(), { available: false })
  assert.deepEqual(await makeHarness({ rpcOk: false, rpcBody: true }).manager.checkAvailable(), { available: false })
})

test('start sends PKCE challenge, opens browser, and exchanges code once on callback', async () => {
  const h = makeHarness()
  const started = await h.manager.start('alice@acme.com')
  assert.deepEqual(started, { ok: true })
  assert.equal(h.manager.isPending(), true)
  assert.equal(h.opened[0], 'https://idp.example.com/saml?req=1')

  const ssoCall = h.calls.find((c) => c.url.endsWith('/auth/v1/sso'))
  assert.equal(ssoCall.body.domain, 'acme.com')
  assert.equal(ssoCall.body.redirect_to, SSO_REDIRECT_URL)
  assert.equal(ssoCall.body.skip_http_redirect, true)
  assert.equal(ssoCall.body.code_challenge_method, 's256')
  const expectedPair = generatePkcePair(() => Buffer.alloc(32, 0x42))
  assert.equal(ssoCall.body.code_challenge, expectedPair.challenge)

  // Callback brings window forward, exchanges once with matching verifier, clears pending.
  assert.equal(await h.manager.handleCallbackUrl('forgenotes-recorder://sso-callback?code=auth-code-1'), true)
  assert.equal(h.getShown(), 1)
  assert.equal(h.manager.isPending(), false)

  const tokenCall = h.calls.find((c) => c.url.endsWith('/auth/v1/token?grant_type=pkce'))
  assert.deepEqual(tokenCall.body, { auth_code: 'auth-code-1', code_verifier: expectedPair.verifier })
  assert.equal(h.notified.length, 1)
  assert.equal(h.notified[0].status, 'success')
  assert.equal(h.notified[0].session.refresh_token, 'rt')

  // Replay of callback does NOT hit the token endpoint again.
  await h.manager.handleCallbackUrl('forgenotes-recorder://sso-callback?code=auth-code-1')
  assert.equal(h.calls.filter((c) => c.url.endsWith('/auth/v1/token?grant_type=pkce')).length, 1)
})

test('start refuses non-https IdP URLs and validates email locally', async () => {
  const badEmail = await makeHarness().manager.start('not-an-email')
  assert.equal(badEmail.ok, false)
  assert.match(badEmail.message, /work email/)

  const nonHttps = makeHarness({ ssoRes: { ok: true, status: 200, body: { url: 'javascript:alert(1)' } } })
  const res = await nonHttps.manager.start('alice@acme.com')
  assert.equal(res.ok, false)
  assert.equal(nonHttps.opened.length, 0)
  assert.equal(nonHttps.manager.isPending(), false)
})

test('cancel and 5-minute timeout drop the verifier and ignore late callbacks', async () => {
  const h = makeHarness()
  await h.manager.start('alice@acme.com')
  assert.equal(h.timers.size, 1)
  h.manager.cancel()
  assert.equal(h.timers.size, 0)
  assert.equal(h.manager.isPending(), false)
  await h.manager.handleCallbackUrl('forgenotes-recorder://sso-callback?code=late')
  assert.equal(h.notified.length, 0)

  await h.manager.start('alice@acme.com')
  const [entry] = [...h.timers.values()]
  assert.equal(entry.ms, SSO_TIMEOUT_MS)
  entry.fn()
  assert.equal(h.manager.isPending(), false)
  assert.deepEqual(h.notified[0], { status: 'timeout', message: 'Single sign-on timed out. Try again.' })
})

test('error callback and legacy API key refusal surface clean messages', async () => {
  const h = makeHarness()
  await h.manager.start('alice@acme.com')
  await h.manager.handleCallbackUrl('forgenotes-recorder://sso-callback?error=access_denied&error_description=sso_email_outside_domains')
  assert.equal(h.notified[0].status, 'error')
  assert.match(h.notified[0].message, /outside the domains/)
  assert.equal(h.calls.filter((c) => c.url.endsWith('/auth/v1/token?grant_type=pkce')).length, 0)

  const keyRefused = makeHarness({ ssoRes: { ok: false, status: 401, body: { message: 'Legacy API keys are disabled' } } })
  const res = await keyRefused.manager.start('alice@acme.com')
  assert.equal(res.message, FnSignIn.APP_KEY_REFUSED)
})

test('checkOAuthProviders and checkDomainPolicy gate providers and SSO precedence safely', async () => {
  assert.deepEqual(
    await makeHarness({ settingsBody: { external: { google: true, apple: true } } }).manager.checkOAuthProviders(),
    { google: true, apple: true },
  )
  assert.deepEqual(
    await makeHarness({ settingsOk: false, settingsBody: { external: { google: true, apple: true } } }).manager.checkOAuthProviders(),
    { google: false, apple: false },
  )
  assert.deepEqual(
    await makeHarness({ policyBody: 'enforced' }).manager.checkDomainPolicy('alice@acme.com'),
    { policy: 'enforced' },
  )
  assert.deepEqual(
    await makeHarness({ policyOk: false, policyBody: 'enforced' }).manager.checkDomainPolicy('alice@acme.com'),
    { policy: 'none' },
  )
})

test('startOAuth runs PKCE via auth-callback, rejects cross-flow hosts, and maps SSO 403 refusal', async () => {
  const h = makeHarness()
  const bad = await h.manager.startOAuth('github')
  assert.equal(bad.ok, false)

  const started = await h.manager.startOAuth('google')
  assert.deepEqual(started, { ok: true })
  const openedUrl = new URL(h.opened[0])
  assert.equal(openedUrl.pathname, '/auth/v1/authorize')
  assert.equal(openedUrl.searchParams.get('provider'), 'google')
  assert.equal(openedUrl.searchParams.get('redirect_to'), OAUTH_REDIRECT_URL)
  assert.equal(openedUrl.searchParams.get('code_challenge_method'), 's256')

  // Cross-flow callback host (sso-callback during pending oauth) is ignored and keeps pending intact.
  await h.manager.handleCallbackUrl('forgenotes-recorder://sso-callback?code=wrong-flow')
  assert.equal(h.manager.isPending(), true)
  assert.equal(h.notified.length, 0)

  // Matching auth-callback completes the exchange once.
  assert.equal(await h.manager.handleCallbackUrl('forgenotes-recorder://auth-callback?code=google-code-1'), true)
  assert.equal(h.manager.isPending(), false)
  assert.equal(h.notified[0].status, 'success')

  // Hook 403 SSO-required refusal surfaces clear guidance.
  const refused = makeHarness({
    tokenRes: { ok: false, status: 403, body: { msg: 'Your organization requires single sign-on.' } },
  })
  await refused.manager.startOAuth('apple')
  await refused.manager.handleCallbackUrl('forgenotes-recorder://auth-callback?code=apple-code-1')
  assert.equal(refused.notified[0].status, 'error')
  assert.match(refused.notified[0].message, /^Your organization requires single sign-on\./)
  assert.equal(oauthErrorMessage({ error: 'access_denied' }), 'Sign-in was canceled.')
})
