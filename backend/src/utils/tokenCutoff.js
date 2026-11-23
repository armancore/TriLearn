// A token is refused if it was issued at or before the account's password
// change or its "sessions revoked" time. These live in the database, so they
// hold even when the Redis revocation records are missing.

/** @param {Date | null | undefined} value */
const toSeconds = (value) => (value instanceof Date ? Math.floor(value.getTime() / 1000) : null)

/**
 * @param {unknown} issuedAt the token's iat claim, in seconds
 * @param {{ passwordChangedAt?: Date | null, sessionsRevokedAt?: Date | null }} user
 * @returns {'PASSWORD_CHANGED' | 'SESSIONS_REVOKED' | null}
 */
const getTokenCutoffReason = (issuedAt, user) => {
  const passwordChangedAt = toSeconds(user?.passwordChangedAt)
  const sessionsRevokedAt = toSeconds(user?.sessionsRevokedAt)
  if (passwordChangedAt === null && sessionsRevokedAt === null) return null

  const iat = typeof issuedAt === 'number' && Number.isFinite(issuedAt) ? issuedAt : null
  if (passwordChangedAt !== null && (iat === null || iat <= passwordChangedAt)) return 'PASSWORD_CHANGED'
  if (sessionsRevokedAt !== null && (iat === null || iat <= sessionsRevokedAt)) return 'SESSIONS_REVOKED'
  return null
}

module.exports = { getTokenCutoffReason }
