const { getTokenCutoffReason } = require('../utils/tokenCutoff')
const { errorInfo } = require('../utils/errorInfo')
const jwt = require('jsonwebtoken')
const prisma = require('../utils/prisma')
const logger = require('../utils/logger')
const { getInstructorDepartments } = require('../utils/instructorDepartments')
const { getReadyRedisClient, isRedisConfigured } = require('../utils/redis')
const { cacheRevokedJti, isRevokedJtiCached } = require('../utils/accessTokenRevocation')
const { REVOKED_JTI_PREFIX, REVOKED_SESSION_PREFIX } = require('../constants/auth')
const { ACCESS_TOKEN_COOKIE_NAME } = require('../utils/token')

const getUserSelectShape = () => /** @type {const} */ ({
  id: true,
  role: true,
  isActive: true,
  mustChangePassword: true,
  passwordChangedAt: true,
  sessionsRevokedAt: true,
  student: {
    select: {
      id: true,
      rollNumber: true,
      semester: true,
      section: true,
      department: true
    }
  },
  instructor: {
    select: {
      id: true,
      department: true,
      departmentMemberships: {
        include: {
          department: {
            select: { name: true }
          }
        },
        orderBy: { createdAt: 'asc' }
      }
    }
  },
  gatekeeper: {
    select: {
      id: true,
      department: true
    }
  },
  coordinator: {
    select: {
      id: true,
      department: true
    }
  }
})

const findAuthorizedUser = async (/** @type {string} */ userId) => prisma.user.findUnique({
  where: {
    id: userId,
    deletedAt: null
  },
  select: getUserSelectShape()
})

const getAccessSecret = () => {
  const accessSecret = process.env.JWT_ACCESS_SECRET
  if (!accessSecret) {
    throw new Error('JWT_ACCESS_SECRET must be configured')
  }

  return accessSecret
}

// While a password change is pending, only the routes the change-password
// screens need stay reachable. Everything else is refused on the server, so a
// client that ignores the flag cannot use the account with its old password.
const PASSWORD_CHANGE_ALLOWED_ROUTES = [
  { method: 'GET', path: /\/auth\/me$/ },
  { method: 'GET', path: /\/auth\/activity$/ },
  { method: 'POST', path: /\/auth\/change-password$/ },
  { method: 'POST', path: /\/auth\/logout-all$/ }
]

const isAllowedDuringPasswordChange = (/** @type {import('express').Request} */ req) => {
  const method = String(req.method || '').toUpperCase()
  const path = `${req.baseUrl || ''}${req.path || ''}`.replace(/\/+$/, '')
  return PASSWORD_CHANGE_ALLOWED_ROUTES.some((route) => route.method === method && route.path.test(path))
}

const resolveAccessToken = (/** @type {import('express').Request} */ req) => {
  const [scheme, bearerToken] = String(req.headers.authorization || '').split(' ')
  if (scheme?.toLowerCase() === 'bearer' && bearerToken) {
    return bearerToken
  }

  const cookieToken = req.cookies?.[ACCESS_TOKEN_COOKIE_NAME]
  return typeof cookieToken === 'string' && cookieToken.trim() ? cookieToken.trim() : null
}

const protect = async (/** @type {import('express').Request} */ req, /** @type {import('express').Response} */ res, /** @type {import('express').NextFunction} */ next) => {
  try {
    const token = resolveAccessToken(req)

    if (!token) {
      return res.status(401).json({ message: 'No token, access denied' })
    }

    const decoded = jwt.verify(token, getAccessSecret())
    if (decoded?.type !== 'access') {
      return res.status(401).json({ message: 'Invalid token type' })
    }

    if (decoded.jti || decoded.sid) {
      // REDIS-SAVE: in-memory negative cache avoids Redis EXISTS on every protected request
      if ((decoded.jti && isRevokedJtiCached(decoded.jti)) || (decoded.sid && isRevokedJtiCached(`sid:${decoded.sid}`))) {
        return res.status(401).json({ message: 'Token has been revoked' })
      }

      // Fail-closed: if Redis is configured (revocation feature is enabled) but
      // unreachable we must not silently skip the check — a revoked token would
      // stay valid for up to the 15-min access-token TTL.  Consistent with the
      // rate-limiter and QR-replay guard which also fail closed.
      const redis = await getReadyRedisClient({ context: 'access token revocation check' })
      if (!redis && isRedisConfigured()) {
        return res.status(503).json({ message: 'Service temporarily unavailable. Please try again shortly.' })
      }
      // One EXISTS covers both this token and its sign-in session, so a token
      // minted by a refresh that raced a logout is refused as well.
      const revocationKeys = [
        ...(decoded.jti ? [`${REVOKED_JTI_PREFIX}${decoded.jti}`] : []),
        ...(decoded.sid ? [`${REVOKED_SESSION_PREFIX}${decoded.sid}`] : [])
      ]
      // A Redis failure here is an outage, not a bad token: answer as above
      // rather than signing the user out with "Invalid token".
      let revoked = false
      try {
        revoked = Boolean(redis) && Number(await redis?.exists(revocationKeys.length === 1 ? revocationKeys[0] : revocationKeys)) > 0
      } catch (error) {
        logger.warn('Access token revocation check failed', { message: errorInfo(error).message })
        return res.status(503).json({ message: 'Service temporarily unavailable. Please try again shortly.' })
      }
      if (revoked) {
        if (decoded.jti) cacheRevokedJti(decoded.jti)
        return res.status(401).json({ message: 'Token has been revoked' })
      }
    }

    const user = await findAuthorizedUser(decoded.id)

    if (!user || !user.isActive) {
      return res.status(401).json({ message: 'User is not authorized' })
    }

    const cutoffReason = getTokenCutoffReason(decoded?.iat, user)
    if (cutoffReason === 'PASSWORD_CHANGED') {
      return res.status(401).json({ message: 'Password was changed. Please log in again.' })
    }
    if (cutoffReason === 'SESSIONS_REVOKED') {
      return res.status(401).json({ message: 'This session has ended. Please log in again.' })
    }

    if (user.mustChangePassword && !isAllowedDuringPasswordChange(req)) {
      return res.status(403).json({
        message: 'You must change your password before continuing.',
        code: 'PASSWORD_CHANGE_REQUIRED'
      })
    }

    if (user.instructor) {
      const { departmentMemberships, ...instructor } = user.instructor

      req.user = {
        ...user,
        instructor: {
          ...instructor,
          departments: getInstructorDepartments({ ...instructor, departmentMemberships })
        }
      }
    } else {
      req.user = user
    }
    req.accessToken = token
    req.accessTokenPayload = decoded
    next()

  } catch (error) {
    logger.error(errorInfo(error).message, { stack: errorInfo(error).stack })
    res.status(401).json({ message: 'Invalid token' })
  }
}

const allowRoles = (/** @type {string[]} */ ...roles) => {
  return (/** @type {import('express').Request} */ req, /** @type {import('express').Response} */ res, /** @type {import('express').NextFunction} */ next) => {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' })
    }
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({
        message: `Access denied. Only ${roles.join(', ')} can do this.`
      })
    }
    next()
  }
}

module.exports = { protect, allowRoles }
