import * as SecureStore from 'expo-secure-store';
import { isAxiosError } from 'axios';

import { logout as logoutRequest } from '@/src/services/auth.service';

// A sign-out the server never confirmed. The refresh token is kept in secure
// storage only so the session can still be ended on the server later.
type PendingSignOut = { refreshToken: string; pushToken: string | null };

const STORAGE_KEY = 'trilearn-pending-signouts';
const MAX_PENDING = 5;

const readPending = async (): Promise<PendingSignOut[]> => {
  try {
    const stored = await SecureStore.getItemAsync(STORAGE_KEY);
    const parsed: unknown = stored ? JSON.parse(stored) : [];
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is PendingSignOut => typeof entry?.refreshToken === 'string')
      : [];
  } catch {
    return [];
  }
};

const writePending = async (entries: PendingSignOut[]) => {
  if (entries.length === 0) {
    await SecureStore.deleteItemAsync(STORAGE_KEY).catch(() => undefined);
    return;
  }
  await SecureStore.setItemAsync(STORAGE_KEY, JSON.stringify(entries.slice(-MAX_PENDING))).catch(() => undefined);
};

export const rememberPendingSignOut = async (refreshToken: string | null, pushToken: string | null) => {
  if (!refreshToken) return;
  const entries = await readPending();
  if (!entries.some((entry) => entry.refreshToken === refreshToken)) {
    entries.push({ refreshToken, pushToken });
  }
  await writePending(entries);
};

// The server answered, so the session is gone or was never valid: either way
// there is nothing left to retry. Only a network failure or a server error
// keeps the entry.
const isSettled = (error: unknown) => (
  isAxiosError(error) && typeof error.response?.status === 'number' && error.response.status < 500
);

let retryInFlight: Promise<void> | null = null;

/** Ends, on the server, sessions whose sign-out could not reach it before. */
export const retryPendingSignOuts = (): Promise<void> => {
  if (retryInFlight) return retryInFlight;
  retryInFlight = (async () => {
    const entries = await readPending();
    if (entries.length === 0) return;
    const remaining: PendingSignOut[] = [];
    for (const entry of entries) {
      try {
        await logoutRequest(null, entry.refreshToken, entry.pushToken);
      } catch (error) {
        if (!isSettled(error)) remaining.push(entry);
      }
    }
    await writePending(remaining);
  })().finally(() => {
    retryInFlight = null;
  });
  return retryInFlight;
};
