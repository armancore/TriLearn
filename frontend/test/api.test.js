import { beforeEach, describe, expect, it, vi } from 'vitest'

const createAxiosClient = () => ({
  get: vi.fn(),
  post: vi.fn(),
  interceptors: {
    request: { use: vi.fn() },
    response: { use: vi.fn() }
  }
})

const createStorageMock = () => {
  const values = new Map()

  return {
    getItem: vi.fn((key) => values.get(key) ?? null),
    setItem: vi.fn((key, value) => {
      values.set(key, String(value))
    }),
    removeItem: vi.fn((key) => {
      values.delete(key)
    }),
    clear: vi.fn(() => {
      values.clear()
    })
  }
}

describe('api auth persistence', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    vi.resetModules()
    Object.defineProperty(window, 'localStorage', {
      value: createStorageMock(),
      configurable: true
    })
    window.sessionStorage.clear()
    window.localStorage.removeItem('trilearn.auth.user')
    window.localStorage.removeItem('trilearn.auth.session')
    window.localStorage.removeItem('trilearn.auth.refresh.cooldownUntil')
  })

  it('stores only a session hint while keeping the full user in memory', async () => {
    const apiClient = createAxiosClient()
    const refreshClient = createAxiosClient()
    const csrfClient = createAxiosClient()

    vi.doMock('axios', () => ({
      default: {
        create: vi.fn()
          .mockReturnValueOnce(apiClient)
          .mockReturnValueOnce(refreshClient)
          .mockReturnValueOnce(csrfClient)
      }
    }))

    const { getAuthState, setAuthState } = await import('../src/utils/api')

    setAuthState({
      user: {
        id: 'user-1',
        name: 'Taylor',
        role: 'STUDENT',
        email: 'student@example.com',
        phone: '9800000000',
        student: {
          rollNumber: '23-001',
          department: 'BCA',
          semester: 3,
          section: 'A'
        },
        mustChangePassword: false,
        profileCompleted: true
      }
    })

    expect(getAuthState().token).toBeNull()
    expect(getAuthState().user).toMatchObject({
      id: 'user-1',
      email: 'student@example.com',
      student: {
        rollNumber: '23-001',
        department: 'BCA',
        semester: 3,
        section: 'A'
      }
    })

    expect(window.localStorage.getItem('trilearn.auth.user')).toBeNull()
    expect(window.localStorage.getItem('trilearn.auth.session')).toBe('1')
  })

  it('keeps the shared sign-in when a refresh fails only for a temporary reason', async () => {
    const apiClient = createAxiosClient()
    const refreshClient = createAxiosClient()
    const csrfClient = createAxiosClient()
    csrfClient.get.mockResolvedValue({ data: { csrfToken: 'csrf-token-1' } })
    refreshClient.post
      .mockRejectedValueOnce(Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' }))
      .mockRejectedValueOnce(Object.assign(new Error('Server error'), { response: { status: 503 } }))
      .mockRejectedValueOnce(Object.assign(new Error('Unauthorized'), { response: { status: 401 } }))

    vi.doMock('axios', () => ({
      default: {
        create: vi.fn()
          .mockReturnValueOnce(apiClient)
          .mockReturnValueOnce(refreshClient)
          .mockReturnValueOnce(csrfClient)
      }
    }))

    const { getAuthState, refreshSession, setAuthState } = await import('../src/utils/api')
    setAuthState({ user: { id: 'user-7', role: 'ADMIN' } })

    // Signing out here would sign out every other tab through shared storage.
    await expect(refreshSession()).rejects.toThrow('Network Error')
    expect(getAuthState().user).toMatchObject({ id: 'user-7' })
    await expect(refreshSession()).rejects.toThrow('Server error')
    expect(getAuthState().user).toMatchObject({ id: 'user-7' })

    // A refused session does sign out.
    await expect(refreshSession()).rejects.toThrow('Unauthorized')
    expect(getAuthState().user).toBeNull()
  })

  it('hydrates the full user from the refresh response without an extra /auth/me request', async () => {
    const apiClient = createAxiosClient()
    const refreshClient = createAxiosClient()
    const csrfClient = createAxiosClient()

    csrfClient.get.mockResolvedValue({
      data: { csrfToken: 'csrf-token-1' }
    })

    refreshClient.post.mockResolvedValue({
      data: {
        user: {
          id: 'user-7',
          name: 'Jordan',
          role: 'ADMIN',
          email: 'admin@example.com',
          coordinator: {
            department: 'BCA'
          },
          mustChangePassword: false,
          profileCompleted: true
        }
      }
    })

    vi.doMock('axios', () => ({
      default: {
        create: vi.fn()
          .mockReturnValueOnce(apiClient)
          .mockReturnValueOnce(refreshClient)
          .mockReturnValueOnce(csrfClient)
      }
    }))

    const { getAuthState, refreshSession } = await import('../src/utils/api')

    const result = await refreshSession()

    expect(csrfClient.get).toHaveBeenCalledWith('/auth/csrf')
    expect(refreshClient.post).toHaveBeenCalledWith('/auth/refresh', undefined, {
      method: 'post',
      headers: {
        'X-CSRF-Token': 'csrf-token-1'
      }
    })
    expect(refreshClient.get).not.toHaveBeenCalled()
    expect(result.user).toMatchObject({
      id: 'user-7',
      email: 'admin@example.com',
      coordinator: { department: 'BCA' }
    })
    expect(getAuthState().user).toMatchObject({
      id: 'user-7',
      email: 'admin@example.com',
      coordinator: { department: 'BCA' }
    })
    expect(window.localStorage.getItem('trilearn.auth.user')).toBeNull()
    expect(window.localStorage.getItem('trilearn.auth.session')).toBe('1')
  })

  it('drops a refresh response that arrives after the user signed out', async () => {
    const apiClient = createAxiosClient()
    const refreshClient = createAxiosClient()
    const csrfClient = createAxiosClient()
    csrfClient.get.mockResolvedValue({ data: { csrfToken: 'csrf-token-1' } })

    let resolveRefresh
    refreshClient.post.mockImplementation(() => new Promise((resolve) => { resolveRefresh = resolve }))

    vi.doMock('axios', () => ({
      default: {
        create: vi.fn()
          .mockReturnValueOnce(apiClient)
          .mockReturnValueOnce(refreshClient)
          .mockReturnValueOnce(csrfClient)
      }
    }))

    const { getAuthState, refreshSession, setAuthState } = await import('../src/utils/api')
    setAuthState({ user: { id: 'user-7', role: 'ADMIN' } })

    const pending = refreshSession()
    await vi.waitFor(() => expect(refreshClient.post).toHaveBeenCalled())

    setAuthState({ token: null, user: null })
    resolveRefresh({ data: { user: { id: 'user-7', role: 'ADMIN' } } })

    await expect(pending).rejects.toThrow(/Signed out/)
    expect(getAuthState().user).toBeNull()
  })

  it('drops replies and retries for a request sent under an account that is no longer signed in', async () => {
    const apiClient = createAxiosClient()
    const refreshClient = createAxiosClient()
    const csrfClient = createAxiosClient()
    csrfClient.get.mockResolvedValue({ data: { csrfToken: 'csrf-token-1' } })

    vi.doMock('axios', () => ({
      default: {
        create: vi.fn()
          .mockReturnValueOnce(apiClient)
          .mockReturnValueOnce(refreshClient)
          .mockReturnValueOnce(csrfClient)
      }
    }))

    const { setAuthState } = await import('../src/utils/api')
    const stamp = apiClient.interceptors.request.use.mock.calls[0][0]
    const [onResponse, onError] = apiClient.interceptors.response.use.mock.calls[0]

    setAuthState({ user: { id: 'account-a', role: 'STUDENT' } })
    const sentAsA = await stamp({ method: 'get', url: '/marks/my', headers: {} })
    const writeAsA = await stamp({ method: 'post', url: '/tickets', headers: {} })

    // Still account A: the reply is delivered.
    await expect(Promise.resolve(onResponse({ config: sentAsA, data: { ok: true } }))).resolves.toMatchObject({ data: { ok: true } })

    // Account B signs in before the replies and retries arrive.
    setAuthState({ token: null, user: null })
    setAuthState({ user: { id: 'account-b', role: 'STUDENT' } })

    await expect(onResponse({ config: sentAsA, data: { marks: ['for A'] } })).rejects.toMatchObject({ reason: 'ACCOUNT_CHANGED' })
    await expect(onError({ config: writeAsA, response: { status: 401 } })).rejects.toMatchObject({ reason: 'ACCOUNT_CHANGED' })
    await expect(onError({ config: writeAsA, code: 'ERR_NETWORK' })).rejects.toMatchObject({ reason: 'ACCOUNT_CHANGED' })
  })

  it('never sends a write when the account changes while its CSRF token is being fetched', async () => {
    const apiClient = createAxiosClient()
    const refreshClient = createAxiosClient()
    const csrfClient = createAxiosClient()
    let releaseCsrf
    csrfClient.get.mockReturnValue(new Promise((resolve) => {
      releaseCsrf = () => resolve({ data: { csrfToken: 'csrf-token-1' } })
    }))

    vi.doMock('axios', () => ({
      default: {
        create: vi.fn()
          .mockReturnValueOnce(apiClient)
          .mockReturnValueOnce(refreshClient)
          .mockReturnValueOnce(csrfClient)
      }
    }))

    const { setAuthState } = await import('../src/utils/api')
    const prepare = apiClient.interceptors.request.use.mock.calls[0][0]

    setAuthState({ user: { id: 'account-a', role: 'STUDENT' } })
    const pending = prepare({ method: 'post', url: '/tickets', headers: {} })

    // Account B signs in while the CSRF token for A's write is still loading.
    setAuthState({ token: null, user: null })
    setAuthState({ user: { id: 'account-b', role: 'STUDENT' } })
    releaseCsrf()

    // The interceptor rejects, so axios never hands the write to the network.
    await expect(pending).rejects.toMatchObject({ reason: 'ACCOUNT_CHANGED' })
  })

  const loadWithPendingRefresh = async () => {
    const apiClient = createAxiosClient()
    const refreshClient = createAxiosClient()
    const csrfClient = createAxiosClient()
    csrfClient.get.mockResolvedValue({ data: { csrfToken: 'csrf-token-1' } })
    let resolveRefresh
    refreshClient.post.mockImplementation(() => new Promise((resolve) => { resolveRefresh = resolve }))
    vi.doMock('axios', () => ({
      default: {
        create: vi.fn()
          .mockReturnValueOnce(apiClient)
          .mockReturnValueOnce(refreshClient)
          .mockReturnValueOnce(csrfClient)
      }
    }))
    const api = await import('../src/utils/api')
    return { api, refreshClient, resolve: (data) => resolveRefresh({ data }) }
  }

  it('drops a restoring refresh when another tab signs out before it answers', async () => {
    // A reloaded tab: no signed-in state yet, only the shared account marker.
    window.localStorage.setItem('trilearn.auth.session', '1')
    window.localStorage.setItem('trilearn.auth.account', 'user-7')
    const { api, refreshClient, resolve } = await loadWithPendingRefresh()

    const pending = api.refreshSession()
    await vi.waitFor(() => expect(refreshClient.post).toHaveBeenCalled())

    window.localStorage.setItem('trilearn.auth.account', '')
    window.dispatchEvent(new StorageEvent('storage', { key: 'trilearn.auth.account', oldValue: 'user-7', newValue: '' }))
    resolve({ user: { id: 'user-7', role: 'ADMIN' } })

    await expect(pending).rejects.toMatchObject({ code: 'SIGNED_OUT' })
    expect(api.getAuthState().user).toBeNull()
  })

  it('drops a restoring refresh when the shared marker was cleared without an event', async () => {
    window.localStorage.setItem('trilearn.auth.account', 'user-7')
    const { api, refreshClient, resolve } = await loadWithPendingRefresh()

    const pending = api.refreshSession()
    await vi.waitFor(() => expect(refreshClient.post).toHaveBeenCalled())
    window.localStorage.removeItem('trilearn.auth.account')
    resolve({ user: { id: 'user-7', role: 'ADMIN' } })

    await expect(pending).rejects.toMatchObject({ code: 'SIGNED_OUT' })
    expect(api.getAuthState().user).toBeNull()
  })

  it('does not take a refresh reply after another account signed in, nor sign the other tab out', async () => {
    window.localStorage.setItem('trilearn.auth.account', 'user-7')
    const { api, refreshClient, resolve } = await loadWithPendingRefresh()

    const pending = api.refreshSession()
    await vi.waitFor(() => expect(refreshClient.post).toHaveBeenCalled())
    window.localStorage.setItem('trilearn.auth.account', 'user-8')
    resolve({ user: { id: 'user-7', role: 'ADMIN' } })

    await expect(pending).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' })
    expect(api.getAuthState().user).toBeNull()
    expect(window.localStorage.getItem('trilearn.auth.account')).toBe('user-8')
  })

  it('drops a reply when another tab has signed in to a different account', async () => {
    const apiClient = createAxiosClient()
    const refreshClient = createAxiosClient()
    const csrfClient = createAxiosClient()
    csrfClient.get.mockResolvedValue({ data: { csrfToken: 'csrf-token-1' } })

    vi.doMock('axios', () => ({
      default: {
        create: vi.fn()
          .mockReturnValueOnce(apiClient)
          .mockReturnValueOnce(refreshClient)
          .mockReturnValueOnce(csrfClient)
      }
    }))

    const { setAuthState } = await import('../src/utils/api')
    const stamp = apiClient.interceptors.request.use.mock.calls[0][0]
    const [onResponse] = apiClient.interceptors.response.use.mock.calls[0]

    setAuthState({ user: { id: 'account-a', role: 'STUDENT' } })
    const sent = await stamp({ method: 'get', url: '/marks/my', headers: {} })

    window.localStorage.setItem('trilearn.auth.account', 'account-b')

    await expect(onResponse({ config: sent, data: {} })).rejects.toMatchObject({ reason: 'ACCOUNT_CHANGED' })
  })

  it('logs only sanitized axios metadata in response interceptor errors', async () => {
    const apiClient = createAxiosClient()
    const refreshClient = createAxiosClient()
    const csrfClient = createAxiosClient()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    vi.doMock('axios', () => ({
      default: {
        create: vi.fn()
          .mockReturnValueOnce(apiClient)
          .mockReturnValueOnce(refreshClient)
          .mockReturnValueOnce(csrfClient)
      }
    }))

    await import('../src/utils/api')

    const interceptorReject = apiClient.interceptors.response.use.mock.calls[0][1]
    const error = {
      message: 'Request failed',
      config: {
        url: '/auth/login',
        method: 'post',
        headers: {
          Authorization: 'Bearer secret-token'
        },
        data: {
          password: 'super-secret'
        }
      },
      response: {
        status: 401
      }
    }

    await expect(interceptorReject(error)).rejects.toBe(error)
    expect(errorSpy).toHaveBeenCalled()
    expect(errorSpy.mock.calls[0][0]).toBe('API Error:')
    expect(JSON.parse(errorSpy.mock.calls[0][1])).toEqual({
      message: 'Request failed',
      status: 401,
      url: '/auth/login',
      method: 'post'
    })
    expect(String(errorSpy.mock.calls[0][1])).not.toContain('secret-token')
    expect(String(errorSpy.mock.calls[0][1])).not.toContain('super-secret')
  })

  it('does not log canceled requests in response interceptor errors', async () => {
    const apiClient = createAxiosClient()
    const refreshClient = createAxiosClient()
    const csrfClient = createAxiosClient()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    vi.doMock('axios', () => ({
      default: {
        create: vi.fn()
          .mockReturnValueOnce(apiClient)
          .mockReturnValueOnce(refreshClient)
          .mockReturnValueOnce(csrfClient)
      }
    }))

    await import('../src/utils/api')

    const interceptorReject = apiClient.interceptors.response.use.mock.calls[0][1]
    const canceledError = {
      message: 'canceled',
      code: 'ERR_CANCELED',
      name: 'CanceledError',
      config: {
        url: '/notifications',
        method: 'get'
      }
    }

    await expect(interceptorReject(canceledError)).rejects.toBe(canceledError)
    expect(errorSpy).not.toHaveBeenCalled()
  })

  it('does not log protected-route 401 errors when there is no session hint', async () => {
    const apiClient = createAxiosClient()
    const refreshClient = createAxiosClient()
    const csrfClient = createAxiosClient()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    vi.doMock('axios', () => ({
      default: {
        create: vi.fn()
          .mockReturnValueOnce(apiClient)
          .mockReturnValueOnce(refreshClient)
          .mockReturnValueOnce(csrfClient)
      }
    }))

    const { setAuthState } = await import('../src/utils/api')
    setAuthState({ token: null, user: null })

    const interceptorReject = apiClient.interceptors.response.use.mock.calls[0][1]
    const unauthorizedError = {
      message: 'Request failed with status code 401',
      config: {
        url: '/notifications',
        method: 'get'
      },
      response: {
        status: 401
      }
    }

    await expect(interceptorReject(unauthorizedError)).rejects.toBe(unauthorizedError)
    expect(errorSpy).not.toHaveBeenCalled()
  })

  it('does not attach bearer tokens to protected browser requests', async () => {
    const apiClient = createAxiosClient()
    const refreshClient = createAxiosClient()
    const csrfClient = createAxiosClient()

    vi.doMock('axios', () => ({
      default: {
        create: vi.fn()
          .mockReturnValueOnce(apiClient)
          .mockReturnValueOnce(refreshClient)
          .mockReturnValueOnce(csrfClient)
      }
    }))

    const { setAuthState } = await import('../src/utils/api')
    setAuthState({
      user: {
        name: 'Jordan',
        role: 'STUDENT',
        mustChangePassword: false,
        profileCompleted: true
      }
    })

    const interceptorResolve = apiClient.interceptors.request.use.mock.calls[0][0]
    const requestConfig = {
      url: '/subjects',
      method: 'get',
      headers: {}
    }

    await expect(interceptorResolve(requestConfig)).resolves.toBe(requestConfig)
    expect(requestConfig.headers.Authorization).toBeUndefined()
    expect(refreshClient.post).not.toHaveBeenCalled()
  })

  it('uses one refresh lock key for every tab, whatever its session scope', async () => {
    const loadLockKey = async () => {
      vi.resetModules()
      vi.doMock('axios', () => ({
        default: { create: vi.fn(() => createAxiosClient()) }
      }))
      const { REFRESH_LOCK_STORAGE_KEY } = await import('../src/utils/api')
      return REFRESH_LOCK_STORAGE_KEY
    }

    window.sessionStorage.setItem('trilearn.auth.refresh.scope', 'tab-a')
    const tabAKey = await loadLockKey()
    window.sessionStorage.setItem('trilearn.auth.refresh.scope', 'tab-b')
    const tabBKey = await loadLockKey()

    expect(tabAKey).toBe(tabBKey)
    expect(tabAKey).not.toContain('tab-a')
  })
})
