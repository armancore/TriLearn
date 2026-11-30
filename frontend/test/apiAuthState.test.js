import { afterEach, describe, expect, it, vi } from 'vitest'
import { setAuthState, subscribeToAccountChanges } from '../src/utils/apiAuthState'

const ACCOUNT_KEY = 'trilearn.auth.account'

const fireStorage = (key, newValue) => {
  window.dispatchEvent(new StorageEvent('storage', { key, newValue }))
}

describe('cross-tab account sync', () => {
  afterEach(() => {
    setAuthState({ token: null, user: null })
  })

  it('records the signed-in account and clears it on sign-out', () => {
    setAuthState({ token: 'access', user: { id: 'user-1' } })
    expect(window.localStorage.getItem(ACCOUNT_KEY)).toBe('user-1')

    setAuthState({ token: null, user: null })
    expect(window.localStorage.getItem(ACCOUNT_KEY)).toBe('')
  })

  it('reports another tab signing out or switching account, but not the same account', () => {
    setAuthState({ token: 'access', user: { id: 'user-1' } })
    const listener = vi.fn()
    const unsubscribe = subscribeToAccountChanges(listener)

    fireStorage(ACCOUNT_KEY, 'user-1')
    fireStorage('unrelated', 'x')
    expect(listener).not.toHaveBeenCalled()

    fireStorage(ACCOUNT_KEY, 'user-2')
    expect(listener).toHaveBeenLastCalledWith('user-2')

    fireStorage(ACCOUNT_KEY, null)
    expect(listener).toHaveBeenLastCalledWith('')

    unsubscribe()
    fireStorage(ACCOUNT_KEY, 'user-3')
    expect(listener).toHaveBeenCalledTimes(2)
  })
})
