'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const {
  autoUploadStorageKey,
  readAutoUpload,
  writeAutoUpload,
  createAuthSession,
} = require('../renderer/auth-session')

const USER_A = '11111111-1111-4111-8111-111111111111'
const USER_B = '22222222-2222-4222-8222-222222222222'

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  }
}

test('F-29: AAL1 MFA bypass is blocked - auth.bin is not persisted until completeMfa()', async () => {
  const persisted = []
  let cleared = 0
  const session = createAuthSession({
    refreshFetch: async () => ({}),
    persistToken: async (tok) => { persisted.push(tok) },
    clearToken: async () => { cleared += 1 },
  })

  session.setAuth({
    user: { id: USER_A, email: 'a@example.com' },
    access_token: 'aal1-access',
    refresh_token: 'aal1-refresh',
    expires_in: 3600,
  }, { pendingMfa: true, bumpGeneration: true })

  assert.deepEqual(persisted, [], 'AAL1 refresh token must not be written to auth.bin')
  assert.equal(session.isAuthenticated(), false)
  await assert.rejects(() => session.getToken(), /mfa_required/)

  // After TOTP upgrades the token and gate passes, completeMfa persists the AAL2 refresh token.
  session.setAuth({
    user: { id: USER_A, email: 'a@example.com' },
    access_token: 'aal2-access',
    refresh_token: 'aal2-refresh',
    expires_in: 3600,
  }, { pendingMfa: true })
  assert.deepEqual(persisted, [], 'still not persisted before completeMfa()')

  await session.completeMfa()
  assert.deepEqual(persisted, ['aal2-refresh'])
  assert.equal(session.isAuthenticated(), true)
  assert.equal(await session.getToken(), 'aal2-access')

  await session.signOut()
  assert.equal(cleared, 1)
  assert.equal(session.get(), null)
})

test('F-29: concurrent getToken() refreshes coalesce into a single network request', async () => {
  let clock = 100000
  let fetchCalls = 0
  let resolveFetch
  const persisted = []
  const session = createAuthSession({
    now: () => clock,
    persistToken: async (tok) => { persisted.push(tok) },
    clearToken: async () => {},
    refreshFetch: async (tok) => {
      fetchCalls += 1
      assert.equal(tok, 'refresh-1')
      return new Promise((resolve) => { resolveFetch = resolve })
    },
  })

  session.setAuth({
    user: { id: USER_A },
    access_token: 'access-1',
    refresh_token: 'refresh-1',
    expires_at: Math.floor((clock + 10000) / 1000), // within 60s refresh margin
  }, { pendingMfa: false, bumpGeneration: true })

  const p1 = session.getToken()
  const p2 = session.getToken()
  const p3 = session.getToken()
  assert.equal(fetchCalls, 1, 'all concurrent callers share one refresh request')

  resolveFetch({
    user: { id: USER_A },
    access_token: 'access-2',
    refresh_token: 'refresh-2',
    expires_at: Math.floor((clock + 3600000) / 1000),
  })

  const tokens = await Promise.all([p1, p2, p3])
  assert.deepEqual(tokens, ['access-2', 'access-2', 'access-2'])
  assert.equal(fetchCalls, 1)
  assert.equal(persisted[persisted.length - 1], 'refresh-2')
})

test('F-29: refreshInFlight resets after completion so a 2nd expiry triggers a fresh refresh', async () => {
  let clock = 100000
  let calls = 0
  const persisted = []
  const session = createAuthSession({
    now: () => clock,
    persistToken: async (tok) => { persisted.push(tok) },
    clearToken: async () => {},
    refreshFetch: async (tok) => {
      calls += 1
      if (calls === 2) throw new Error('transient_network')
      return {
        user: { id: USER_A },
        access_token: `access-${calls}`,
        refresh_token: `refresh-${calls}`,
        expires_at: Math.floor((clock + 3600000) / 1000),
      }
    },
  })

  session.setAuth({
    user: { id: USER_A },
    access_token: 'access-0',
    refresh_token: 'refresh-0',
    expires_at: Math.floor((clock + 5000) / 1000),
  }, { pendingMfa: false, bumpGeneration: true })

  // 1st expiry refresh
  assert.equal(await session.getToken(), 'access-1')
  assert.equal(calls, 1)

  // Advance clock past 1st refreshed token's expiry: 2nd refresh fails transiently
  clock += 3595000
  await assert.rejects(() => session.getToken(), /transient_network/)
  assert.equal(calls, 2)

  // Retry after failure must NOT stay stuck on the rejected refreshInFlight promise
  assert.equal(await session.getToken(), 'access-3')
  assert.equal(calls, 3)

  // Advance clock past 3rd token's expiry: 4th sequential refresh succeeds
  clock += 3595000
  assert.equal(await session.getToken(), 'access-4')
  assert.equal(calls, 4)
  assert.equal(persisted[persisted.length - 1], 'refresh-4')
})

test('F-29: sign-out or account switch mid-refresh discards stale refresh via authGeneration', async () => {
  let clock = 100000
  let resolveFetch
  const persisted = []
  const session = createAuthSession({
    now: () => clock,
    persistToken: async (tok) => { persisted.push(tok) },
    clearToken: async () => {},
    refreshFetch: async () => new Promise((resolve) => { resolveFetch = resolve }),
  })

  session.setAuth({
    user: { id: USER_A },
    access_token: 'a-old',
    refresh_token: 'a-ref',
    expires_at: Math.floor((clock + 5000) / 1000),
  }, { pendingMfa: false, bumpGeneration: true })
  persisted.length = 0

  const inflight = session.getToken()
  // User A signs out and User B logs in while User A's refresh is still in flight.
  await session.signOut()
  session.setAuth({
    user: { id: USER_B },
    access_token: 'b-access',
    refresh_token: 'b-ref',
    expires_at: Math.floor((clock + 3600000) / 1000),
  }, { pendingMfa: false, bumpGeneration: true })

  resolveFetch({
    user: { id: USER_A },
    access_token: 'a-stale-new',
    refresh_token: 'a-stale-ref',
    expires_at: Math.floor((clock + 3600000) / 1000),
  })

  await assert.rejects(() => inflight, /session_superseded|Not signed in/)
  assert.equal(session.get().user_id, USER_B)
  assert.equal(await session.getToken(), 'b-access')
  assert.deepEqual(persisted, ['b-ref'], 'stale refresh token from User A is never persisted')
})

test('F-23: auto-upload preference is strictly per-user and ignores legacy unscoped key', () => {
  const storage = memoryStorage({ fn_auto_upload: 'true' })
  assert.equal(autoUploadStorageKey(null), null)
  assert.equal(autoUploadStorageKey(USER_A), `fn_auto_upload:${USER_A}`)
  assert.equal(readAutoUpload(storage, USER_A), false, 'legacy unscoped fn_auto_upload does not leak to User A')
  assert.equal(readAutoUpload(storage, null), false)

  writeAutoUpload(storage, USER_A, true)
  assert.equal(readAutoUpload(storage, USER_A), true)
  assert.equal(readAutoUpload(storage, USER_B), false, 'User A setting does not leak to User B')

  writeAutoUpload(storage, USER_B, false)
  assert.equal(readAutoUpload(storage, USER_A), true)
  assert.equal(readAutoUpload(storage, USER_B), false)
})
