const { errorInfo } = require('../utils/errorInfo')
const { createServiceResponder } = require('../utils/serviceResult')
const { Prisma } = require('@prisma/client')
const prisma = require('../utils/prisma')
const { enrollStudentInMatchingSubjects } = require('../utils/enrollment')
const { getPagination } = require('../utils/pagination')
const logger = require('../utils/logger')
const { ensureDepartmentExists } = require('./department.service')
const { recordAuditLog } = require('../utils/audit')
const { sendMail } = require('../utils/mailer')
const { welcomeTemplate } = require('../utils/emailTemplates')
const {
  buildEmailVerificationUrl,
  createEmailVerificationToken
} = require('../utils/emailVerification')
const { hashPassword, generateTemporaryPassword } = require('../utils/security')
const { sanitizePlainText } = require('../utils/sanitize')
const {
  normalizeEmail,
  sanitizeOptionalPlainText,
  releaseArchivedStudentIdentifiers
} = require('../utils/adminHelpers')
const { normalizeDepartmentList } = require('../utils/instructorDepartments')

/** @param {{name: string, email: string, temporaryPassword: string, userId: string, emailVerificationToken?: string}} options */
const sendStudentWelcomeEmail = async ({ name, email, temporaryPassword, userId, emailVerificationToken }) => {
  const { subject, html, text } = welcomeTemplate({
    name,
    email,
    tempPassword: temporaryPassword,
    verificationUrl: emailVerificationToken ? buildEmailVerificationUrl(emailVerificationToken) : undefined
  })

  try {
    await sendMail({ to: email, subject, html, text })
    return true
  } catch (error) {
    logger.error('Welcome email failed', {
      message: errorInfo(error).message,
      stack: errorInfo(error).stack,
      userId
    })
    return false
  }
}

const normalizeDepartmentValue = (/** @type {unknown} */ value) => String(value || '').trim()
const normalizeSectionValue = (/** @type {string | null} */ value) => {
  const sanitizedSection = sanitizeOptionalPlainText(value)
  return sanitizedSection ? sanitizedSection.toUpperCase() : null
}
const buildStudentIdPrefix = (/** @type {{code?: string, name?: string} | null} */ department, date = new Date()) => {
  const code = String(department?.code || department?.name || 'STU')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '')
    .slice(0, 10) || 'STU'

  return `${code}-${date.getFullYear()}`
}

const generateStudentId = async (/** @type {{code?: string, name?: string} | null} */ department, /** @type {import('@prisma/client').Prisma.TransactionClient} */ client = prisma, date = new Date()) => {
  const prefix = buildStudentIdPrefix(department, date)
  const prefixWithSeparator = `${prefix}-`
  const existingStudents = await client.student.findMany({
    where: {
      rollNumber: {
        startsWith: prefixWithSeparator
      }
    },
    select: { rollNumber: true }
  })

  const highestSequence = existingStudents.reduce((highest, student) => {
    const rollNumber = String(student.rollNumber || '')
    if (!rollNumber.startsWith(prefixWithSeparator)) {
      return highest
    }

    const suffix = rollNumber.slice(prefixWithSeparator.length)
    if (!/^\d+$/.test(suffix)) {
      return highest
    }

    return Math.max(highest, Number.parseInt(suffix, 10) || 0)
  }, 0)

  return `${prefix}-${String(highestSequence + 1).padStart(3, '0')}`
}

const getDepartmentSectionDelegate = () => (
  prisma?.departmentSection &&
  typeof prisma.departmentSection.findFirst === 'function' &&
  typeof prisma.departmentSection.findMany === 'function'
    ? prisma.departmentSection
    : null
)

/** @param {{department: string, semester: string | number, section: string | null}} options */
const hasDepartmentSection = async ({ department, semester, section }) => {
  if (!department || !semester || !section) {
    return false
  }

  const departmentSectionDelegate = getDepartmentSectionDelegate()
  if (!departmentSectionDelegate) {
    return true
  }

  const normalizedSection = normalizeSectionValue(section)
  if (!normalizedSection) return false
  const record = await departmentSectionDelegate.findFirst({
    where: {
      semester: Number(semester),
      section: normalizedSection,
      department: {
        is: {
          name: normalizeDepartmentValue(department)
        }
      }
    },
    select: { id: true }
  })

  return Boolean(record)
}

const getCoordinatorDepartments = (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context) => {
  if (context?.user?.role !== 'COORDINATOR') {
    return []
  }

  return normalizeDepartmentList([
    ...(Array.isArray(context.coordinator?.departments) ? context.coordinator.departments : []),
    context.coordinator?.department
  ])
}
// A pending revision is unconfirmed applicant input, and its token is a secret.
// Neither belongs in what staff are shown.
const APPLICATION_RESPONSE_OMIT = /** @type {const} */ ({
  pendingRevision: true,
  pendingRevisionTokenHash: true,
  pendingRevisionExpiresAt: true
})

/**
 * Limits a write to applications in the coordinator's departments, so a scope
 * check made on an earlier read cannot be outrun by a department change.
 * @param {string[]} coordinatorDepartments
 */
const applicationScopeWhere = (coordinatorDepartments) => (
  coordinatorDepartments.length > 0 ? { preferredDepartment: { in: coordinatorDepartments } } : {}
)

class ApplicationChangedError extends Error {}

/**
 * Handles get student applications business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const getStudentApplications = async (context, result = createServiceResponder()) => {
    const { status } = context.query
  const { page, limit, skip } = getPagination(context.query)
  const filters = {}
  const coordinatorDepartments = getCoordinatorDepartments(context)

  if (status) {
    filters.status = status
  }

  if (coordinatorDepartments.length > 0) {
    filters.preferredDepartment = { in: coordinatorDepartments }
  }

  const [applications, total] = await Promise.all([
    prisma.studentApplication.findMany({
      where: filters,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip,
      take: limit,
      omit: APPLICATION_RESPONSE_OMIT
    }),
    prisma.studentApplication.count({ where: filters })
  ])

  result.ok({ total, page, limit, applications })
}

/**
 * Handles get student application business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const getStudentApplication = async (context, result = createServiceResponder()) => {
    const { id } = context.params
  const application = await prisma.studentApplication.findUnique({
    where: { id },
    omit: APPLICATION_RESPONSE_OMIT
  })

  if (!application) {
    return result.withStatus(404, { message: 'Student application not found' })
  }

  const coordinatorDepartments = getCoordinatorDepartments(context)
  if (
    coordinatorDepartments.length > 0 &&
    !coordinatorDepartments.includes(application.preferredDepartment ?? '')
  ) {
    return result.withStatus(403, { message: 'You can only manage applications in your own department' })
  }

  result.ok({ application })
}

/**
 * Handles update student application status business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const updateStudentApplicationStatus = async (context, result = createServiceResponder()) => {
    const { id } = context.params
  const { status } = context.body

  if (status === 'CONVERTED') {
    return result.withStatus(400, {
      message: 'Student applications can only be marked as converted when an account is created from the application.'
    })
  }

  const existingApplication = await prisma.studentApplication.findUnique({
    where: { id }
  })

  if (!existingApplication) {
    return result.withStatus(404, { message: 'Student application not found' })
  }

  const coordinatorDepartments = getCoordinatorDepartments(context)
  if (
    coordinatorDepartments.length > 0 &&
    !coordinatorDepartments.includes(existingApplication.preferredDepartment ?? '')
  ) {
    return result.withStatus(403, { message: 'You can only manage applications in your own department' })
  }

  if (existingApplication.status === 'CONVERTED') {
    return result.withStatus(409, { message: 'A converted application cannot be moved back to review' })
  }

  // The department and state are checked again by the write itself, and the
  // response is the row that write returned, not a later read.
  let application
  try {
    application = await prisma.studentApplication.update({
      where: { id, status: { not: 'CONVERTED' }, ...applicationScopeWhere(coordinatorDepartments) },
      data: {
        status,
        reviewedAt: new Date(),
        reviewedBy: context.user.id
      },
      omit: APPLICATION_RESPONSE_OMIT
    })
  } catch (error) {
    if (errorInfo(error).code === 'P2025') {
      return result.withStatus(409, { message: 'This application changed while it was being updated. Reload it and try again.' })
    }
    throw error
  }

  result.ok({
    message: 'Application status updated successfully!',
    application
  })
}

/**
 * Issues a new temporary password for a converted student who has not yet set
 * their own, and sends the welcome email again.
 * @param {any} context
 * @param {import('../utils/serviceResult').ServiceResponder} result
 * @param {{id: string, name: string, email: string}} user
 * @param {string} applicationId
 * @param {string[]} coordinatorDepartments - Departments a coordinator manages; empty for an admin.
 */
const resendStudentCredentials = async (context, result, user, applicationId, coordinatorDepartments) => {
  const temporaryPassword = generateTemporaryPassword()
  const hashedPassword = await hashPassword(temporaryPassword)
  const emailVerification = createEmailVerificationToken()

  const updated = await prisma.$transaction(async (tx) => {
    // Only while the student still has to change the issued password.
    // A coordinator acts on the student's current department, not the one the
    // application was made for: after a transfer only the new one may.
    const claimed = await tx.user.updateMany({
      where: {
        id: user.id,
        mustChangePassword: true,
        deletedAt: null,
        ...(coordinatorDepartments.length > 0
          ? { student: { is: { department: { in: coordinatorDepartments } } } }
          : {})
      },
      data: {
        password: hashedPassword,
        passwordChangedAt: new Date(),
        emailVerificationToken: emailVerification.tokenHash,
        emailVerificationExpiry: emailVerification.expiresAt
      }
    })
    if (claimed.count !== 1) return false
    await tx.refreshToken.updateMany({
      where: { userId: user.id, revokedAt: null },
      data: { revokedAt: new Date() }
    })
    return true
  })
  if (!updated) {
    return result.withStatus(400, {
      message: coordinatorDepartments.length > 0
        ? 'New sign-in details can only be sent while the student is in your department and has not set a password'
        : 'A student account has already been created from this application'
    })
  }

  const welcomeEmailSent = await sendStudentWelcomeEmail({
    name: user.name,
    email: user.email,
    temporaryPassword,
    userId: user.id,
    emailVerificationToken: emailVerification.token
  })

  result.ok({
    message: welcomeEmailSent
      ? 'This application already has a student account. New sign-in details have been emailed to the student.'
      : 'This application already has a student account, but the email with new sign-in details could not be delivered.',
    user: { id: user.id, name: user.name, email: user.email },
    welcomeEmailSent,
    credentialsReissued: true
  })

  await recordAuditLog({
    actorId: context.user.id,
    actorRole: context.user.role,
    action: 'STUDENT_CREDENTIALS_REISSUED_FROM_APPLICATION',
    entityType: 'StudentApplication',
    entityId: applicationId,
    metadata: { linkedUserId: user.id, welcomeEmailSent }
  })
}

/**
 * Handles create student from application business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const createStudentFromApplication = async (context, result = createServiceResponder()) => {
    const { id } = context.params
  const { department, semester, section } = context.body
  const normalizedDepartment = department.trim()
  const normalizedSection = normalizeSectionValue(section || '')

  const application = await prisma.studentApplication.findUnique({
    where: { id }
  })

  if (!application) {
    return result.withStatus(404, { message: 'Student application not found' })
  }

  const coordinatorDepartments = getCoordinatorDepartments(context)
  if (
    coordinatorDepartments.length > 0 &&
    !coordinatorDepartments.includes(application.preferredDepartment ?? '')
  ) {
    return result.withStatus(403, { message: 'You can only manage applications in your own department' })
  }

  if (application.linkedUserId || application.status === 'CONVERTED') {
    const linkedActiveUser = application.linkedUserId
      ? await prisma.user.findFirst({
          where: {
            id: application.linkedUserId,
            deletedAt: null
          },
          select: { id: true, name: true, email: true, mustChangePassword: true }
        })
      : null

    if (linkedActiveUser) {
      // The account exists, but its credentials may never have arrived (the
      // email failed, or the request stopped after the account was saved).
      // Until the student sets their own password, converting again issues
      // new credentials and sends them, instead of leaving no way back in.
      if (!linkedActiveUser.mustChangePassword) {
        return result.withStatus(400, { message: 'A student account has already been created from this application' })
      }
      return resendStudentCredentials(context, result, linkedActiveUser, id, coordinatorDepartments)
    }
  }

  // The destination department must be in scope too, not just the one applied for.
  if (context.user?.role === 'COORDINATOR' && !coordinatorDepartments.includes(normalizedDepartment)) {
    return result.withStatus(403, { message: 'You can only create students in your own department' })
  }

  // Until the owner of the email confirms the application, its details are
  // only what someone typed, and the account would go to whoever that was.
  if (!application.emailConfirmedAt) {
    return result.withStatus(409, { message: 'The applicant has not confirmed this application from their email yet.' })
  }

  const validDepartment = await ensureDepartmentExists(normalizedDepartment)
  if (!validDepartment) {
    return result.withStatus(400, { message: 'Please select a valid department' })
  }

  const normalizedApplicationEmail = normalizeEmail(application.email)

  await releaseArchivedStudentIdentifiers(prisma, {
    emails: [normalizedApplicationEmail],
    allowedDepartments: context.user?.role === 'COORDINATOR' ? coordinatorDepartments : null
  })

  const existingUser = await prisma.user.findUnique({ where: { email: normalizedApplicationEmail } })

  if (existingUser) {
    return result.withStatus(400, { message: 'An account already exists with the application email address' })
  }

  const sectionToAssign = normalizedSection || normalizeSectionValue(application.preferredSection)
  if (!sectionToAssign) {
    return result.withStatus(400, { message: 'Section is required to create a student account from application' })
  }

  const validSection = await hasDepartmentSection({
    department: normalizedDepartment,
    semester,
    section: sectionToAssign
  })

  if (!validSection) {
    return result.withStatus(400, { message: 'Please create this section under the selected department and semester first' })
  }

  const temporaryPassword = generateTemporaryPassword()
  const hashedPassword = await hashPassword(temporaryPassword)
  const emailVerification = createEmailVerificationToken()
  // The account, the application's link to it and the subject enrollments are
  // stored together. If any step fails nothing is kept, so the conversion can
  // simply be tried again instead of being blocked by a half-made account.
  const convert = () => prisma.$transaction(async (tx) => {
    // Conversions into the same department and year take this lock in turn
    // until they commit, so each one reads the roll numbers the last one saved.
    // One date for both, so a conversion waiting on the lock over New Year
    // still numbers within the year it locked.
    const allocationDate = new Date()
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${buildStudentIdPrefix(validDepartment, allocationDate)}))`
    const normalizedStudentId = await generateStudentId(validDepartment, tx, allocationDate)
    const createdUser = await tx.user.create({
      data: {
        name: sanitizePlainText(application.fullName),
        email: normalizedApplicationEmail,
        password: hashedPassword,
        role: 'STUDENT',
        phone: sanitizeOptionalPlainText(application.phone),
        address: sanitizeOptionalPlainText(application.temporaryAddress),
        mustChangePassword: true,
        profileCompleted: true,
        emailVerified: false,
        emailVerificationToken: emailVerification.tokenHash,
        emailVerificationExpiry: emailVerification.expiresAt,
        student: {
          create: {
            rollNumber: normalizedStudentId,
            semester,
            section: sectionToAssign,
            department: normalizedDepartment,
            fatherName: sanitizeOptionalPlainText(application.fatherName),
            motherName: sanitizeOptionalPlainText(application.motherName),
            fatherPhone: sanitizeOptionalPlainText(application.fatherPhone),
            motherPhone: sanitizeOptionalPlainText(application.motherPhone),
            bloodGroup: sanitizeOptionalPlainText(application.bloodGroup),
            localGuardianName: sanitizeOptionalPlainText(application.localGuardianName),
            localGuardianAddress: sanitizeOptionalPlainText(application.localGuardianAddress),
            localGuardianPhone: sanitizeOptionalPlainText(application.localGuardianPhone),
            permanentAddress: sanitizeOptionalPlainText(application.permanentAddress),
            temporaryAddress: sanitizeOptionalPlainText(application.temporaryAddress),
            dateOfBirth: application.dateOfBirth
          }
        }
      },
      include: { student: true }
    })

    if (!createdUser.student) throw new Error("Created user is missing student profile")

    // Only the application as it was read is converted. A confirmed revision
    // or a department change since then aborts the conversion, and any
    // unconfirmed revision is dropped so it can no longer be applied.
    const linked = await tx.studentApplication.updateMany({
      where: {
        id,
        updatedAt: application.updatedAt,
        status: { not: 'CONVERTED' },
        emailConfirmedAt: { not: null },
        ...applicationScopeWhere(coordinatorDepartments)
      },
      data: {
        status: 'CONVERTED',
        reviewedAt: new Date(),
        reviewedBy: context.user.id,
        linkedUserId: createdUser.id,
        preferredDepartment: normalizedDepartment,
        preferredSemester: semester,
        preferredSection: sectionToAssign,
        pendingRevision: Prisma.DbNull,
        pendingRevisionTokenHash: null,
        pendingRevisionExpiresAt: null
      }
    })
    if (linked.count !== 1) throw new ApplicationChangedError()

    await enrollStudentInMatchingSubjects({
      studentId: createdUser.student.id,
      semester: createdUser.student.semester,
      department: createdUser.student.department
    }, tx)

    return createdUser
  })

  /** @type {Awaited<ReturnType<typeof convert>> | null} */
  let user = null
  // The lock above keeps conversions apart. A roll number taken some other way
  // (a student added by hand) is still refused by the unique index, and the
  // conversion then takes the next free number.
  for (let attempt = 1; !user; attempt += 1) {
    try {
      user = await convert()
    } catch (error) {
      if (error instanceof ApplicationChangedError) {
        return result.withStatus(409, { message: 'This application changed while the account was being created. Reload it and try again.' })
      }
      if (errorInfo(error).code !== 'P2002' || attempt >= 3) throw error
      if (await prisma.user.findUnique({ where: { email: normalizedApplicationEmail }, select: { id: true } })) {
        return result.withStatus(400, { message: 'An account already exists with the application email address' })
      }
    }
  }

  if (!user.student) throw new Error("Created user is missing student profile")

  const welcomeEmailSent = await sendStudentWelcomeEmail({
    name: user.name,
    email: user.email,
    temporaryPassword,
    userId: user.id,
    emailVerificationToken: emailVerification.token
  })

  result.withStatus(201, {
    message: welcomeEmailSent
      ? 'Student account created from application successfully!'
      : 'Student account created, but the welcome email could not be delivered.',
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      rollNumber: user.student.rollNumber,
      semester: user.student.semester,
    },
    welcomeEmailSent
  })

  await recordAuditLog({
    actorId: context.user.id,
    actorRole: context.user.role,
    action: 'USER_CREATED_FROM_APPLICATION',
    entityType: 'StudentApplication',
    entityId: id,
    metadata: {
      linkedUserId: user.id,
      department: normalizedDepartment,
      semester,
      section: sectionToAssign
    }
  })
}

/**
 * Handles delete student application business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const deleteStudentApplication = async (context, result = createServiceResponder()) => {
    const { id } = context.params

  const application = await prisma.studentApplication.findUnique({
    where: { id }
  })

  if (!application) {
    return result.withStatus(404, { message: 'Student application not found' })
  }

  const coordinatorDepartments = getCoordinatorDepartments(context)
  if (
    coordinatorDepartments.length > 0 &&
    !coordinatorDepartments.includes(application.preferredDepartment ?? '')
  ) {
    return result.withStatus(403, { message: 'You can only manage applications in your own department' })
  }

  const removed = await prisma.studentApplication.deleteMany({
    where: { id, ...applicationScopeWhere(coordinatorDepartments) }
  })
  if (removed.count !== 1) {
    return result.withStatus(409, { message: 'This application changed while it was being deleted. Reload it and try again.' })
  }

  result.ok({ message: 'Student application deleted successfully!' })

  await recordAuditLog({
    actorId: context.user.id,
    actorRole: context.user.role,
    action: 'STUDENT_APPLICATION_DELETED',
    entityType: 'StudentApplication',
    entityId: id,
    metadata: {
      email: application.email,
      status: application.status,
      linkedUserId: application.linkedUserId
    }
  })
}

/**
 * Sends new sign-in details for the account created from an application, while
 * the student has still not set their own password. Staff use it when the
 * welcome email never arrived.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const resendStudentApplicationCredentials = async (context, result = createServiceResponder()) => {
  const { id } = context.params
  const application = await prisma.studentApplication.findUnique({
    where: { id },
    select: { id: true, preferredDepartment: true, linkedUserId: true }
  })

  if (!application) {
    return result.withStatus(404, { message: 'Student application not found' })
  }

  const coordinatorDepartments = getCoordinatorDepartments(context)
  if (
    coordinatorDepartments.length > 0 &&
    !coordinatorDepartments.includes(application.preferredDepartment ?? '')
  ) {
    return result.withStatus(403, { message: 'You can only manage applications in your own department' })
  }

  const linkedUser = application.linkedUserId
    ? await prisma.user.findFirst({
        where: { id: application.linkedUserId, deletedAt: null },
        select: { id: true, name: true, email: true, mustChangePassword: true }
      })
    : null

  if (!linkedUser) {
    return result.withStatus(400, { message: 'No active student account was created from this application' })
  }
  if (!linkedUser.mustChangePassword) {
    return result.withStatus(400, { message: 'The student has already signed in and set their own password' })
  }

  return resendStudentCredentials(context, result, linkedUser, application.id, coordinatorDepartments)
}

/**
 * Emails the applicant a link to confirm an application not yet confirmed
 * from its email address (one made before confirmation was required, or
 * whose first link expired). Confirming marks it confirmed and leaves it
 * otherwise as it is; only then can it be made into an account.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const requestStudentApplicationConfirmation = async (context, result = createServiceResponder()) => {
  const { id } = context.params
  const application = await prisma.studentApplication.findUnique({
    where: { id },
    select: { id: true, email: true, fullName: true, status: true, preferredDepartment: true, emailConfirmedAt: true }
  })

  if (!application) {
    return result.withStatus(404, { message: 'Student application not found' })
  }

  const coordinatorDepartments = getCoordinatorDepartments(context)
  if (
    coordinatorDepartments.length > 0 &&
    !coordinatorDepartments.includes(application.preferredDepartment ?? '')
  ) {
    return result.withStatus(403, { message: 'You can only manage applications in your own department' })
  }

  if (application.status === 'CONVERTED' || application.emailConfirmedAt) {
    return result.withStatus(400, { message: 'This application is already confirmed' })
  }

  const confirmation = createEmailVerificationToken()
  // Only while it is still unconfirmed. A pending resubmission it replaces was
  // never confirmed either; its owner can submit it again.
  const stored = await prisma.studentApplication.updateMany({
    where: { id, emailConfirmedAt: null, status: { not: 'CONVERTED' } },
    data: {
      pendingRevision: { confirmationOnly: true },
      pendingRevisionTokenHash: confirmation.tokenHash,
      pendingRevisionExpiresAt: confirmation.expiresAt
    }
  })
  if (stored.count !== 1) {
    return result.withStatus(409, { message: 'This application changed meanwhile. Reload it and try again.' })
  }

  const { sendApplicationRevisionEmail } = require('./auth.account.service')
  const emailSent = await sendApplicationRevisionEmail({
    email: application.email,
    name: application.fullName,
    token: confirmation.token,
    applicationId: application.id,
    firstConfirmation: true
  })

  result.ok({
    message: emailSent
      ? 'A confirmation link was sent to the applicant.'
      : 'The confirmation email could not be delivered. Try again later.',
    emailSent
  })

  await recordAuditLog({
    actorId: context.user.id,
    actorRole: context.user.role,
    action: 'STUDENT_APPLICATION_CONFIRMATION_REQUESTED',
    entityType: 'StudentApplication',
    entityId: application.id,
    metadata: { emailSent }
  })
}

const reviewStudentApplication = updateStudentApplicationStatus
const convertStudentApplication = createStudentFromApplication

module.exports = {
  getStudentApplications,
  getStudentApplication,
  reviewStudentApplication,
  updateStudentApplicationStatus,
  convertStudentApplication,
  createStudentFromApplication,
  resendStudentApplicationCredentials,
  requestStudentApplicationConfirmation,
  deleteStudentApplication,
  buildStudentIdPrefix,
  generateStudentId
}
