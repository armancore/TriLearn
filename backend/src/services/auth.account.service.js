const { runPasswordCheck } = require('../utils/passwordCheckBudget')
const { createServiceResponder } = require('../utils/serviceResult')
const bcrypt = require('bcryptjs')
const prisma = require('../utils/prisma')
const { schemas } = require('../validators/schemas')
const { ZodError } = require('zod')
const { Prisma } = require('@prisma/client')
const { hashPassword } = require('../utils/security')
const { sanitizePlainText } = require('../utils/sanitize')
const { normalizeEmail, sanitizeOptionalPlainText } = require('../utils/adminHelpers')
const { hashToken } = require('../utils/token')
const { revokeAccessTokenFromRequest } = require('../utils/accessTokenRevocation')
const { buildAuthUser } = require('./session.service')
const { waitForMinimumDuration } = require('./auth.shared.service')
const { ensureDepartmentExists } = require('./department.service')
const { createEmailVerificationToken, hashEmailVerificationToken } = require('../utils/emailVerification')
const { sendMail } = require('../utils/mailer')
const { applicationRevisionTemplate, applicationConfirmTemplate } = require('../utils/emailTemplates')
const logger = require('../utils/logger')
const { errorInfo } = require('../utils/errorInfo')
const { buildPublicAppLink } = require('../utils/publicUrl')

const STUDENT_INTAKE_MIN_RESPONSE_MS = 75
const GENERIC_ELIGIBILITY_MESSAGE = 'If this email is eligible, you will receive further instructions.'

const INVALID_REVISION_LINK_MESSAGE = 'This confirmation link is invalid or has expired. Please submit the application form again.'

const buildApplicationRevisionUrl = (/** @type {string} */ token) => {
  return buildPublicAppLink('/student-intake/confirm', { token })
}

/** @param {{email: string, name: string, token: string, applicationId: string, firstConfirmation?: boolean}} options */
const sendApplicationRevisionEmail = async ({ email, name, token, applicationId, firstConfirmation = false }) => {
  // An application not yet confirmed is asked to be confirmed; a confirmed one
  // is asked whether new details should replace it.
  const template = firstConfirmation ? applicationConfirmTemplate : applicationRevisionTemplate
  const { subject, html, text } = template({ name, confirmUrl: buildApplicationRevisionUrl(token) })
  try {
    await sendMail({ to: email, subject, html, text })
    return true
  } catch (error) {
    logger.error('Application revision email failed', { applicationId, message: errorInfo(error).message })
    return false
  }
}

const hasActiveAccount = async (/** @type {string} */ email, /** @type {import('@prisma/client').Prisma.TransactionClient} */ client = prisma) => {
  const user = await client.user.findUnique({
    where: { email },
    select: { deletedAt: true }
  })
  return Boolean(user && !user.deletedAt)
}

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

    // Applications are linked to a department, so the name must be one that exists.
    const department = await ensureDepartmentExists(sanitizedApplication.preferredDepartment)
    if (!department) {
      return result.withStatus(400, { message: 'Please select a valid department' })
    }
    sanitizedApplication.preferredDepartment = department.name

    const existingApplication = await prisma.studentApplication.findUnique({ where: { email: normalizedEmail } })

    if (await hasActiveAccount(normalizedEmail)) {
      return respondGenericEligibility(result, startedAt)
    }

    // Anyone can type an email address, so submitted details count only once
    // the owner of that address confirms them from the link sent there. A
    // first application stays unconfirmed, and cannot be made into an account,
    // until then; new details over an existing application, pending or
    // reviewed, replace it only once confirmed. So an application made by
    // someone else can neither hold the address nor become the account: its
    // owner can still put their own details in its place.
    const revisionToken = createEmailVerificationToken()
    const pendingRevision = {
      ...sanitizedApplication,
      // The department is kept by id: a rename, or a new department taking
      // the old name before confirmation, cannot redirect the application.
      departmentId: 'id' in department ? department.id : null,
      dateOfBirth: dateOfBirth instanceof Date ? dateOfBirth.toISOString() : String(dateOfBirth)
    }
    const pendingFields = {
      pendingRevision,
      pendingRevisionTokenHash: revisionToken.tokenHash,
      pendingRevisionExpiresAt: revisionToken.expiresAt
    }

    if (!existingApplication) {
      const created = await prisma.studentApplication.create({
        data: {
          ...sanitizedApplication,
          email: normalizedEmail,
          dateOfBirth,
          preferredSemester: 1,
          preferredSection: null,
          emailConfirmedAt: null,
          ...pendingFields
        },
        select: { id: true }
      }).catch((/** @type {unknown} */ error) => {
        // A concurrent submission for the same email created it first.
        if (errorInfo(error).code !== 'P2002') throw error
        return null
      })
      if (created) {
        await sendApplicationRevisionEmail({
          email: normalizedEmail,
          name: sanitizedApplication.fullName,
          token: revisionToken.token,
          applicationId: created.id,
          firstConfirmation: true
        })
      }
      return respondGenericEligibility(result, startedAt)
    }

    await prisma.studentApplication.update({
      where: { id: existingApplication.id },
      data: pendingFields
    })
    const firstConfirmation = !existingApplication.emailConfirmedAt
    await sendApplicationRevisionEmail({
      email: normalizedEmail,
      // An unconfirmed application's name is only what someone typed.
      name: firstConfirmation ? sanitizedApplication.fullName : existingApplication.fullName,
      token: revisionToken.token,
      applicationId: existingApplication.id,
      firstConfirmation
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

/**
 * Applies a resubmitted application once its owner confirms it from the link
 * sent to the application email.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const confirmStudentIntake = async (context, result = createServiceResponder()) => {
  const { token } = schemas.auth.confirmStudentIntake.body.parse(context.body)
  const tokenHash = hashEmailVerificationToken(token)

  const outcome = await prisma.$transaction(async (tx) => {
    const application = await tx.studentApplication.findUnique({ where: { pendingRevisionTokenHash: tokenHash } })
    if (!application || !application.pendingRevision || !application.pendingRevisionExpiresAt ||
      application.pendingRevisionExpiresAt <= new Date()) {
      return 'invalid'
    }

    const clearRevision = { pendingRevision: Prisma.DbNull, pendingRevisionTokenHash: null, pendingRevisionExpiresAt: null }
    // An account may have been created from the application since the link was sent.
    if (await hasActiveAccount(application.email, tx)) {
      await tx.studentApplication.update({ where: { id: application.id }, data: clearRevision })
      return 'invalid'
    }

    const revision = /** @type {Record<string, unknown>} */ (application.pendingRevision)

    // Staff asked the owner to confirm the application as it stands: it is
    // marked confirmed and otherwise left as it is, review state included.
    if (revision.confirmationOnly === true) {
      const confirmed = await tx.studentApplication.updateMany({
        where: {
          id: application.id,
          pendingRevisionTokenHash: tokenHash,
          status: application.status,
          linkedUserId: application.linkedUserId ?? null,
          updatedAt: application.updatedAt
        },
        data: { emailConfirmedAt: new Date(), ...clearRevision }
      })
      return confirmed.count === 1 ? 'confirmed' : 'invalid'
    }

    // The department row stays locked until the application is written, so it
    // cannot be renamed (and its old name reused) in between.
    const departmentRows = typeof revision.departmentId === 'string'
      ? /** @type {{ name: string }[]} */ (await tx.$queryRaw`SELECT "name" FROM "Department" WHERE "id" = ${revision.departmentId} FOR SHARE`)
      : []
    const department = departmentRows[0] || null
    if (!department) {
      await tx.studentApplication.update({ where: { id: application.id }, data: clearRevision })
      return 'invalid'
    }

    // The application must still be as it was checked: a conversion that
    // committed meanwhile changes its status and link (and drops the token).
    const claimed = await tx.studentApplication.updateMany({
      where: {
        id: application.id,
        pendingRevisionTokenHash: tokenHash,
        status: application.status,
        linkedUserId: application.linkedUserId ?? null
      },
      data: {
        fullName: String(revision.fullName),
        phone: String(revision.phone),
        fatherName: String(revision.fatherName),
        motherName: String(revision.motherName),
        fatherPhone: String(revision.fatherPhone),
        motherPhone: String(revision.motherPhone),
        bloodGroup: revision.bloodGroup == null ? null : String(revision.bloodGroup),
        localGuardianName: String(revision.localGuardianName),
        localGuardianAddress: String(revision.localGuardianAddress),
        localGuardianPhone: String(revision.localGuardianPhone),
        permanentAddress: String(revision.permanentAddress),
        temporaryAddress: String(revision.temporaryAddress),
        preferredDepartment: department.name,
        dateOfBirth: new Date(String(revision.dateOfBirth)),
        preferredSemester: 1,
        preferredSection: null,
        status: 'PENDING',
        reviewedAt: null,
        reviewedBy: null,
        linkedUserId: null,
        emailConfirmedAt: new Date(),
        ...clearRevision
      }
    })
    return claimed.count === 1 ? 'applied' : 'invalid'
  })

  if (outcome === 'confirmed') {
    return result.ok({ message: 'Thank you. Your application is confirmed and will be reviewed.' })
  }
  if (outcome !== 'applied') {
    return result.withStatus(400, { message: INVALID_REVISION_LINK_MESSAGE })
  }

  return result.ok({ message: 'Your application has been updated and will be reviewed again.' })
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
  sendApplicationRevisionEmail,
  register,
  submitStudentIntake,
  confirmStudentIntake,
  changePassword,
  getActivity
}

