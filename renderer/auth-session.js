// Serialized auth session manager, MFA token-persistence gate, and per-user
// preference storage keys (shared between renderer and Node unit tests).
(function initFnAuthSession(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory()
  } else {
    root.FnAuthSession = factory()
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildFnAuthSession() {
  'use strict'

  const AUTO_UPLOAD_PREFIX = 'fn_auto_upload:'

  function normalizeUserId(userId) {
    return typeof userId === 'string' && userId.trim() ? userId.trim().toLowerCase() : null
  }

  // Strictly user-scoped key. Never reads legacy unscoped 'fn_auto_upload'.
  function autoUploadStorageKey(userId) {
    const id = normalizeUserId(userId)
    return id ? `${AUTO_UPLOAD_PREFIX}${id}` : null
  }

  function readAutoUpload(storage, userId) {
    const key = autoUploadStorageKey(userId)
    if (!key || !storage) return false
    try {
      return storage.getItem(key) === 'true'
    } catch {
      return false
    }
  }

  function writeAutoUpload(storage, userId, enabled) {
    const key = autoUploadStorageKey(userId)
    if (!key || !storage) return false
    try {
      storage.setItem(key, String(Boolean(enabled)))
      return true
    } catch {
      return false
    }
  }

  function createAuthSession({
    refreshFetch,
    persistToken,
    clearToken,
    now = () => Date.now(),
    refreshMarginMs = 60000,
    onAuthenticated = null,
  }) {
    let auth = null
    let authGeneration = 0
    let refreshInFlight = null

    function buildSession(data, { pendingMfa = false } = {}) {
      return {
        user_id: data.user?.id || auth?.user_id || null,
        access_token: data.access_token,
        refresh_token: data.refresh_token,
        expires_at: data.expires_at ? data.expires_at * 1000 : now() + (data.expires_in || 3600) * 1000,
        email: (data.user && data.user.email) || (auth && auth.email) || '',
        mfaVerified: !pendingMfa,
      }
    }

    // Store a newly signed-in or upgraded session in memory without persisting auth.bin
    // while MFA verification is still pending (prevents AAL1 token persistence bypass).
    function setAuth(data, { pendingMfa = false, bumpGeneration = false } = {}) {
      if (bumpGeneration) {
        authGeneration += 1
        refreshInFlight = null
      }
      auth = buildSession(data, { pendingMfa })
      if (!pendingMfa) {
        if (persistToken && auth.refresh_token) void persistToken(auth.refresh_token)
        if (onAuthenticated) onAuthenticated(auth)
      }
      return auth
    }

    // Called ONLY once checkMfaGate confirms gate === 'none'.
    async function completeMfa() {
      if (!auth) return null
      auth.mfaVerified = true
      if (persistToken && auth.refresh_token) await persistToken(auth.refresh_token)
      if (onAuthenticated) onAuthenticated(auth)
      return auth
    }

    async function refresh(refreshToken, { pendingMfa = false, expectedUserId = null, bumpGeneration = false } = {}) {
      if (bumpGeneration) {
        authGeneration += 1
        refreshInFlight = null
      }
      const gen = authGeneration
      const data = await refreshFetch(refreshToken)
      if (gen !== authGeneration) {
        throw new Error('session_superseded')
      }
      const returnedUser = data && data.user && data.user.id ? String(data.user.id).toLowerCase() : null
      if (expectedUserId && returnedUser && returnedUser !== String(expectedUserId).toLowerCase()) {
        throw new Error('session_superseded')
      }
      return setAuth(data, { pendingMfa, bumpGeneration: false })
    }

    async function getToken() {
      if (!auth) throw new Error('Not signed in')
      if (!auth.mfaVerified) throw new Error('mfa_required')
      if (now() > auth.expires_at - refreshMarginMs) {
        const gen = authGeneration
        if (!refreshInFlight) {
          const tokenToUse = auth.refresh_token
          const expectedUserId = auth.user_id
          const promise = refresh(tokenToUse, { pendingMfa: false, expectedUserId, bumpGeneration: false })
            .finally(() => {
              if (refreshInFlight === promise) refreshInFlight = null
            })
          refreshInFlight = promise
        }
        await refreshInFlight
        if (!auth || !auth.mfaVerified || gen !== authGeneration) {
          throw new Error('Not signed in')
        }
      }
      return auth.access_token
    }

    async function signOut() {
      authGeneration += 1
      refreshInFlight = null
      auth = null
      if (clearToken) await clearToken()
    }

    return {
      get: () => auth,
      generation: () => authGeneration,
      isAuthenticated: () => Boolean(auth && auth.mfaVerified),
      setAuth,
      completeMfa,
      refresh,
      getToken,
      signOut,
    }
  }

  return {
    AUTO_UPLOAD_PREFIX,
    autoUploadStorageKey,
    readAutoUpload,
    writeAutoUpload,
    createAuthSession,
  }
})
