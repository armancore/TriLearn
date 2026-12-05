const { errorInfo } = require('../utils/errorInfo')
const { createServiceResponder } = require('../utils/serviceResult')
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

const generateStudentId = async (/** @type {{code?: string, name?: string} | null} */ department) => {
  const prefix = buildStudentIdPrefix(department)
  const prefixWithSeparator = `${prefix}-`
  const existingStudents = await prisma.student.findMany({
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
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit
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

  const application = await prisma.studentApplication.update({
    where: { id },
    data: {
      status,
      reviewedAt: new Date(),
      reviewedBy: context.user.id
    }
  })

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
 */
const resendStudentCredentials = async (context, result, user, applicationId) => {
  const temporaryPassword = generateTemporaryPassword()
  const hashedPassword = await hashPassword(temporaryPassword)
  const emailVerification = createEmailVerificationToken()

  const updated = await prisma.$transaction(async (tx) => {
    // Only while the student still has to change the issued password.
    const claimed = await tx.user.updateMany({
      where: { id: user.id, mustChangePassword: true, deletedAt: null },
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
    return result.withStatus(400, { message: 'A student account has already been created from this application' })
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
      return resendStudentCredentials(context, result, linkedActiveUser, id)
    }
  }

  // The destination department must be in scope too, not just the one applied for.
  if (context.user?.role === 'COORDINATOR' && !coordinatorDepartments.includes(normalizedDepartment)) {
    return result.withStatus(403, { message: 'You can only create students in your own department' })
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
  const normalizedStudentId = await generateStudentId(validDepartment)

  // The account, the application's link to it and the subject enrollments are
  // stored together. If any step fails nothing is kept, so the conversion can
  // simply be tried again instead of being blocked by a half-made account.
  const user = await prisma.$transaction(async (tx) => {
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

    await tx.studentApplication.update({
      where: { id },
      data: {
        status: 'CONVERTED',
        reviewedAt: new Date(),
        reviewedBy: context.user.id,
        linkedUserId: createdUser.id,
        preferredDepartment: normalizedDepartment,
        preferredSemester: semester,
        preferredSection: sectionToAssign
      }
    })

    await enrollStudentInMatchingSubjects({
      studentId: createdUser.student.id,
      semester: createdUser.student.semester,
      department: createdUser.student.department
    }, tx)

    return createdUser
  })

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

  await prisma.studentApplication.delete({
    where: { id }
  })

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

  return resendStudentCredentials(context, result, linkedUser, application.id)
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
  deleteStudentApplication,
  buildStudentIdPrefix,
  generateStudentId
}
