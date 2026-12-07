import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import { endSession, rememberPendingSignOut, retryPendingSignOuts, sendPendingSignOut } from '@/src/services/pendingSignOut';

const mockStore = new Map<string, string>();
let mockFailWrites = false;
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async (key: string) => mockStore.get(key) ?? null),
  setItemAsync: jest.fn(async (key: string, value: string) => {
    if (mockFailWrites) throw new Error('keychain unavailable');
    mockStore.set(key, value);
  }),
  deleteItemAsync: jest.fn(async (key: string) => { mockStore.delete(key); }),
}));

const signedOut = { message: 'Logged out successfully', code: 'SIGNED_OUT' };
const mockLogout = jest.fn(async (_access: string | null, _refresh: string | null, _push: string | null): Promise<unknown> => signedOut);
jest.mock('@/src/services/auth.service', () => ({
  logout: (access: string | null, refresh: string | null, push: string | null) => mockLogout(access, refresh, push),
}));

const networkError = Object.assign(new Error('Network Error'), { isAxiosError: true });
const statusError = (status: number, data: unknown = {}) => Object.assign(new Error(`HTTP ${status}`), { isAxiosError: true, response: { status, data } });
const invalidTokenError = statusError(400, { message: 'Invalid refresh token', code: 'INVALID_REFRESH_TOKEN' });
const storedTokens = () => (JSON.parse(mockStore.get('trilearn-pending-signouts-index') ?? '[]') as string[])
  .map((id) => (JSON.parse(mockStore.get(`trilearn-pending-signout.${id}`) ?? '{}') as { refreshToken?: string }).refreshToken);

describe('pending sign-outs', () => {
  beforeEach(() => {
    mockStore.clear();
    mockFailWrites = false;
    mockLogout.mockReset();
    mockLogout.mockResolvedValue(signedOut);
  });

  it('ends a session the server could not be told about once it is reachable', async () => {
    await rememberPendingSignOut('refresh-1', 'push-1');

    await retryPendingSignOuts();

    expect(mockLogout).toHaveBeenCalledWith(null, 'refresh-1', 'push-1');
    mockLogout.mockClear();
    await retryPendingSignOuts();
    expect(mockLogout).not.toHaveBeenCalled();
  });

  it('keeps the sign-out while the server is still unreachable', async () => {
    await rememberPendingSignOut('refresh-1', null);
    mockLogout.mockRejectedValueOnce(networkError);

    await retryPendingSignOuts();
    await retryPendingSignOuts();

    expect(mockLogout).toHaveBeenCalledTimes(2);
  });

  it('drops a sign-out the logout handler refused as an invalid token', async () => {
    await rememberPendingSignOut('refresh-1', null);
    mockLogout.mockRejectedValueOnce(invalidTokenError);

    await retryPendingSignOuts();
    await retryPendingSignOuts();

    expect(mockLogout).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a 400 for missing client headers', statusError(400, { message: 'Missing mobile client headers.' })],
    ['a 401', statusError(401)],
    ['a 403 from a CSRF check', statusError(403, { message: 'Invalid CSRF token' })],
    ['a 404 for an unknown route', statusError(404, '<html>Not found</html>')],
  ])('keeps the sign-out after %s, which never reached the logout handler', async (_label, error) => {
    await rememberPendingSignOut('refresh-1', null);
    mockLogout.mockRejectedValueOnce(error);

    await retryPendingSignOuts();
    expect(storedTokens()).toEqual(['refresh-1']);
    await retryPendingSignOuts();

    expect(mockLogout).toHaveBeenCalledTimes(2);
    expect(storedTokens()).toEqual([]);
  });

  it("keeps the sign-out after a 200 that is not the logout handler's confirmation", async () => {
    await rememberPendingSignOut('refresh-1', null);
    mockLogout.mockResolvedValueOnce('<html>Sign in to the Wi-Fi</html>');

    expect(await sendPendingSignOut({ accessToken: null, refreshToken: 'refresh-1', pushToken: null })).toBe(false);
    expect(storedTokens()).toEqual(['refresh-1']);
  });

  it.each([429, 503, 408])('keeps retrying after a %i until the server confirms', async (status) => {
    await rememberPendingSignOut('refresh-1', null);
    mockLogout.mockRejectedValueOnce(statusError(status));

    await retryPendingSignOuts();
    expect(storedTokens()).toEqual(['refresh-1']);
    await retryPendingSignOuts();

    expect(mockLogout).toHaveBeenCalledTimes(2);
    expect(storedTokens()).toEqual([]);
  });

  it('a sign-out stays recorded until the server acknowledges it', async () => {
    await rememberPendingSignOut('refresh-1', null);
    expect(storedTokens()).toEqual(['refresh-1']);

    mockLogout.mockRejectedValueOnce(networkError);
    expect(await sendPendingSignOut({ accessToken: 'access', refreshToken: 'refresh-1', pushToken: null })).toBe(false);
    expect(storedTokens()).toEqual(['refresh-1']);

    expect(await sendPendingSignOut({ accessToken: 'access', refreshToken: 'refresh-1', pushToken: null })).toBe(true);
    expect(storedTokens()).toEqual([]);
  });

  it('a sign-out recorded while a retry is running is not lost', async () => {
    await rememberPendingSignOut('refresh-1', null);
    let release: () => void = () => undefined;
    mockLogout.mockImplementationOnce(() => new Promise<unknown>((resolve) => { release = () => resolve(signedOut); }));

    const retry = retryPendingSignOuts();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const recorded = rememberPendingSignOut('refresh-2', null);
    release();
    await Promise.all([retry, recorded]);

    expect(storedTokens()).toEqual(['refresh-2']);
  });

  it('keeps every unconfirmed sign-out, however many there are', async () => {
    for (let index = 1; index <= 8; index += 1) {
      await rememberPendingSignOut(`refresh-${index}`, null);
    }
    expect(storedTokens()).toHaveLength(8);

    mockLogout.mockRejectedValue(networkError);
    await retryPendingSignOuts();
    expect(storedTokens()).toHaveLength(8);

    mockLogout.mockReset();
    mockLogout.mockResolvedValue(signedOut);
    await retryPendingSignOuts();
    expect(mockLogout).toHaveBeenCalledTimes(8);
    expect(storedTokens()).toEqual([]);
  });

  it('keeps this device signed in when the sign-out can be neither saved nor sent', async () => {
    const cleared: string[] = [];
    mockFailWrites = true;
    mockLogout.mockRejectedValueOnce(networkError);

    expect(await endSession({ accessToken: 'a', refreshToken: 'refresh-1', pushToken: null }, () => cleared.push('x'))).toBe('kept');
    expect(cleared).toEqual([]);

    // Nothing is left behind to sign out later behind the user's back.
    mockFailWrites = false;
    await retryPendingSignOuts();
    expect(mockLogout).toHaveBeenCalledTimes(1);
  });

  it('signs out when the server confirms, even if the sign-out could not be saved', async () => {
    const cleared: string[] = [];
    mockFailWrites = true;
    expect(await endSession({ accessToken: 'a', refreshToken: 'refresh-1', pushToken: null }, () => cleared.push('x'))).toBe('confirmed');
    expect(cleared).toEqual(['x']);
  });

  it('signs out at once and queues the sign-out when it is saved but the server is unreachable', async () => {
    const cleared: string[] = [];
    mockLogout.mockRejectedValueOnce(networkError);
    expect(await endSession({ accessToken: 'a', refreshToken: 'refresh-1', pushToken: null }, () => cleared.push('x'))).toBe('queued');
    expect(cleared).toEqual(['x']);
    expect(storedTokens()).toEqual(['refresh-1']);
  });

  it('moves sign-outs saved by an earlier version into the new store', async () => {
    mockStore.set('trilearn-pending-signouts', JSON.stringify([{ refreshToken: 'old-1', pushToken: null }, { refreshToken: 'old-2', pushToken: 'push' }]));
    let fresh: typeof import('@/src/services/pendingSignOut') | undefined;
    jest.isolateModules(() => {
      fresh = jest.requireActual<typeof import('@/src/services/pendingSignOut')>('@/src/services/pendingSignOut');
    });
    mockLogout.mockRejectedValue(networkError);
    await fresh?.retryPendingSignOuts();

    expect(mockStore.has('trilearn-pending-signouts')).toBe(false);
    expect(storedTokens()).toEqual(['old-1', 'old-2']);
  });
});
