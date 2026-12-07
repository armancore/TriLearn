import * as SecureStore from 'expo-secure-store';
import { isAxiosError } from 'axios';

import { logout as logoutRequest } from '@/src/services/auth.service';

// A sign-out the server has not confirmed yet. The refresh token is kept in
// secure storage only so the session can still be ended on the server later.
type PendingSignOut = { refreshToken: string; pushToken: string | null };

// Each sign-out is stored under its own key, listed in an index, so none is
// ever dropped to make room and every stored value stays small.
const INDEX_KEY = 'trilearn-pending-signouts-index';
const ENTRY_KEY_PREFIX = 'trilearn-pending-signout.';
// Earlier versions kept the whole list under one key; it is moved over once.
const LEGACY_KEY = 'trilearn-pending-signouts';

const entryKey = (id: string) => `${ENTRY_KEY_PREFIX}${id}`;
const newEntryId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

const isPendingSignOut = (value: unknown): value is PendingSignOut => (
  typeof (value as PendingSignOut | null)?.refreshToken === 'string'
);

const parse = (stored: string | null): unknown => {
  if (!stored) return null;
  try {
    return JSON.parse(stored);
  } catch {
    return null;
  }
};

const readIndex = async (): Promise<string[]> => {
  const parsed = parse(await SecureStore.getItemAsync(INDEX_KEY));
  return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
};

const readStored = async (): Promise<{ id: string; entry: PendingSignOut }[]> => {
  const stored: { id: string; entry: PendingSignOut }[] = [];
  for (const id of await readIndex()) {
    const entry = parse(await SecureStore.getItemAsync(entryKey(id)));
    if (isPendingSignOut(entry)) stored.push({ id, entry });
  }
  return stored;
};

// Every change to the stored sign-outs is a read-modify-write. They run one
// after another, so a sign-out recorded while a retry is finishing is not
// lost when the retry removes what it settled.
let queueTail: Promise<unknown> = Promise.resolve();
const serialized = <T>(change: () => Promise<T>): Promise<T> => {
  const run = queueTail.then(change);
  queueTail = run.catch(() => undefined);
  return run;
};

const addStored = async (entry: PendingSignOut) => {
  const stored = await readStored();
  if (stored.some((item) => item.entry.refreshToken === entry.refreshToken)) return;
  const id = newEntryId();
  // The entry is written before the index that lists it, so a failure in
  // between leaves nothing half-recorded.
  await SecureStore.setItemAsync(entryKey(id), JSON.stringify(entry));
  await SecureStore.setItemAsync(INDEX_KEY, JSON.stringify([...stored.map((item) => item.id), id]));
};

let legacyMoved = false;
const moveLegacyList = async () => {
  if (legacyMoved) return;
  const legacy = parse(await SecureStore.getItemAsync(LEGACY_KEY));
  if (Array.isArray(legacy)) {
    for (const entry of legacy.filter(isPendingSignOut)) {
      await addStored({ refreshToken: entry.refreshToken, pushToken: entry.pushToken ?? null });
    }
  }
  await SecureStore.deleteItemAsync(LEGACY_KEY);
  legacyMoved = true;
};

/**
 * Records a sign-out so it is retried until the server confirms it.
 * Resolves to false when secure storage could not keep it.
 */
export const rememberPendingSignOut = (refreshToken: string | null, pushToken: string | null): Promise<boolean> => {
  if (!refreshToken) return Promise.resolve(true);
  const entry = { refreshToken, pushToken };
  return serialized(async () => {
    try {
      await moveLegacyList();
      await addStored(entry);
      return true;
    } catch {
      return false;
    }
  });
};

const forgetPendingSignOut = (refreshToken: string | null): Promise<void> => {
  if (!refreshToken) return Promise.resolve();
  return serialized(async () => {
    try {
      const stored = await readStored();
      const settled = stored.filter((item) => item.entry.refreshToken === refreshToken);
      if (settled.length === 0) return;
      const remaining = stored.filter((item) => item.entry.refreshToken !== refreshToken).map((item) => item.id);
      await SecureStore.setItemAsync(INDEX_KEY, JSON.stringify(remaining));
      for (const item of settled) await SecureStore.deleteItemAsync(entryKey(item.id));
    } catch {
      // Left in place, it is sent again; the server answers that it is gone
      // and it is removed then.
    }
  });
};

// Only the logout handler's own answers say what became of the session: it
// confirms the sign-out, or refuses a malformed token that no retry could
// revoke. Any other reply says nothing about the session: a refusal from
// middleware before the handler (missing client headers, an unknown route),
// a page from a proxy or captive portal, a server error, a timeout or a rate
// limit. Those keep the entry, and it is sent again.
const SETTLED_CODES = new Set(['SIGNED_OUT', 'INVALID_REFRESH_TOKEN']);

const answerCode = (data: unknown): string | null => {
  if (!data || typeof data !== 'object') return null;
  const { code } = data as { code?: unknown };
  return typeof code === 'string' ? code : null;
};

const isSettled = (code: string | null) => code !== null && SETTLED_CODES.has(code);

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
  let code: string | null;
  try {
    code = answerCode(await logoutRequest(session.accessToken, session.refreshToken, session.pushToken));
  } catch (error) {
    code = isAxiosError(error) ? answerCode(error.response?.data) : null;
  }
  if (!isSettled(code)) return false;
  await forgetPendingSignOut(session.refreshToken);
  return true;
};

export type SignOutOutcome = 'confirmed' | 'queued' | 'kept';

/**
 * Ends a session on this device and on the server, never leaving the server
 * session alive with nothing on the device to end it:
 * - 'confirmed': the server ended it, and this device is signed out.
 * - 'queued': the server could not be reached; the sign-out is saved and
 *   retried, and this device is signed out.
 * - 'kept': the sign-out could neither be saved nor sent, so this device
 *   stays signed in and the user can try again.
 */
export const endSession = async (
  session: { accessToken: string | null; refreshToken: string | null; pushToken: string | null },
  clearLocalSession: () => void,
): Promise<SignOutOutcome> => {
  if (await rememberPendingSignOut(session.refreshToken, session.pushToken)) {
    const revocation = sendPendingSignOut(session);
    clearLocalSession();
    return (await revocation) ? 'confirmed' : 'queued';
  }
  // Nothing on this device would remember to end the server session, so it
  // is only cleared here once the server confirms.
  if (await sendPendingSignOut(session)) {
    clearLocalSession();
    return 'confirmed';
  }
  return 'kept';
};

let retryInFlight: Promise<void> | null = null;

/** Ends, on the server, sessions whose sign-out could not reach it before. */
export const retryPendingSignOuts = (): Promise<void> => {
  if (retryInFlight) return retryInFlight;
  retryInFlight = (async () => {
    const stored = await serialized(async () => {
      try {
        await moveLegacyList();
      } catch {
        // The legacy list is read again on the next attempt.
      }
      return readStored().catch(() => []);
    });
    for (const { entry } of stored) {
      await sendPendingSignOut({ accessToken: null, refreshToken: entry.refreshToken, pushToken: entry.pushToken });
    }
  })().finally(() => {
    retryInFlight = null;
  });
  return retryInFlight;
};
