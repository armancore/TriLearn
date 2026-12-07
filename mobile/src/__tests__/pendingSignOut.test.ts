import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import { rememberPendingSignOut, retryPendingSignOuts } from '@/src/services/pendingSignOut';

const mockStore = new Map<string, string>();
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async (key: string) => mockStore.get(key) ?? null),
  setItemAsync: jest.fn(async (key: string, value: string) => { mockStore.set(key, value); }),
  deleteItemAsync: jest.fn(async (key: string) => { mockStore.delete(key); }),
}));

const mockLogout = jest.fn(async (_access: string | null, _refresh: string | null, _push: string | null) => undefined);
jest.mock('@/src/services/auth.service', () => ({
  logout: (access: string | null, refresh: string | null, push: string | null) => mockLogout(access, refresh, push),
}));

const networkError = Object.assign(new Error('Network Error'), { isAxiosError: true });
const rejectedError = Object.assign(new Error('Unauthorized'), { isAxiosError: true, response: { status: 401 } });

describe('pending sign-outs', () => {
  beforeEach(() => {
    mockStore.clear();
    mockLogout.mockReset();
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

  it('drops a sign-out the server has already refused', async () => {
    await rememberPendingSignOut('refresh-1', null);
    mockLogout.mockRejectedValueOnce(rejectedError);

    await retryPendingSignOuts();
    await retryPendingSignOuts();

    expect(mockLogout).toHaveBeenCalledTimes(1);
  });
});
