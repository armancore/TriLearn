const { runPasswordCheck } = require('../utils/passwordCheckBudget')
const { createServiceResponder } = require('../utils/serviceResult')
const bcrypt = require('bcryptjs')
const prisma = require('../utils/prisma')
const { schemas } = require('../validators/schemas')
const { ZodError } = require('zod')
const { hashPassword } = require('../utils/security')
const { sanitizePlainText } = require('../utils/sanitize')
const { normalizeEmail, sanitizeOptionalPlainText } = require('../utils/adminHelpers')
const { hashToken } = require('../utils/token')
const { revokeAccessTokenFromRequest } = require('../utils/accessTokenRevocation')
const { buildAuthUser } = require('./session.service')
const { waitForMinimumDuration } = require('./auth.shared.service')

const STUDENT_INTAKE_MIN_RESPONSE_MS = 75
const GENERIC_ELIGIBILITY_MESSAGE = 'If this email is eligible, you will receive further instructions.'

const respondGenericEligibility = async (/** @type {import("../utils/serviceResult").ServiceResponder} */ result, /** @type {number} */ startedAt) => {
  await waitForMinimumDuration(startedAt, STUDENT_INTAKE_MIN_RESPONSE_MS)
  return result.withStatus(200, { message: GENERIC_ELIGIBILITY_MESSAGE })
}
// ================================
// REGISTER
// ================================
/**
 * Handles register business logic.
 * @param {unknown} _req
 */
const register = (_req, /** @type {import('../utils/serviceResult').ServiceResponder} */ result) => result.withStatus(403, {
  message: 'Self-registration is disabled. Please apply through the student intake form.'
})

/**
 * Handles submit student intake business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const submitStudentIntake = async (context, result = createServiceResponder()) => {
  const startedAt = Date.now()

  try {
    const parsedBody = schemas.auth.studentIntake.body.parse(context.body)
    const {
      fullName,
      email,
      phone,
      fatherName,
      motherName,
      fatherPhone,
      motherPhone,
      bloodGroup,
      localGuardianName,
      localGuardianAddress,
      localGuardianPhone,
      permanentAddress,
      temporaryAddress,
      dateOfBirth,
      preferredDepartment
    } = parsedBody

    const normalizedEmail = normalizeEmail(email)
    const sanitizedApplication = {
      fullName: sanitizePlainText(fullName),
      phone: sanitizePlainText(phone),
      fatherName: sanitizePlainText(fatherName),
      motherName: sanitizePlainText(motherName),
      fatherPhone: sanitizePlainText(fatherPhone),
      motherPhone: sanitizePlainText(motherPhone),
      bloodGroup: sanitizeOptionalPlainText(bloodGroup),
      localGuardianName: sanitizePlainText(localGuardianName),
      localGuardianAddress: sanitizePlainText(localGuardianAddress),
      localGuardianPhone: sanitizePlainText(localGuardianPhone),
      permanentAddress: sanitizePlainText(permanentAddress),
      temporaryAddress: sanitizePlainText(temporaryAddress),
      preferredDepartment: sanitizePlainText(preferredDepartment)
    }

    const existingApplication = await prisma.studentApplication.findUnique({ where: { email: normalizedEmail } })

    if (existingApplication && !['CONVERTED', 'REVIEWED'].includes(existingApplication.status)) {
      return respondGenericEligibility(result, startedAt)
    }

    const existingUser = await prisma.user.findUnique({
      where: { email: normalizedEmail },
      select: { deletedAt: true }
    })

    if (existingUser && !existingUser.deletedAt) {
      return respondGenericEligibility(result, startedAt)
    }

    await prisma.studentApplication.upsert({
      where: { email: normalizedEmail },
      update: {
        ...sanitizedApplication,
        dateOfBirth,
        preferredSemester: 1,
        preferredSection: null,
        status: 'PENDING',
        reviewedAt: null,
        reviewedBy: null,
        linkedUserId: null
      },
      create: {
        ...sanitizedApplication,
        email: normalizedEmail,
        dateOfBirth,
        preferredSemester: 1,
        preferredSection: null
      }
    })

    return respondGenericEligibility(result, startedAt)
  } catch (error) {
    if (error instanceof ZodError) {
      return result.withStatus(400, {
        message: 'Validation failed',
        errors: error.flatten()
      })
    }

    throw error
  }
}


// ================================
// CHANGE PASSWORD
// ================================
/**
 * Handles change password business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const changePassword = async (context, result = createServiceResponder()) => {
  try {
    const parsedBody = schemas.auth.changePassword.body.parse(context.body)
    const { currentPassword, newPassword } = parsedBody

    const user = await prisma.user.findUnique({
      where: { id: context.user.id }
    })

    if (!user) {
      return result.withStatus(404, { message: 'User not found' })
    }

    // The same per-process cap on concurrent hashing as login.
    const checked = await runPasswordCheck(async () => {
      const isPasswordValid = await bcrypt.compare(currentPassword, user.password)
      if (!isPasswordValid) return { error: 'Current password is incorrect' }
      if (await bcrypt.compare(newPassword, user.password)) {
        return { error: 'New password must be different from your current password' }
      }
      return { hashedPassword: await hashPassword(newPassword) }
    })
    if (checked.busy) {
      result.header('Retry-After', '5')
      return result.withStatus(503, { message: 'The server is busy. Please try again in a few seconds.', code: 'PASSWORD_CHECK_BUSY' })
    }
    if (checked.value.error) {
      return result.withStatus(400, { message: checked.value.error })
    }
    const { hashedPassword } = checked.value

    const updatedUser = await prisma.$transaction(async (tx) => {
      // Only replace the password that was checked: if a reset set a newer
      // one meanwhile, this change must not overwrite it.
      const claimed = await tx.user.updateMany({
        where: { id: user.id, password: user.password },
        data: {
          password: hashedPassword,
          mustChangePassword: false,
          passwordChangedAt: new Date(),
          // A reset link issued before this change must not be able to
          // override the new password.
          passwordResetTokenHash: null,
          passwordResetExpiresAt: null
        }
      })
      if (claimed.count !== 1) {
        return null
      }
      await tx.refreshToken.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: new Date() }
      })
      return tx.user.findUnique({ where: { id: user.id } })
    }, { isolationLevel: 'Serializable' })

    if (!updatedUser) {
      return result.withStatus(409, {
        message: 'Your password was changed somewhere else while this request was running. Sign in with the new password and try again.'
      })
    }

    // The new password is saved. passwordChangedAt already makes the server
    // refuse earlier tokens, so a Redis failure here must not report an error.
    await revokeAccessTokenFromRequest(context).catch(() => false)

    result.ok({
      message: 'Password changed successfully!',
      user: buildAuthUser(updatedUser)
    })
  } catch (error) {
    if (error instanceof ZodError) {
      return result.withStatus(400, {
        message: 'Validation failed',
        errors: error.flatten()
      })
    }

    throw error
  }
}


/**
 * Handles get activity business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const getActivity = async (context, result = createServiceResponder()) => {
  const currentRefreshToken = context.cookies?.refreshToken
  const currentTokenHash = currentRefreshToken ? hashToken(currentRefreshToken) : null
  const now = new Date()

  const [activity, currentSession, sessions] = await Promise.all([
    prisma.auditLog.findMany({
      where: { actorId: context.user.id },
      orderBy: { createdAt: 'desc' },
      take: 10
    }),
    currentTokenHash
      ? prisma.refreshToken.findFirst({
        where: {
          userId: context.user.id,
          tokenHash: currentTokenHash,
          revokedAt: null,
          expiresAt: { gt: now }
        },
        select: {
          id: true
        }
      })
      : null,
    prisma.refreshToken.findMany({
      where: {
        userId: context.user.id,
        revokedAt: null,
        expiresAt: { gt: now }
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        ipAddress: true,
        userAgent: true,
        createdAt: true,
        lastUsedAt: true,
        expiresAt: true
      }
    })
  ])

  result.ok({
    activity: activity.map((item) => ({
      id: item.id,
      action: item.action,
      entityType: item.entityType,
      metadata: item.metadata,
      createdAt: item.createdAt
    })),
    sessions: sessions.map((session) => ({
      id: session.id,
      ipAddress: session.ipAddress,
      userAgent: session.userAgent,
      createdAt: session.createdAt,
      lastUsedAt: session.lastUsedAt,
      expiresAt: session.expiresAt,
      current: currentSession ? session.id === currentSession.id : false
    }))
  })
}


module.exports = {
  register,
  submitStudentIntake,
  changePassword,
  getActivity
}

