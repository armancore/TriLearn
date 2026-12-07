const { errorInfo } = require('../utils/errorInfo')
const { ipKeyGenerator, rateLimit } = require('express-rate-limit')
const { RedisStore } = require('rate-limit-redis')
const { hashToken, verifyRefreshToken } = require('../utils/token')
const { isRedisConfigured, getRedisClient, getReadyRedisClient } = require('../utils/redis')
const logger = require('../utils/logger')

let memoryStoreWarningShown = false
let rateLimitDisabledWarningShown = false
const parsePositiveInteger = (/** @type {string | undefined} */ value, /** @type {number} */ fallback) => {
  const parsed = Number.parseInt(String(value ?? ''), 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}
const LOGIN_LIMIT_WINDOW_MS = parsePositiveInteger(process.env.LOGIN_RATE_LIMIT_WINDOW_MS, 15 * 60 * 1000)
const LOGIN_LIMIT_MAX = parsePositiveInteger(process.env.LOGIN_RATE_LIMIT_MAX, 10)
// Login attempts from one network address across every email. Generous enough
// for a campus behind one shared address; raise it if sign-ins at class start
// are refused.
const LOGIN_SOURCE_LIMIT_MAX = parsePositiveInteger(process.env.LOGIN_SOURCE_RATE_LIMIT_MAX, 60)

const areRateLimitsDisabled = () => {
  if (process.env.DISABLE_RATE_LIMITS !== 'true') return false
  if (process.env.NODE_ENV === 'production') {
    // Should have been caught by validateEnv, but fail-safe here too
    throw new Error('Rate limits cannot be disabled in production')
  }
  return true
}

const getRedisStore = (prefixSuffix = 'global') => {
  if (!isRedisConfigured()) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('FATAL: REDIS_URL is required in production. Rate limiting and session scaling depend on Redis.')
    }

    if (!memoryStoreWarningShown) {
      memoryStoreWarningShown = true
      logger.warn('Rate limiting is using in-memory store (not shared across workers). Configure REDIS_URL for production.')
    }

    return undefined
  }

  const redisClient = getRedisClient({ context: 'rate limit store' })
  if (!redisClient) {
    return undefined
  }

  const store = new RedisStore({
    sendCommand: (...args) => redisClient.sendCommand(args),
    prefix: `trilearn-rate-limit:${prefixSuffix}:`
  })
  // The store loads its scripts as soon as it is built, usually before Redis
  // has connected, and commands are not queued while offline. A failed load is
  // retried on first use, so the startup attempt is marked handled here rather
  // than reported as an unhandled rejection for every limiter.
  /** @type {any} */
  const scripts = store
  for (const pending of [scripts.incrementScriptSha, scripts.getScriptSha]) {
    if (pending && typeof pending.catch === 'function') pending.catch(() => {})
  }
  return store
}

const createRedisAvailabilityGuard = (/** @type {string | undefined} */ prefixSuffix) => async (/** @type {import('express').Request} */ _req, /** @type {import('express').Response} */ res, /** @type {import('express').NextFunction} */ next) => {
  if (!isRedisConfigured()) {
    return next()
  }

  try {
    const redis = await getReadyRedisClient({ context: `rate limit ${prefixSuffix || 'global'}` })
    if (redis) {
      return next()
    }
  } catch (error) {
    logger.warn('Rate limiting Redis availability check failed', {
      message: errorInfo(error).message,
      limiter: prefixSuffix || 'global'
    })
  }

  return res.status(429).json({
    message: 'Too many requests, please try again later'
  })
}

/** @param {{ max: number, message: string, windowMs?: number, keyGenerator?: import("express-rate-limit").Options["keyGenerator"], prefixSuffix?: string, useRedisStore?: boolean }} options */
const createLimiter = ({ max, message, windowMs = 15 * 60 * 1000, keyGenerator, prefixSuffix, useRedisStore = true }) => {
  if (areRateLimitsDisabled()) {
    if (!rateLimitDisabledWarningShown) {
      rateLimitDisabledWarningShown = true
      logger.warn('Rate limiting is DISABLED (DISABLE_RATE_LIMITS=true). This must not be used in production.')
    }

    return (/** @type {import('express').Request} */ _req, /** @type {import('express').Response} */ _res, /** @type {import('express').NextFunction} */ next) => next()
  }

  const limiter = rateLimit({
    windowMs,
    max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { message },
    keyGenerator,
    store: useRedisStore ? getRedisStore(prefixSuffix) : undefined
  })

  if (!useRedisStore) {
    return limiter
  }

  const redisAvailabilityGuard = createRedisAvailabilityGuard(prefixSuffix)
  return async (/** @type {import('express').Request} */ req, /** @type {import('express').Response} */ res, /** @type {import('express').NextFunction} */ next) => {
    await redisAvailabilityGuard(req, res, (error) => {
      if (error) {
        return next(error)
      }

      // A store that fails mid-request (a Redis command past its deadline)
      // refuses the request, as an unreachable store does above.
      return limiter(req, res, (/** @type {unknown} */ limiterError) => {
        if (!limiterError) return next()
        logger.warn('Rate limiting store failed', {
          message: errorInfo(limiterError).message,
          limiter: prefixSuffix || 'global'
        })
        return res.status(429).json({ message: 'Too many requests, please try again later' })
      })
    })
  }
}

const actorRateLimitKey = (/** @type {import('express').Request} */ req) => (
  req.user?.id
    ? `${req.user.role || 'USER'}:${req.user.id}`
    : ipKeyGenerator(req.ip || '')
)

const forgotPasswordRateLimitKey = (/** @type {import('express').Request} */ req) => {
  const email = String(req.body?.email || '').trim().toLowerCase()
  const ipKey = ipKeyGenerator(req.ip || '')
  return `${ipKey}:${email || 'unknown-email'}`
}

const emailRateLimitKey = (/** @type {import('express').Request} */ req) => {
  const email = String(req.body?.email || '').trim().toLowerCase()
  return email || ipKeyGenerator(req.ip || '')
}

const loginRateLimitKey = (/** @type {import('express').Request} */ req) => {
  const email = String(req.body?.email || '').trim().toLowerCase()
  return email || ipKeyGenerator(req.ip || '')
}

const refreshRateLimitKey = (/** @type {import('express').Request} */ req) => {
  const refreshToken = req.cookies?.refreshToken || req.body?.refreshToken

  if (!refreshToken) {
    return ipKeyGenerator(req.ip || '')
  }

  try {
    const decoded = verifyRefreshToken(refreshToken)
    if (decoded?.id) {
      return `refresh-user:${decoded.id}`
    }
  } catch {
    // Fall back to the hashed token value for malformed or expired tokens.
  }

  return `refresh-token:${hashToken(refreshToken)}`
}

const apiLimiter = createLimiter({
  prefixSuffix: 'api',
  max: 300,
  message: 'Too many requests, please try again later'
})

const authLimiter = createLimiter({
  prefixSuffix: 'auth',
  max: 20,
  message: 'Too many attempts, please try again later'
})

const authRouterLimiter = createLimiter({
  prefixSuffix: 'auth-router',
  max: 120,
  message: 'Too many authentication requests, please try again later'
})

const forgotPasswordLimiter = createLimiter({
  prefixSuffix: 'forgot-password',
  max: 5,
  message: 'Too many password reset attempts, please try again later',
  keyGenerator: forgotPasswordRateLimitKey
})

const resendVerificationLimiter = createLimiter({
  prefixSuffix: 'resend-verification',
  windowMs: 60 * 60 * 1000,
  max: 3,
  message: 'Too many verification email requests, please try again later',
  keyGenerator: emailRateLimitKey
})

const loginLimiter = createLimiter({
  prefixSuffix: 'login',
  windowMs: LOGIN_LIMIT_WINDOW_MS,
  max: LOGIN_LIMIT_MAX,
  message: 'Too many login attempts, please try again later',
  keyGenerator: loginRateLimitKey
})

// Runs before the per-email limiter, so trying many different emails from one
// source is capped before any password is checked.
const loginSourceLimiter = createLimiter({
  prefixSuffix: 'login-source',
  windowMs: LOGIN_LIMIT_WINDOW_MS,
  max: LOGIN_SOURCE_LIMIT_MAX,
  message: 'Too many login attempts from this network, please try again later',
  keyGenerator: (req) => ipKeyGenerator(req.ip || '')
})

// Each attempt runs several deliberately slow password hashes.
const changePasswordLimiter = createLimiter({
  prefixSuffix: 'change-password',
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: 'Too many password change attempts, please try again later',
  keyGenerator: actorRateLimitKey
})

const refreshLimiter = createLimiter({
  prefixSuffix: 'refresh',
  windowMs: 5 * 60 * 1000,
  max: 60,
  message: 'Too many session refresh attempts, please try again shortly',
  keyGenerator: refreshRateLimitKey
})

const logoutLimiter = createLimiter({
  prefixSuffix: 'logout',
  windowMs: 5 * 60 * 1000,
  max: 30,
  message: 'Too many logout attempts, please try again shortly',
  keyGenerator: actorRateLimitKey
})

const uploadLimiter = createLimiter({
  prefixSuffix: 'upload',
  max: 40,
  message: 'Too many upload attempts, please try again later'
})

const studentUploadLimiter = createLimiter({
  prefixSuffix: 'student-upload',
  max: 15,
  message: 'Too many student upload attempts, please try again later'
})

const staffUploadLimiter = createLimiter({
  prefixSuffix: 'staff-upload',
  max: 25,
  message: 'Too many staff upload attempts, please try again later'
})

// Tighter, per-actor limiter for the upload-serving route. A miss there fans out
// into several DB lookups across the legacy file columns, so cap how fast a single
// authenticated user can probe random file names.
const fileServeLimiter = createLimiter({
  prefixSuffix: 'file-serve',
  windowMs: 5 * 60 * 1000,
  max: 120,
  message: 'Too many file requests, please try again shortly',
  keyGenerator: actorRateLimitKey
})

const studentQrScanLimiter = createLimiter({
  prefixSuffix: 'student-qr-scan',
  windowMs: 5 * 60 * 1000,
  max: 12,
  message: 'Too many attendance QR scan attempts, please wait a moment and try again',
  keyGenerator: actorRateLimitKey
})

const dailyQrScanLimiter = createLimiter({
  prefixSuffix: 'daily-qr-scan',
  windowMs: 5 * 60 * 1000,
  max: 12,
  message: 'Too many daily attendance scan attempts, please wait a moment and try again',
  keyGenerator: actorRateLimitKey
})

const staffStudentIdScanLimiter = createLimiter({
  prefixSuffix: 'staff-student-id-scan',
  windowMs: 5 * 60 * 1000,
  max: 30,
  message: 'Too many student ID scan attempts, please wait a moment and try again',
  keyGenerator: actorRateLimitKey
})

module.exports = {
  apiLimiter,
  authRouterLimiter,
  authLimiter,
  forgotPasswordLimiter,
  loginSourceLimiter,
  changePasswordLimiter,
  forgotPasswordRateLimitKey,
  resendVerificationLimiter,
  loginRateLimitKey,
  loginLimiter,
  refreshLimiter,
  logoutLimiter,
  uploadLimiter,
  studentUploadLimiter,
  staffUploadLimiter,
  fileServeLimiter,
  studentQrScanLimiter,
  dailyQrScanLimiter,
  staffStudentIdScanLimiter
}
