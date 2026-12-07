const { errorInfo } = require('../utils/errorInfo')
const { createServiceResponder } = require('../utils/serviceResult')
const crypto = require('crypto')
const bcrypt = require('bcryptjs')
const prisma = require('../utils/prisma')
const logger = require('../utils/logger')
const { recordAuditLog } = require('../utils/audit')
const { normalizeEmail } = require('../utils/adminHelpers')
const {
  verifyRefreshToken,
  hashToken,
  getRefreshCookieOptions,
  getAccessCookieOptions,
  ACCESS_TOKEN_COOKIE_NAME
} = require('../utils/token')
const { runPasswordCheck } = require('../utils/passwordCheckBudget')
const { getTokenCutoffReason } = require('../utils/tokenCutoff')
const { revokeAccessTokenFromRequest, revokeAllAccessTokensForUser, revokeSessions, getRequestSessionId } = require('../utils/accessTokenRevocation')
const { clearCsrfCookie } = require('../middleware/csrf.middleware')
const {
  validateLoginCaptcha,
  getLoginCaptchaSecret,
  buildLoginCaptchaResponse,
  LOGIN_CAPTCHA_THRESHOLD
} = require('./captcha.service')
const { issueAuthSession, buildAuthUser } = require('./session.service')
const { getLoginFailures, recordLoginFailure, clearLoginFailures } = require('../utils/loginFailures')
const {
  getProfileSelect,
  getRequestIpAddress,
  getRequestUserAgent,
  getUserSelect,
  waitForMinimumDuration
} = require('./auth.shared.service')

const isMobileClient = (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context) => String(context.get('x-client-type') || '').toLowerCase() === 'mobile'
const MAX_FAILED_LOGIN_ATTEMPTS = 5
const LOGIN_LOCKOUT_MINUTES = 15
const LOGOUT_MIN_RESPONSE_MS = 75
const LOGIN_MIN_RESPONSE_MS = 75
const GENERIC_DISABLED_ACCOUNT_MESSAGE = 'Your account has been disabled. Please contact the administration.'
const DUMMY_PASSWORD_BCRYPT_ROUNDS = 12
const DUMMY_PASSWORD_INPUT = crypto.randomBytes(32).toString('hex')
const DUMMY_PASSWORD_TEST_DOUBLE_HASH = '$2b$12$EDWDkml0BGBHZEdSNK9vgOvUBfKrlwom1MuWP/Se30mxykJNmJ/sC'
const DUMMY_PASSWORD_HASH = typeof bcrypt.hashSync === 'function'
  ? bcrypt.hashSync(DUMMY_PASSWORD_INPUT, DUMMY_PASSWORD_BCRYPT_ROUNDS)
  : DUMMY_PASSWORD_TEST_DOUBLE_HASH
const refreshUserSelect = { ...getUserSelect(), passwordChangedAt: true, sessionsRevokedAt: true }
const REVOCATION_UNAVAILABLE_RESPONSE = {
  message: 'Unable to complete this security-sensitive action right now. Please try again.'
}
const loginUserSelect = {
  id: true,
  email: true,
  password: true,
  role: true,
  isActive: true,
  emailVerified: true,
  mustChangePassword: true,
  profileCompleted: true,
  failedLoginAttempts: true,
  lockedUntil: true,
  passwordChangedAt: true,
  deletedAt: true
}

const clearAccessCookie = (/** @type {import("../utils/serviceResult").ServiceResponder} */ result, /** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context) => {
  result.expireCookie(ACCESS_TOKEN_COOKIE_NAME, getAccessCookieOptions(context))
}

const getLoginLockoutExpiry = () => {
  const expiresAt = new Date()
  expiresAt.setMinutes(expiresAt.getMinutes() + LOGIN_LOCKOUT_MINUTES)
  return expiresAt
}
// ================================
// LOGIN
// ================================
/**
 * Authenticates a user, enforces lockout/captcha checks, creates a refresh
 * session, and returns the access token payload.
 * @param {ReturnType<typeof import("../utils/controllerAdapter").buildServiceContext>} context - Login request context.
 * @param {import('../utils/serviceResult').ServiceResponder} [result] - Service result responder.
 * @returns {Promise<import('../utils/serviceResult').ServiceResult | void>} Service result.
 */
const login = async (context, result = createServiceResponder()) => {
  const startedAt = Date.now()

  const { email: rawEmail, password, captchaToken, captchaAnswer } = context.body
  const email = normalizeEmail(rawEmail)

  const foundUser = await prisma.user.findUnique({
    where: { email },
    select: loginUserSelect
  })
  const user = foundUser && !foundUser.deletedAt ? foundUser : null

  const passwordHash = user?.password || DUMMY_PASSWORD_HASH
  const passwordCheck = await runPasswordCheck(() => bcrypt.compare(password, passwordHash))
  if (passwordCheck.busy) {
    result.header('Retry-After', '5')
    return result.withStatus(503, {
      message: 'Sign-in is busy right now. Please try again in a few seconds.',
      code: 'LOGIN_BUSY',
      retryAfter: 5
    })
  }
  const isPasswordValid = passwordCheck.value

  // Everything the caller can observe (lockout, retry-after, challenge) comes
  // from the per-email counter, which behaves the same whether or not the
  // email belongs to an account. The account's own counter and lockout below
  // remain the authoritative protection.
  // Failures counted before the password last changed were against the old
  // one, and do not hold back the new one.
  const failures = await getLoginFailures(email, {
    windowMs: LOGIN_LOCKOUT_MINUTES * 60 * 1000,
    notBefore: user?.passwordChangedAt ?? null
  })
  if (failures.count >= MAX_FAILED_LOGIN_ATTEMPTS) {
    await waitForMinimumDuration(startedAt, LOGIN_MIN_RESPONSE_MS)
    return result.withStatus(401, {
      message: 'Invalid credentials',
      ...(failures.retryAfterSeconds ? { retryAfter: failures.retryAfterSeconds } : {})
    })
  }

  // Always enforce captcha once threshold is reached to avoid password-oracle responses.
  const requiresLoginCaptcha = failures.count >= LOGIN_CAPTCHA_THRESHOLD
  const hasValidLoginCaptcha = !requiresLoginCaptcha || (
    getLoginCaptchaSecret() !== null &&
    await validateLoginCaptcha({ email, captchaToken, captchaAnswer })
  )
  if (requiresLoginCaptcha && !hasValidLoginCaptcha) {
    await waitForMinimumDuration(startedAt, LOGIN_MIN_RESPONSE_MS)
    const captchaResponse = buildLoginCaptchaResponse(email)
    return result.withStatus(captchaResponse.statusCode, captchaResponse.body)
  }

  const accountLocked = Boolean(user?.lockedUntil && user.lockedUntil > new Date())
  if (!user || accountLocked || !isPasswordValid) {
    if (user) {
      // Atomic increment: overlapping failures cannot overwrite each other.
      const counted = await prisma.user.update({
        where: { id: user.id },
        data: { failedLoginAttempts: { increment: 1 } },
        select: { failedLoginAttempts: true }
      })
      if (!accountLocked && counted.failedLoginAttempts >= MAX_FAILED_LOGIN_ATTEMPTS) {
        await prisma.user.updateMany({
          where: {
            id: user.id,
            OR: [{ lockedUntil: null }, { lockedUntil: { lte: new Date() } }]
          },
          data: { lockedUntil: getLoginLockoutExpiry() }
        })
      }
    }

    const nextFailures = await recordLoginFailure(email, {
      windowMs: LOGIN_LOCKOUT_MINUTES * 60 * 1000,
      lockAt: MAX_FAILED_LOGIN_ATTEMPTS
    })
    await waitForMinimumDuration(startedAt, LOGIN_MIN_RESPONSE_MS)

    if (nextFailures.count >= MAX_FAILED_LOGIN_ATTEMPTS) {
      return result.withStatus(401, {
        message: 'Invalid credentials',
        ...(nextFailures.retryAfterSeconds ? { retryAfter: nextFailures.retryAfterSeconds } : {})
      })
    }

    if (nextFailures.count >= LOGIN_CAPTCHA_THRESHOLD) {
      const captchaResponse = buildLoginCaptchaResponse(email)
      return result.withStatus(captchaResponse.statusCode, captchaResponse.body)
    }

    return result.withStatus(401, { message: 'Invalid credentials' })
  }

  if (!user.isActive) {
    logger.warn('Suspended user login blocked', {
      userId: user.id,
      email: user.email
    })

    await waitForMinimumDuration(startedAt, LOGIN_MIN_RESPONSE_MS)
    return result.withStatus(403, {
      message: GENERIC_DISABLED_ACCOUNT_MESSAGE
    })
  }

  if (user.failedLoginAttempts || user.lockedUntil) {
    await prisma.user.update({
      where: { id: user.id },
      data: {
        failedLoginAttempts: 0,
        lockedUntil: null
      }
    })
  }
  await clearLoginFailures(email)

  const session = await issueAuthSession(user, result, context, null, {
    setRefreshCookie: !isMobileClient(context)
  })
  const authUser = await prisma.user.findUnique({
    where: { id: user.id },
    select: getProfileSelect()
  })

  await recordAuditLog({
    actorId: user.id,
    actorRole: user.role,
    action: 'AUTH_LOGIN',
    entityType: 'AuthSession',
    metadata: {
      ipAddress: getRequestIpAddress(context),
      userAgent: getRequestUserAgent(context)
    }
  })

  await waitForMinimumDuration(startedAt, LOGIN_MIN_RESPONSE_MS)
  /** @type {{message: string, user: ReturnType<typeof buildAuthUser>, token?: string, accessToken?: string, refreshToken?: string}} */
  const responseBody = {
    message: user.mustChangePassword
      ? 'Login successful. Please change your password to continue.'
      : 'Login successful!',
    user: buildAuthUser(authUser || user)
  }

  if (isMobileClient(context)) {
    responseBody.token = session.accessToken
    responseBody.accessToken = session.accessToken
    responseBody.refreshToken = session.refreshToken
  }

  result.ok(responseBody)
}


const refreshSession = async (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context, /** @type {import('../utils/serviceResult').ServiceResponder} */ result, /** @type {string | undefined} */ refreshToken, { includeRefreshToken = false, setRefreshCookie = true } = {}) => {
  try {
    if (!refreshToken) {
      return result.withStatus(401, { message: 'Refresh token is required' })
    }

    const decoded = verifyRefreshToken(refreshToken)
    const tokenHash = hashToken(refreshToken)
    const now = new Date()
    const storedRefreshToken = await prisma.refreshToken.findUnique({
      where: { tokenHash },
      include: {
        user: { select: refreshUserSelect }
      }
    })

    // Only a token that was exchanged for a successor signals a replay. A token
    // revoked by logout or a password change is simply refused, and a replay
    // is contained once: presenting the same token again must not end the
    // sessions started after the containment.
    const isReplay = Boolean(storedRefreshToken && storedRefreshToken.userId === decoded.id &&
      storedRefreshToken.revokedAt && storedRefreshToken.rotatedAt)
    // The claim, the account cutoff and the revocation of every session commit
    // together: if containment is interrupted, the claim is rolled back too and
    // the next presentation of the token contains it again.
    const containment = isReplay && storedRefreshToken
      ? await prisma.$transaction(async (tx) => {
          const claimed = await tx.refreshToken.updateMany({
            where: { id: storedRefreshToken.id, reuseDetectedAt: null },
            data: { reuseDetectedAt: now }
          })
          if (claimed.count !== 1) return null
          // Refuse the access tokens already issued and every sign-in session,
          // not only the refresh tokens. This cutoff holds even if the Redis
          // records below are lost.
          await tx.user.update({
            where: { id: decoded.id },
            data: { sessionsRevokedAt: now }
          })
          const activeSessions = await tx.refreshToken.findMany({
            where: { userId: decoded.id, revokedAt: null },
            select: { id: true, familyId: true }
          })
          await tx.refreshToken.updateMany({
            where: {
              userId: decoded.id,
              revokedAt: null
            },
            data: { revokedAt: now }
          })
          return { activeSessions }
        })
      : null

    if (isReplay && !containment) {
      result.expireCookie('refreshToken', {
        ...getRefreshCookieOptions(context),
        expires: new Date(0)
      })
      clearAccessCookie(result, context)
      clearCsrfCookie(result, context)
      return result.withStatus(401, { message: 'Refresh token is invalid or expired' })
    }

    if (storedRefreshToken && containment) {
      // Contain the replay like "sign out everywhere". The database already
      // refuses every earlier token; Redis makes that take effect at once.
      try {
        await revokeAllAccessTokensForUser(decoded.id, { throwOnFailure: true })
        await revokeSessions([
          storedRefreshToken.familyId || storedRefreshToken.id,
          ...containment.activeSessions.map((session) => session.familyId || session.id)
        ], { throwOnFailure: true })
      } catch (error) {
        logger.error('Refresh token reuse: access token revocation failed', {
          userId: decoded.id,
          message: errorInfo(error).message
        })
      }

      result.expireCookie('refreshToken', {
        ...getRefreshCookieOptions(context),
        expires: new Date(0)
      })
      clearAccessCookie(result, context)
      clearCsrfCookie(result, context)

      logger.warn('Refresh token reuse detected; revoked all active sessions', {
        userId: decoded.id,
        sessionId: storedRefreshToken.id,
        ipAddress: getRequestIpAddress(context),
        userAgent: getRequestUserAgent(context)
      })

      await recordAuditLog({
        actorId: decoded.id,
        actorRole: storedRefreshToken.user?.role || decoded.role,
        action: 'AUTH_REFRESH_TOKEN_REUSE_DETECTED',
        entityType: 'AuthSession',
        metadata: {
          sessionId: storedRefreshToken.id,
          ipAddress: getRequestIpAddress(context),
          userAgent: getRequestUserAgent(context)
        }
      })

      return result.withStatus(401, { message: 'Refresh token is invalid or expired' })
    }

    if (
      !storedRefreshToken ||
      storedRefreshToken.userId !== decoded.id ||
      storedRefreshToken.revokedAt ||
      storedRefreshToken.expiresAt <= now ||
      storedRefreshToken.user.deletedAt ||
      getTokenCutoffReason(decoded.iat, storedRefreshToken.user) !== null ||
      !storedRefreshToken.user.isActive
    ) {
      return result.withStatus(401, { message: 'Refresh token is invalid or expired' })
    }

    const session = await issueAuthSession(storedRefreshToken.user, result, context, refreshToken, { setRefreshCookie })

    /** @type {{message: string, user: ReturnType<typeof buildAuthUser>, token?: string, accessToken?: string, refreshToken?: string}} */
  const responseBody = {
      message: 'Token refreshed successfully',
      user: buildAuthUser(storedRefreshToken.user)
    }

    if (includeRefreshToken) {
      responseBody.token = session.accessToken
      responseBody.accessToken = session.accessToken
      responseBody.refreshToken = session.refreshToken
    }

    result.ok(responseBody)
  } catch (error) {
    logger.error(errorInfo(error).message, { stack: errorInfo(error).stack })
    result.withStatus(401, { message: 'Refresh token is invalid or expired' })
  }
}

/**
 * Rotates a web refresh-token cookie and returns a new access token.
 * @param {ReturnType<typeof import("../utils/controllerAdapter").buildServiceContext>} context - Refresh request context.
 * @param {import('../utils/serviceResult').ServiceResponder} [result] - Service result responder.
 * @returns {Promise<import('../utils/serviceResult').ServiceResult | void>} Service result.
 */
const refresh = async (context, result = createServiceResponder()) => {
  if (isMobileClient(context)) {
    return result.withStatus(400, { message: 'Use /auth/refresh/mobile for mobile clients.' })
  }

  return refreshSession(context, result, context.cookies?.refreshToken)
}

/**
 * Handles refresh mobile business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const refreshMobile = async (context, /** @type {import("../utils/serviceResult").ServiceResponder} */ result) => refreshSession(
  context,
  result,
  context.body?.refreshToken,
  { includeRefreshToken: true, setRefreshCookie: false }
)

/**
 * Handles logout business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const logout = async (context, result = createServiceResponder()) => {
  const startedAt = Date.now()

  const refreshToken = context.cookies?.refreshToken || (isMobileClient(context) ? context.body?.refreshToken : null)
  if (refreshToken != null && (typeof refreshToken !== 'string' || refreshToken.length > 4096)) {
    // Marked as this handler's own answer: a mobile client drops its queued
    // sign-out only on a code from here, never on a refusal from middleware.
    return result.withStatus(400, { message: 'Invalid refresh token', code: 'INVALID_REFRESH_TOKEN' })
  }
  const pushToken = isMobileClient(context) ? context.body?.pushToken : null
  const devicePushToken = typeof pushToken === 'string' && pushToken.length > 0 && pushToken.length <= 4096 ? pushToken : null

  // Access-token revocation can fail (Redis down). The rest of the logout must
  // still happen: the refresh token is revoked and the cookies are cleared, so
  // the session cannot be renewed. The caller is then told the access token
  // could not be revoked and stays valid until it expires.
  let accessRevocationFailed = false
  try {
    await revokeAccessTokenFromRequest(context, { throwOnFailure: true })
  } catch (error) {
    accessRevocationFailed = true
    logger.warn('Access token revocation failed during logout; revoking the session anyway', {
      message: errorInfo(error).message,
      userId: context.user?.id
    })
  }

  /** @type {Array<string | null | undefined>} */
  const sessionsToRevoke = [getRequestSessionId(context)]

  if (refreshToken) {
    const tokenHash = hashToken(refreshToken)
    const storedToken = await prisma.refreshToken.findFirst({
      where: { tokenHash },
      select: { id: true, userId: true, familyId: true }
    })

    await prisma.refreshToken.updateMany({
      where: {
        tokenHash,
        revokedAt: null
      },
      data: { revokedAt: new Date() }
    })

    // A refresh running at the same time may already have replaced this token
    // with a successor. Revoke the whole sign-in family. The second pass runs
    // after the first has waited for any in-flight rotation to commit, so it
    // also sees a successor inserted in the meantime.
    const familyId = storedToken?.familyId || storedToken?.id
    sessionsToRevoke.push(familyId)
    if (familyId) {
      const familyWhere = {
        userId: storedToken.userId,
        revokedAt: null,
        OR: [{ familyId }, { id: familyId }]
      }
      await prisma.refreshToken.updateMany({ where: familyWhere, data: { revokedAt: new Date() } })
      await prisma.refreshToken.updateMany({ where: familyWhere, data: { revokedAt: new Date() } })
    }

    // Stop push notifications to this device once it signs out. The token is
    // only removed for the refresh token's owner, so a caller cannot unregister
    // another user's device.
    // A later sign-in on the same phone registers the token again under its
    // own session, so a sign-out of this one, perhaps retried long after,
    // leaves that registration alone.
    if (devicePushToken && storedToken?.userId) {
      await prisma.deviceToken.deleteMany({
        where: {
          token: devicePushToken,
          userId: storedToken.userId,
          OR: [{ sessionId: familyId }, { sessionId: null }]
        }
      })
    }
  }

  // Refuse every access token of this sign-in, including one a concurrent
  // refresh minted with its own jti before or after this logout.
  try {
    await revokeSessions(sessionsToRevoke, { throwOnFailure: true })
  } catch (error) {
    accessRevocationFailed = true
    logger.warn('Session revocation failed during logout', {
      message: errorInfo(error).message,
      userId: context.user?.id
    })
  }

  result.expireCookie('refreshToken', {
    ...getRefreshCookieOptions(context),
    expires: new Date(0)
  })
  clearAccessCookie(result, context)
  clearCsrfCookie(result, context)

  if (context.user?.id) {
    await recordAuditLog({
      actorId: context.user.id,
      actorRole: context.user.role,
      action: 'AUTH_LOGOUT',
      entityType: 'AuthSession',
      metadata: {
        ipAddress: getRequestIpAddress(context),
        userAgent: getRequestUserAgent(context)
      }
    })
  }

  await waitForMinimumDuration(startedAt, LOGOUT_MIN_RESPONSE_MS)

  if (accessRevocationFailed) {
    return result.withStatus(503, {
      message: 'You were signed out, but this session could not be revoked everywhere right now. It expires on its own within a few minutes.',
      code: 'ACCESS_REVOCATION_UNAVAILABLE',
      sessionCleared: true
    })
  }

  result.ok({ message: 'Logged out successfully', code: 'SIGNED_OUT' })
}


/**
 * Handles logout all business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const logoutAll = async (context, result = createServiceResponder()) => {
  try {
    await revokeAccessTokenFromRequest(context, { throwOnFailure: true })
    await revokeAllAccessTokensForUser(context.user.id, { throwOnFailure: true })
    // Also revoke every sign-in session, so access tokens a concurrent refresh
    // is minting right now are refused too.
    const activeSessions = await prisma.refreshToken.findMany({
      where: { userId: context.user.id, revokedAt: null },
      select: { id: true, familyId: true }
    })
    await revokeSessions([
      getRequestSessionId(context),
      ...activeSessions.map((session) => session.familyId || session.id)
    ], { throwOnFailure: true })
  } catch (error) {
    logger.warn('Logout-all blocked because access token revocation failed', {
      message: errorInfo(error).message,
      userId: context.user?.id
    })
    return result.withStatus(503, REVOCATION_UNAVAILABLE_RESPONSE)
  }

  await prisma.refreshToken.updateMany({
    where: {
      userId: context.user.id,
      revokedAt: null
    },
    data: { revokedAt: new Date() }
  })
  // Signed-out devices must stop receiving this account's pushes. Each
  // device registers its token again after its next sign-in.
  await prisma.deviceToken.deleteMany({ where: { userId: context.user.id } })

  result.expireCookie('refreshToken', {
    ...getRefreshCookieOptions(context),
    expires: new Date(0)
  })
  clearAccessCookie(result, context)
  clearCsrfCookie(result, context)

  await recordAuditLog({
    actorId: context.user.id,
    actorRole: context.user.role,
    action: 'AUTH_LOGOUT_ALL_DEVICES',
    entityType: 'AuthSession',
    metadata: {
      ipAddress: getRequestIpAddress(context),
      userAgent: getRequestUserAgent(context)
    }
  })

  result.ok({ message: 'Signed out from all devices successfully' })
}


module.exports = {
  login,
  refresh,
  refreshMobile,
  logout,
  logoutAll
}

