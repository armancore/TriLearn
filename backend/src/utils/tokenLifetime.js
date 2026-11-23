// One source of truth for the access-token lifetime. Tokens are signed with
// this value and revocation records are kept for it, so a signed-out token can
// never outlive its revocation record.
const DEFAULT_ACCESS_TOKEN_LIFETIME = '15m'
// Access tokens are meant to be short-lived; refresh tokens carry the session.
const MAX_ACCESS_TOKEN_LIFETIME_SECONDS = 24 * 60 * 60
// Revocation records also cover clock skew between replicas.
const REVOCATION_MARGIN_SECONDS = 5 * 60

const UNIT_SECONDS = { s: 1, m: 60, h: 60 * 60, d: 24 * 60 * 60 }

/**
 * Parses ACCESS_TOKEN_EXPIRES_IN. Accepts a whole number with a unit:
 * s, m, h or d (for example 900s, 15m, 1h). A bare number is rejected because
 * the JWT library would read it as milliseconds, which is rarely intended.
 * @param {string | undefined} rawValue
 * @returns {number} lifetime in seconds
 */
const parseAccessTokenLifetime = (rawValue) => {
  const value = String(rawValue ?? '').trim() || DEFAULT_ACCESS_TOKEN_LIFETIME
  const match = /^(\d+)\s*([smhd])$/i.exec(value)
  if (!match) {
    throw new Error(`ACCESS_TOKEN_EXPIRES_IN must be a whole number with a unit (s, m, h or d), for example 15m. Got "${value}".`)
  }

  const seconds = Number(match[1]) * UNIT_SECONDS[/** @type {'s'|'m'|'h'|'d'} */ (match[2].toLowerCase())]
  if (!Number.isSafeInteger(seconds) || seconds <= 0) {
    throw new Error('ACCESS_TOKEN_EXPIRES_IN must be greater than zero.')
  }
  if (seconds > MAX_ACCESS_TOKEN_LIFETIME_SECONDS) {
    throw new Error(`ACCESS_TOKEN_EXPIRES_IN must not exceed 24h (got ${value}). Revoked tokens are only refused for that long.`)
  }

  return seconds
}

const getAccessTokenLifetimeSeconds = () => parseAccessTokenLifetime(process.env.ACCESS_TOKEN_EXPIRES_IN)

/**
 * How long a revocation record may need to live. Fixed at the largest lifetime
 * the server accepts, not the configured one: after the lifetime is shortened,
 * tokens issued under the longer setting are still valid and must stay refused.
 */
const MAX_REVOCATION_RETENTION_SECONDS = MAX_ACCESS_TOKEN_LIFETIME_SECONDS + REVOCATION_MARGIN_SECONDS

module.exports = {
  MAX_ACCESS_TOKEN_LIFETIME_SECONDS,
  REVOCATION_MARGIN_SECONDS,
  MAX_REVOCATION_RETENTION_SECONDS,
  parseAccessTokenLifetime,
  getAccessTokenLifetimeSeconds
}
