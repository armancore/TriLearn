const LEGACY_AUTH_USER_STORAGE_KEY = 'trilearn.auth.user'
const AUTH_SESSION_HINT_STORAGE_KEY = 'trilearn.auth.session'
// Holds the id of the account signed in on this browser ('' when signed out).
// Tabs share the session cookies, so a sign-in or sign-out in one tab changes
// the account for every tab; the storage event tells the others.
const AUTH_ACCOUNT_STORAGE_KEY = 'trilearn.auth.account'

const clearLegacyStoredUser = () => {
  if (typeof window === 'undefined') {
    return
  }

  try {
    window.localStorage.removeItem(LEGACY_AUTH_USER_STORAGE_KEY)
  } catch {
    // Ignore storage failures so auth remains functional in restricted environments.
  }
}

clearLegacyStoredUser()

const readStoredSessionHint = () => {
  if (typeof window === 'undefined') {
    return false
  }

  try {
    return window.localStorage.getItem(AUTH_SESSION_HINT_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

const writeStoredSessionHint = (hasSession) => {
  if (typeof window === 'undefined') {
    return
  }

  try {
    if (hasSession) {
      window.localStorage.setItem(AUTH_SESSION_HINT_STORAGE_KEY, '1')
    } else {
      window.localStorage.removeItem(AUTH_SESSION_HINT_STORAGE_KEY)
    }
  } catch {
    // Ignore storage failures so auth remains functional in restricted environments.
  }
}

const writeStoredAccount = (accountId) => {
  if (typeof window === 'undefined') {
    return
  }

  try {
    if (window.localStorage.getItem(AUTH_ACCOUNT_STORAGE_KEY) !== accountId) {
      window.localStorage.setItem(AUTH_ACCOUNT_STORAGE_KEY, accountId)
    }
  } catch {
    // Ignore storage failures so auth remains functional in restricted environments.
  }
}

let hasStoredSessionHint = readStoredSessionHint()

let authState = {
  token: null,
  user: null
}

const authSubscribers = new Set()

// Bumped on every sign-out. A refresh that started before a sign-out must not
// restore the signed-out session when its response arrives late.
let signOutGeneration = 0

export const getSignOutGeneration = () => signOutGeneration

// A sign-out in another tab ends the shared cookie session even when this tab
// holds no signed-in state yet (it is still restoring its session on load),
// so it counts here too and a refresh already in flight is dropped.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === null || (event.key === AUTH_ACCOUNT_STORAGE_KEY && !event.newValue)) {
      signOutGeneration += 1
    }
  })
}

/** The account last signed in by any tab of this browser ('' when none). */
export const readStoredAccount = () => {
  if (typeof window === 'undefined') {
    return ''
  }

  try {
    return window.localStorage.getItem(AUTH_ACCOUNT_STORAGE_KEY) || ''
  } catch {
    return ''
  }
}

const notifyAuthSubscribers = () => {
  const snapshot = { ...authState }
  authSubscribers.forEach((listener) => listener(snapshot))
}

export const getAuthState = () => ({ ...authState })

export const subscribeToAuthState = (listener) => {
  authSubscribers.add(listener)
  return () => {
    authSubscribers.delete(listener)
  }
}

export const hasSessionHint = () => {
  return Boolean(authState.token || authState.user || hasStoredSessionHint)
}

export const setAuthState = ({ token = null, user = null } = {}) => {
  if (!token && !user && (authState.token || authState.user)) {
    signOutGeneration += 1
  }

  authState = { token, user }
  hasStoredSessionHint = Boolean(token || user)
  writeStoredSessionHint(hasStoredSessionHint)
  if (user?.id || !(token || user)) {
    writeStoredAccount(user?.id ? String(user.id) : '')
  }
  notifyAuthSubscribers()
}

/**
 * Calls `listener(accountId)` when another tab signs in to a different account
 * ('' when it signs out). Changes made by this tab are not reported.
 */
export const subscribeToAccountChanges = (listener) => {
  if (typeof window === 'undefined') {
    return () => {}
  }

  const handleStorage = (event) => {
    if (event.key !== AUTH_ACCOUNT_STORAGE_KEY && event.key !== null) {
      return
    }

    let accountId = event.newValue
    if (event.key === null) {
      // localStorage.clear() in another tab
      accountId = ''
    }
    accountId = accountId || ''

    const currentAccountId = authState.user?.id ? String(authState.user.id) : ''
    if (accountId === currentAccountId) {
      return
    }

    listener(accountId)
  }

  window.addEventListener('storage', handleStorage)
  return () => window.removeEventListener('storage', handleStorage)
}

export const clearAuthState = () => {
  setAuthState({ token: null, user: null })
}
