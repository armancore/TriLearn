import { act, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { AuthProvider, useAuth } from '../src/context/AuthContext'

const getAuthStateMock = vi.fn()
const setAuthStateMock = vi.fn()
const refreshSessionMock = vi.fn()
const hasSessionHintMock = vi.fn()
const subscribeToAuthStateMock = vi.fn(() => () => {})
const registerUnauthorizedHandlerMock = vi.fn(() => () => {})
const apiPostMock = vi.fn()
let accountChangeListener = null

vi.mock('../src/utils/api', () => ({
  default: {
    post: (...args) => apiPostMock(...args)
  },
  getAuthState: () => getAuthStateMock(),
  hasSessionHint: () => hasSessionHintMock(),
  refreshSession: (...args) => refreshSessionMock(...args),
  registerUnauthorizedHandler: (...args) => registerUnauthorizedHandlerMock(...args),
  setAuthState: (...args) => setAuthStateMock(...args),
  subscribeToAuthState: (...args) => subscribeToAuthStateMock(...args),
  subscribeToAccountChanges: (listener) => {
    accountChangeListener = listener
    return () => { accountChangeListener = null }
  }
}))

const Consumer = () => {
  const { user, loading, login, logout, updateUser } = useAuth()

  return (
    <div>
      <span data-testid="loading">{String(loading)}</span>
      <span data-testid="name">{user?.name || 'anonymous'}</span>
      <button type="button" onClick={() => login({ name: 'Taylor', role: 'ADMIN' }, 'token-1')}>Login</button>
      <button type="button" onClick={() => logout()}>Logout</button>
      <button type="button" onClick={() => updateUser({ name: 'Jordan', role: 'ADMIN' })}>Update</button>
    </div>
  )
}

describe('AuthContext', () => {
  beforeEach(() => {
    getAuthStateMock.mockReturnValue({ user: null, token: null })
    hasSessionHintMock.mockReset()
    hasSessionHintMock.mockReturnValue(false)
    refreshSessionMock.mockReset()
    refreshSessionMock.mockResolvedValue({ token: 'fresh-token', user: { name: 'Refreshed', role: 'ADMIN' } })
    setAuthStateMock.mockReset()
    apiPostMock.mockReset()
    apiPostMock.mockResolvedValue({ data: { message: 'Logged out successfully', code: 'SIGNED_OUT' } })
    subscribeToAuthStateMock.mockImplementation((listener) => {
      listener({ user: getAuthStateMock().user, token: getAuthStateMock().token })
      return () => {}
    })
  })

  it('hydrates cached users without showing the loading state', async () => {
    getAuthStateMock.mockReturnValue({ user: { name: 'Cached', role: 'ADMIN' }, token: null })

    render(
      <MemoryRouter>
        <AuthProvider>
          <Consumer />
        </AuthProvider>
      </MemoryRouter>
    )

    expect(screen.getByTestId('loading')).toHaveTextContent('true')
    expect(screen.getByTestId('name')).toHaveTextContent('Cached')
    await waitFor(() => {
      expect(refreshSessionMock).toHaveBeenCalled()
      expect(screen.getByTestId('loading')).toHaveTextContent('false')
    })
  })

  it('skips refresh and signs only this tab out on non-login public auth routes', async () => {
    getAuthStateMock
      .mockReturnValueOnce({ user: { name: 'Cached', role: 'ADMIN' }, token: null })
      .mockReturnValue({ user: { name: 'Cached', role: 'ADMIN' }, token: null })

    render(
      <MemoryRouter initialEntries={['/forgot-password']}>
        <AuthProvider>
          <Consumer />
        </AuthProvider>
      </MemoryRouter>
    )

    await waitFor(() => {
      expect(refreshSessionMock).not.toHaveBeenCalled()
      expect(screen.getByTestId('name')).toHaveTextContent('anonymous')
      expect(screen.getByTestId('loading')).toHaveTextContent('false')
    })
    // The shared session, which other tabs may be using, is left alone.
    expect(setAuthStateMock).not.toHaveBeenCalled()
  })

  it('opening the intake page leaves other tabs signed in', async () => {
    getAuthStateMock.mockReturnValue({ user: { name: 'Cached', role: 'ADMIN' }, token: null })

    render(
      <MemoryRouter initialEntries={['/student-intake']}>
        <AuthProvider>
          <Consumer />
        </AuthProvider>
      </MemoryRouter>
    )

    await waitFor(() => {
      expect(screen.getByTestId('loading')).toHaveTextContent('false')
    })
  })

  it('uses setAuthState for login and user updates', async () => {
    render(
      <MemoryRouter>
        <AuthProvider>
          <Consumer />
        </AuthProvider>
      </MemoryRouter>
    )

    await act(async () => {
      screen.getByRole('button', { name: 'Login' }).click()
      screen.getByRole('button', { name: 'Update' }).click()
    })

    expect(setAuthStateMock).toHaveBeenCalledWith({ user: { name: 'Taylor', role: 'ADMIN' } })
    expect(setAuthStateMock).toHaveBeenCalledWith({ user: { name: 'Jordan', role: 'ADMIN' }, token: null })
  })

  it('logs out through the shared API client', async () => {
    render(
      <MemoryRouter>
        <AuthProvider>
          <Consumer />
        </AuthProvider>
      </MemoryRouter>
    )

    await act(async () => {
      screen.getByRole('button', { name: 'Logout' }).click()
    })

    expect(apiPostMock).toHaveBeenCalledWith('/auth/logout')
    expect(setAuthStateMock).toHaveBeenCalledWith({ token: null, user: null })
  })

  it.each([
    ['the request fails', () => apiPostMock.mockRejectedValueOnce(new Error('503'))],
    ['a success comes from something other than the logout handler', () => apiPostMock.mockResolvedValueOnce({ data: '<html>ok</html>' })]
  ])('tells the user the logout is unconfirmed when %s', async (_label, arrange) => {
    arrange()
    const LoginProbe = () => <span data-testid="notice">{useLocation().state?.logoutNotice || ''}</span>

    render(
      <MemoryRouter initialEntries={['/dashboard']}>
        <AuthProvider>
          <Routes>
            <Route path="/dashboard" element={<Consumer />} />
            <Route path="/login" element={<LoginProbe />} />
          </Routes>
        </AuthProvider>
      </MemoryRouter>
    )

    await act(async () => {
      screen.getByRole('button', { name: 'Logout' }).click()
    })

    await waitFor(() => {
      expect(screen.getByTestId('notice')).toHaveTextContent('did not confirm')
    })
    expect(setAuthStateMock).toHaveBeenCalledWith({ token: null, user: null })
  })

  it('signs this tab out when another tab signs out', async () => {
    const LoginProbe = () => <span data-testid="login-page">login</span>

    render(
      <MemoryRouter initialEntries={['/dashboard']}>
        <AuthProvider>
          <Routes>
            <Route path="/dashboard" element={<Consumer />} />
            <Route path="/login" element={<LoginProbe />} />
          </Routes>
        </AuthProvider>
      </MemoryRouter>
    )

    await act(async () => {
      accountChangeListener('')
    })

    expect(setAuthStateMock).toHaveBeenCalledWith({ token: null, user: null })
    expect(screen.getByTestId('login-page')).toBeInTheDocument()
  })
})
