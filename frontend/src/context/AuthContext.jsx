import { createContext, useContext, useState, useEffect } from 'react'
import { useLocation, useNavigate } from 'react-router'
import {
  getAuthState,
  hasSessionHint,
  refreshSession,
  isSessionRejectedError,
  registerUnauthorizedHandler,
  setAuthState,
  subscribeToAccountChanges,
  subscribeToAuthState
} from '../utils/api'
import { requestSignOut } from '../utils/signOut'

const AuthContext = createContext()
const PUBLIC_AUTH_ROUTES = new Set(['/login', '/forgot-password', '/reset-password', '/student-intake', '/student-intake/confirm', '/verify-email'])
const clearClientSession = () => {
  setAuthState({ token: null, user: null })
}

export const AuthProvider = ({ children }) => {
  const navigate = useNavigate()
  const location = useLocation()
  const [user, setUser] = useState(getAuthState().user)
  const [token, setToken] = useState(getAuthState().token)
  const [loading, setLoading] = useState(true)
  const isPublicAuthRoute = PUBLIC_AUTH_ROUTES.has(location.pathname)
  const isLoginRoute = location.pathname === '/login'

  useEffect(() => {
    let isMounted = true
    const currentAuthState = getAuthState()
    const unsubscribe = subscribeToAuthState((nextState) => {
      if (!isMounted) {
        return
      }

      setToken(nextState.token)
      setUser(nextState.user)
    })
    const unregisterUnauthorizedHandler = registerUnauthorizedHandler(() => {
      navigate('/login', { replace: true })
    })

    if (isPublicAuthRoute) {
      if (isLoginRoute && !currentAuthState.token && hasSessionHint()) {
        refreshSession()
          .catch((error) => {
            if (isSessionRejectedError(error)) {
              clearClientSession()
            }
          })
          .finally(() => {
            if (isMounted) {
              setLoading(false)
            }
          })

        return () => {
          isMounted = false
          unsubscribe()
          unregisterUnauthorizedHandler()
        }
      }

      // Public auth pages should not silently refresh in the background.
      // With a cached user and no live access token, this tab treats itself as
      // signed out so it does not bounce into protected screens. The shared
      // session is left alone: it may be a valid cookie session that other
      // tabs are using.
      if (!currentAuthState.token && currentAuthState.user) {
        setUser(null)
        setToken(null)
      }

      setLoading(false)
      return () => {
        isMounted = false
        unsubscribe()
        unregisterUnauthorizedHandler()
      }
    }

    if (currentAuthState.token) {
      setLoading(false)
      return () => {
        isMounted = false
        unsubscribe()
        unregisterUnauthorizedHandler()
      }
    }

    if (!currentAuthState.token && !currentAuthState.user && !hasSessionHint()) {
      setLoading(false)
      return () => {
        isMounted = false
        unsubscribe()
        unregisterUnauthorizedHandler()
      }
    }

    refreshSession()
      .catch((error) => {
        // Only a refused session signs out; a temporary failure keeps the
        // shared signed-in state so other tabs are not signed out with it.
        if (isSessionRejectedError(error)) {
          clearClientSession()
        }
      })
      .finally(() => {
        if (isMounted) {
          setLoading(false)
        }
      })

    return () => {
      isMounted = false
      unsubscribe()
      unregisterUnauthorizedHandler()
    }
  }, [isLoginRoute, isPublicAuthRoute, navigate])

  // Keep every open tab on the same account as the session cookies.
  useEffect(() => subscribeToAccountChanges((accountId) => {
    if (!accountId) {
      clearClientSession()
      navigate('/login', { replace: true })
      return
    }

    // Another tab signed in to a different account. Reload so no data cached
    // for the previous account stays on screen.
    window.location.reload()
  }), [navigate])

  const login = (userData) => {
    setAuthState({ user: userData })
  }

  const logout = async ({ skipRequest = false } = {}) => {
    clearClientSession()
    navigate('/login', { replace: true })

    if (skipRequest) {
      return { ok: true }
    }

    try {
      await requestSignOut()
      return { ok: true }
    } catch {
      // The local session is already gone, but the server could not confirm it
      // revoked the session. Tell the user instead of reporting a clean sign-out.
      // The refresh cookie can stay valid for days, so do not suggest it
      // expires soon: the login page offers a retry until the server confirms.
      const logoutNotice = 'Sign-out is not finished. This device no longer shows your account, but the server did not confirm it ended your session, so this browser could still sign back in. Try again before leaving a shared computer.'
      navigate('/login', { replace: true, state: { logoutNotice, logoutPending: true } })
      return { ok: false, logoutNotice }
    }
  }

  const updateUser = (userData) => {
    setAuthState({ user: userData, token })
  }

  return (
    <AuthContext.Provider value={{ user, token, login, logout, updateUser, loading }}>
      {children}
    </AuthContext.Provider>
  )
}

export const useAuth = () => useContext(AuthContext)
