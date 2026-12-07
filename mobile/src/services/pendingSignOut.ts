import * as SecureStore from 'expo-secure-store';
import { isAxiosError } from 'axios';

import { logout as logoutRequest } from '@/src/services/auth.service';

// A sign-out the server has not confirmed yet. The refresh token is kept in
// secure storage only so the session can still be ended on the server later.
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

// Every change to the stored list is a read-modify-write. They run one after
// another, so a sign-out recorded while a retry is finishing is not lost when
// the retry writes back what is left.
let queueTail: Promise<void> = Promise.resolve();
const changePending = (change: (entries: PendingSignOut[]) => PendingSignOut[]): Promise<void> => {
  const run = queueTail.then(async () => {
    await writePending(change(await readPending()));
  });
  queueTail = run.catch(() => undefined);
  return run;
};

/** Records a sign-out so it is retried until the server confirms it. */
export const rememberPendingSignOut = (refreshToken: string | null, pushToken: string | null): Promise<void> => {
  if (!refreshToken) return Promise.resolve();
  return changePending((entries) => (
    entries.some((entry) => entry.refreshToken === refreshToken)
      ? entries
      : [...entries, { refreshToken, pushToken }]
  ));
};

const forgetPendingSignOut = (refreshToken: string | null): Promise<void> => {
  if (!refreshToken) return Promise.resolve();
  return changePending((entries) => entries.filter((entry) => entry.refreshToken !== refreshToken));
};

// The server answered, so the session is gone or was never valid: nothing is
// left to retry. A network failure, a server error, a timeout or a rate
// limit says nothing about the session, so those keep the entry.
const isSettled = (error: unknown) => {
  if (!isAxiosError(error)) return false;
  const status = error.response?.status;
  return typeof status === 'number' && status < 500 && status !== 408 && status !== 429;
};

/**
 * Asks the server to end a session already recorded with
 * rememberPendingSignOut, and drops the record once the server has answered.
 * Resolves to false when it could not be told and the sign-out stays queued.
 */
export const sendPendingSignOut = async (session: {
  accessToken: string | null;
  refreshToken: string | null;
  pushToken: string | null;
}): Promise<boolean> => {
  try {
    await logoutRequest(session.accessToken, session.refreshToken, session.pushToken);
  } catch (error) {
    if (!isSettled(error)) return false;
  }
  await forgetPendingSignOut(session.refreshToken);
  return true;
};

let retryInFlight: Promise<void> | null = null;

/** Ends, on the server, sessions whose sign-out could not reach it before. */
export const retryPendingSignOuts = (): Promise<void> => {
  if (retryInFlight) return retryInFlight;
  retryInFlight = (async () => {
    await queueTail;
    const entries = await readPending();
    for (const entry of entries) {
      await sendPendingSignOut({ accessToken: null, refreshToken: entry.refreshToken, pushToken: entry.pushToken });
    }
  })().finally(() => {
    retryInFlight = null;
  });
  return retryInFlight;
};
