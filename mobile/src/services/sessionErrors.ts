/**
 * True when the server has definitively refused the saved session: the
 * refresh token is invalid (401), the account may not sign in (403), or the
 * app must be updated (426). Anything else (no network, 429, 5xx) is
 * temporary, and the saved session is kept so a later attempt can succeed.
 */
export const isSessionRejected = (error: unknown): boolean => {
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  return status === 401 || status === 403 || status === 426;
};
