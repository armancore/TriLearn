const { errorInfo } = require('./errorInfo')
const jwt = require('jsonwebtoken')
const logger = require('./logger')
const { getReadyRedisClient } = require('./redis')
const {
  REVOKED_JTI_PREFIX,
  USER_ACCESS_JTI_PREFIX,
  REVOKED_SESSION_PREFIX
} = require('../constants/auth')
const { ACCESS_TOKEN_COOKIE_NAME } = require('./token')

const REVOKED_JTI_CACHE_TTL_MS = 60 * 1000
const REVOKED_JTI_CACHE_CLEANUP_MS = 5 * 60 * 1000
// Process-local optimization only: Redis remains the authoritative revocation
// store. In multi-process or multi-replica deployments, a JTI cached in one
// worker is not visible to another until that worker checks Redis.
const revokedJtiCache = new Map(/** @type {[string, number][]} */ ([]))

// REDIS-SAVE: in-memory negative cache avoids Redis EXISTS on every protected request
const cacheRevokedJti = (/** @type {string} */ jti, ttlMs = REVOKED_JTI_CACHE_TTL_MS) => {
  if (!jti || ttlMs <= 0) {
    return
  }

  revokedJtiCache.set(jti, Date.now() + ttlMs)
}

const isRevokedJtiCached = (/** @type {string} */ jti) => {
  const expiresAt = revokedJtiCache.get(jti)
  if (!expiresAt) {
    return false
  }

  if (expiresAt <= Date.now()) {
    revokedJtiCache.delete(jti)
    return false
  }

  return true
}

// REDIS-SAVE: keep the in-memory revocation cache bounded
const revokedJtiCacheCleanupTimer = setInterval(() => {
  const now = Date.now()
  for (const [jti, expiresAt] of revokedJtiCache.entries()) {
    if (expiresAt <= now) {
      revokedJtiCache.delete(jti)
    }
  }
}, REVOKED_JTI_CACHE_CLEANUP_MS)

if (typeof revokedJtiCacheCleanupTimer.unref === 'function') {
  revokedJtiCacheCleanupTimer.unref()
}

const getBearerToken = (/** @type {Pick<import("express").Request, "headers" | "cookies">} */ req) => {
  const [scheme, token] = String(req?.headers?.authorization || '').split(' ')
  return scheme?.toLowerCase() === 'bearer' && token ? token : null
}

const getRequestAccessToken = (/** @type {Pick<import("express").Request, "headers" | "cookies">} */ req) => {
  const bearerToken = getBearerToken(req)
  if (bearerToken) {
    return bearerToken
  }

  const cookieToken = req?.cookies?.[ACCESS_TOKEN_COOKIE_NAME]
  return typeof cookieToken === 'string' && cookieToken.trim() ? cookieToken.trim() : null
}

const { MAX_REVOCATION_RETENTION_SECONDS, REVOCATION_MARGIN_SECONDS } = require('./tokenLifetime')

const getRemainingTtlSeconds = (/** @type {unknown} */ exp) => {
  if (typeof exp !== "number" || !Number.isFinite(exp)) {
    return 0
  }

  // A per-token record lives through that token's own expiry (taken from a
  // verified or server-issued token), not the currently configured lifetime,
  // so tokens issued before the lifetime was shortened stay refused. The cap
  // bounds the record whatever the claim says.
  const remaining = exp - Math.floor(Date.now() / 1000)
  if (remaining <= 0) {
    return 0
  }
  return Math.min(MAX_REVOCATION_RETENTION_SECONDS, remaining + REVOCATION_MARGIN_SECONDS)
}

const createRevocationUnavailableError = () => Object.assign(
  new Error('Access token revocation store is unavailable'),
  { code: 'ACCESS_TOKEN_REVOCATION_UNAVAILABLE' }
)

const revokeAccessTokenPayload = async (/** @type {{jti?: string, exp?: number} | null | undefined} */ payload, { throwOnFailure = false } = {}) => {
  const jti = payload?.jti
  const ttlSeconds = getRemainingTtlSeconds(payload?.exp)

  if (!jti || ttlSeconds <= 0) {
    return false
  }

  try {
    const redis = await getReadyRedisClient({ context: 'access token revocation' })
    if (!redis) {
      if (throwOnFailure) {
        throw createRevocationUnavailableError()
      }
      return false
    }

    await redis.set(`${REVOKED_JTI_PREFIX}${jti}`, '1', { EX: ttlSeconds })
    cacheRevokedJti(jti, Math.min(ttlSeconds * 1000, REVOKED_JTI_CACHE_TTL_MS))
    return true
  } catch (error) {
    logger.warn('Failed to revoke access token jti in Redis', { message: errorInfo(error).message })
    if (throwOnFailure) {
      throw error
    }
    return false
  }
}

// Only tokens this server signed may create revocation records: an unverified
// token would let any caller choose the Redis key and its lifetime.
const verifyAccessTokenForRevocation = (/** @type {string} */ token) => {
  const accessSecret = process.env.JWT_ACCESS_SECRET
  if (!accessSecret) {
    return null
  }

  try {
    const payload = jwt.verify(token, accessSecret)
    return typeof payload === 'object' && payload?.type === 'access' ? payload : null
  } catch {
    return null
  }
}

const revokeAccessToken = async (/** @type {string | null} */ token, /** @type {{ throwOnFailure?: boolean | undefined; } | undefined} */ options) => {
  if (!token) {
    return false
  }

  const payload = verifyAccessTokenForRevocation(token)
  if (!payload) {
    return false
  }

  return revokeAccessTokenPayload(payload, options)
}

const revokeAccessTokenFromRequest = async (/** @type {Pick<import("express").Request, "headers" | "cookies" | "accessTokenPayload">} */ req, /** @type {{throwOnFailure?: boolean}} */ options = {}) => {
  if (req?.accessTokenPayload) {
    return revokeAccessTokenPayload(req.accessTokenPayload, options)
  }

  return revokeAccessToken(getRequestAccessToken(req), options)
}

const getUserAccessJtiKey = (/** @type {string} */ userId) => `${USER_ACCESS_JTI_PREFIX}${userId}`

const trackAccessToken = async (/** @type {string} */ token) => {
  const payload = jwt.decode(token)
  const ttlSeconds = getRemainingTtlSeconds(payload?.exp)

  if (!payload?.id || !payload?.jti || ttlSeconds <= 0) {
    return false
  }

  try {
    const redis = await getReadyRedisClient({ context: 'access token tracking' })
    if (!redis) {
      return false
    }

    const userJtiKey = getUserAccessJtiKey(payload.id)
    await redis.sAdd(userJtiKey, `${payload.jti}:${payload.exp}`)
    await redis.expire(userJtiKey, ttlSeconds)
    return true
  } catch (error) {
    logger.warn('Failed to track access token jti in Redis', { message: errorInfo(error).message })
    return false
  }
}

const revokeAllAccessTokensForUser = async (/** @type {string} */ userId, { throwOnFailure = false } = {}) => {
  if (!userId) {
    return 0
  }

  try {
    const redis = await getReadyRedisClient({ context: 'access token revocation' })
    if (!redis) {
      if (throwOnFailure) {
        throw createRevocationUnavailableError()
      }
      return 0
    }

    const userJtiKey = getUserAccessJtiKey(userId)
    const entries = await redis.sMembers(userJtiKey)
    let revokedCount = 0
    const pipeline = typeof redis.multi === 'function' ? redis.multi() : null

    for (const entry of entries) {
      const [jti, expValue] = String(entry).split(':')
      const ttlSeconds = getRemainingTtlSeconds(Number(expValue))

      if (jti && ttlSeconds > 0) {
        if (pipeline) {
          pipeline.set(`${REVOKED_JTI_PREFIX}${jti}`, '1', { EX: ttlSeconds })
        } else {
          await redis.set(`${REVOKED_JTI_PREFIX}${jti}`, '1', { EX: ttlSeconds })
        }
        cacheRevokedJti(jti, Math.min(ttlSeconds * 1000, REVOKED_JTI_CACHE_TTL_MS))
        revokedCount += 1
      }
    }

    if (pipeline && revokedCount > 0) {
      await pipeline.exec()
    }

    if (entries.length > 0) {
      await redis.del(userJtiKey)
    }

    return revokedCount
  } catch (error) {
    logger.warn('Failed to revoke user access token jtis in Redis', { message: errorInfo(error).message, userId })
    if (throwOnFailure) {
      throw error
    }
    return 0
  }
}


/**
 * Revokes every access token of the given sign-in sessions (refresh-token
 * families), including ones a concurrent refresh is still minting. The record
 * is kept for the full configured access-token lifetime plus a margin, so no
 * token of the session can outlive it.
 * @param {Array<string | null | undefined>} sessionIds
 */
const revokeSessions = async (sessionIds, { throwOnFailure = false } = {}) => {
  const ids = [...new Set(sessionIds.filter((id) => typeof id === 'string' && id.length > 0))]
  if (ids.length === 0) {
    return 0
  }

  try {
    const redis = await getReadyRedisClient({ context: 'session revocation' })
    if (!redis) {
      if (throwOnFailure) {
        throw createRevocationUnavailableError()
      }
      return 0
    }

    for (const id of ids) {
      await redis.set(`${REVOKED_SESSION_PREFIX}${id}`, '1', { EX: MAX_REVOCATION_RETENTION_SECONDS })
      cacheRevokedJti(`sid:${id}`)
    }
    return ids.length
  } catch (error) {
    logger.warn('Failed to revoke sessions in Redis', { message: errorInfo(error).message })
    if (throwOnFailure) {
      throw error
    }
    return 0
  }
}

/**
 * True when the token's jti or its sign-in session has been revoked.
 * @param {any} redis
 * @param {{ jti?: string, sid?: string }} payload
 */
const isAccessTokenRevoked = async (redis, payload) => {
  const keys = []
  if (payload?.jti) keys.push(`${REVOKED_JTI_PREFIX}${payload.jti}`)
  if (payload?.sid) keys.push(`${REVOKED_SESSION_PREFIX}${payload.sid}`)
  if (!redis || keys.length === 0) return false
  return Number(await redis.exists(keys)) > 0
}

/** The sign-in session of the request's access token, if it is a valid one. */
const getRequestSessionId = (/** @type {Pick<import("express").Request, "headers" | "cookies" | "accessTokenPayload">} */ req) => {
  const payload = req?.accessTokenPayload || (() => {
    const token = getRequestAccessToken(req)
    return token ? verifyAccessTokenForRevocation(token) : null
  })()
  return typeof payload?.sid === 'string' ? payload.sid : null
}

const isSessionRevokedCached = (/** @type {string | undefined} */ sid) => Boolean(sid) && isRevokedJtiCached(`sid:${sid}`)

module.exports = {
  getBearerToken,
  isAccessTokenRevoked,
  isSessionRevokedCached,
  getRequestSessionId,
  revokeSessions,
  cacheRevokedJti,
  isRevokedJtiCached,
  revokeAccessToken,
  revokeAccessTokenFromRequest,
  revokeAccessTokenPayload,
  revokeAllAccessTokensForUser,
  trackAccessToken
}
