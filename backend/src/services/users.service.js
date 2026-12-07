const { errorInfo } = require('../utils/errorInfo')
const { createServiceResponder } = require('../utils/serviceResult')
const ExcelJS = require('exceljs')
const fs = require('fs')
const path = require('path')
const prisma = require('../utils/prisma')
const { enrollStudentInMatchingSubjects, reconcileStudentCohort, withEnrollmentLock } = require('../utils/enrollment')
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
const { sanitizePlainText, sanitizeXlsxCell } = require('../utils/sanitize')
const { revokeAllAccessTokensForUser } = require('../utils/accessTokenRevocation')
const { clearStatsCache } = require('../utils/statsCache')
const {
  normalizeEmail,
  sanitizeOptionalPlainText,
  releaseArchivedStudentIdentifiers
} = require('../utils/adminHelpers')
const { disposeTemporaryUpload } = require('../utils/temporaryUploads')
const { getFileBuffer } = require('../utils/fileStorage')
const { readBoundedFirstSheet } = require('../utils/boundedSheet')
const {
  getInstructorDepartments,
  normalizeDepartmentList
} = require('../utils/instructorDepartments')

const MAX_STUDENT_SEMESTER = 8

/** @returns {import("@prisma/client").Prisma.StringFilter} */
const buildContainsSearch = (/** @type {string} */ search) => ({
  contains: search,
  mode: 'insensitive'
})
const getGraduationYear = (date = new Date()) => date.getFullYear()

/** @template {Record<string, unknown>} T @param {T} data */
const omitUndefined = (data) => Object.fromEntries(
  Object.entries(data).filter(([, value]) => value !== undefined)
)

const sanitizeFilenamePart = (/** @type {string} */ value) => String(value || 'students')
  .replace(/[^a-z0-9-_]+/gi, '-')
  .replace(/-+/g, '-')
  .replace(/^-|-$/g, '')
  .toLowerCase()

const normalizeSpreadsheetHeader = (/** @type {unknown} */ value) => String(value || '')
  .trim()
  .toLowerCase()
  .replace(/[^a-z0-9]/g, '')

const normalizeStudentIdValue = (/** @type {unknown} */ value) => String(value || '').trim().toUpperCase()

const studentExportFiltersFromQuery = (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context) => {
  const { semester, section, graduated } = context.query
  const filters = {
    role: /** @type {const} */ ('STUDENT'),
    deletedAt: null,
    student: {
      is: /** @type {import("@prisma/client").Prisma.StudentWhereInput} */ ({})
    }
  }
  const coordinatorDepartments = getCoordinatorDepartments(context)

  if (coordinatorDepartments.length > 0) {
    filters.student.is.department = { in: coordinatorDepartments }
  }

  if (semester !== undefined) {
    filters.student.is.semester = Number(semester)
  }

  if (section) {
    filters.student.is.section = String(section).trim().toUpperCase()
  }

  if (graduated !== undefined) {
    filters.student.is.isGraduated = graduated === 'true'
  }

  return filters
}

const buildDeletedEmail = (/** @type {Pick<import('@prisma/client').User, 'id' | 'email'>} */ user, deletedAt = new Date()) => (
  `deleted:${deletedAt.getTime()}:${user.id}:${user.email}`
)

const releaseDeletedUserEmail = async (/** @type {import('@prisma/client').Prisma.TransactionClient} */ tx, /** @type {import('@prisma/client').User | null} */ existingUser) => {
  if (!existingUser?.deletedAt) {
    return
  }

  await tx.user.update({
    where: { id: existingUser.id },
    data: { email: buildDeletedEmail(existingUser, existingUser.deletedAt) }
  })
}


/** @param {{name: string, email: string, studentId: string, phone?: string | null, address?: string | null, semester: number, section?: string | null, department: string}} input */
const createStudentAccountRecord = async ({
  name,
  email,
  studentId,
  phone,
  address,
  semester,
  section,
  department
}) => {
  const temporaryPassword = generateTemporaryPassword()
  const hashedPassword = await hashPassword(temporaryPassword)
  const sanitizedName = sanitizePlainText(name)
  const sanitizedPhone = sanitizeOptionalPlainText(phone)
  const sanitizedAddress = sanitizeOptionalPlainText(address)
  const sanitizedSection = sanitizeOptionalPlainText(section)
  const emailVerification = createEmailVerificationToken()

  const user = await prisma.user.create({
    data: {
      name: sanitizedName,
      email,
      password: hashedPassword,
      role: 'STUDENT',
      phone: sanitizedPhone,
      address: sanitizedAddress,
      mustChangePassword: true,
      profileCompleted: false,
      emailVerified: false,
      emailVerificationToken: emailVerification.tokenHash,
      emailVerificationExpiry: emailVerification.expiresAt,
      student: {
        create: {
          rollNumber: studentId,
          semester,
          section: sanitizedSection,
          department
        }
      }
    },
    include: { student: true }
  })

  if (!user.student) throw new Error("Created student profile is missing")
  // Takes the enrollment lock, so the subjects read are the committed ones.
  await enrollStudentInMatchingSubjects({
    studentId: user.student.id,
    semester: user.student.semester,
    department: user.student.department
  })

  return {
    user,
    temporaryPassword,
    emailVerificationToken: emailVerification.token
  }
}

/** @param {{name: string, email: string, temporaryPassword: string, userId: string, emailVerificationToken?: string}} input */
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
const normalizeSectionValue = (/** @type {string | null | undefined} */ value) => {
  const sanitizedSection = sanitizeOptionalPlainText(value)
  return sanitizedSection ? sanitizedSection.toUpperCase() : null
}
const getDepartmentSectionDelegate = () => (
  prisma?.departmentSection &&
  typeof prisma.departmentSection.findFirst === 'function' &&
  typeof prisma.departmentSection.findMany === 'function'
    ? prisma.departmentSection
    : null
)

/** @param {{department?: string | null, semester?: number | string, section?: string | null}} input */
const hasDepartmentSection = async ({ department, semester, section }) => {
  if (!department || !semester || !section) {
    return false
  }

  const departmentSectionDelegate = getDepartmentSectionDelegate()
  if (!departmentSectionDelegate) {
    return true
  }

  const record = await departmentSectionDelegate.findFirst({
    where: {
      semester: Number(semester),
      section: normalizeSectionValue(section) || "",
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

/** @param {{department?: string | null, departments?: string[]}} input */
const resolveInstructorDepartmentsInput = async ({ department, departments }) => {
  const requestedDepartments = normalizeDepartmentList(
    Array.isArray(departments) && departments.length > 0
      ? departments
      : [department]
  )

  const resolvedDepartments = []
  for (const departmentValue of requestedDepartments) {
    const validDepartment = await ensureDepartmentExists(departmentValue)
    if (!validDepartment) {
      return null
    }

    resolvedDepartments.push(
      typeof validDepartment === 'object' && validDepartment?.name
        ? validDepartment.name
        : departmentValue
    )
  }

  const normalizedDepartments = normalizeDepartmentList(resolvedDepartments)

  return {
    departments: normalizedDepartments,
    primaryDepartment: normalizedDepartments[0] || null
  }
}

/** @satisfies {import('@prisma/client').Prisma.InstructorInclude} */
const instructorDepartmentMembershipInclude = {
  departmentMemberships: {
    include: {
      department: {
        select: { name: true }
      }
    },
    orderBy: { createdAt: 'asc' }
  }
}

/** @template {import("@prisma/client").Instructor & {departmentMemberships?: {department?: {name: string}, departmentName?: string}[]}} T @param {T | null | undefined} instructor */
const addInstructorDepartments = (instructor) => {
  if (!instructor) {
    return instructor
  }

  const rest = { ...instructor }
  delete rest.departmentMemberships

  return {
    ...rest,
    departments: getInstructorDepartments(instructor)
  }
}

/** @template {object} T @param {T & { instructor?: import('@prisma/client').Instructor | null }} user */
const addUserInstructorDepartments = (user) => (
  user?.instructor
    ? {
        ...user,
        instructor: addInstructorDepartments(user.instructor)
      }
    : user
)

const syncInstructorDepartmentMemberships = async (/** @type {import('@prisma/client').Prisma.TransactionClient} */ tx, /** @type {string} */ instructorId, /** @type {string[]} */ departments) => {
  await tx.instructorDepartmentMembership.deleteMany({
    where: { instructorId }
  })

  if (departments.length === 0) {
    return
  }

  await Promise.all(departments.map((departmentName) => (
    tx.instructorDepartmentMembership.create({
      data: {
        instructor: {
          connect: { id: instructorId }
        },
        department: {
          connect: { name: departmentName }
        }
      }
    })
  )))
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

/** @typedef {{role: string, student?: {department: string | null} | null, instructor?: import("../utils/instructorDepartments").DepartmentSource, gatekeeper?: {department: string | null} | null, coordinator?: {department: string | null, departments?: string[]} | null}} ManagedUser */
const getManagedUserDepartments = (/** @type {ManagedUser | null | undefined} */ user) => {
  if (!user || typeof user !== 'object') {
    return []
  }

  if (user.role === 'STUDENT') {
    return normalizeDepartmentList([user.student?.department])
  }

  if (user.role === 'INSTRUCTOR') {
    return getInstructorDepartments(user.instructor)
  }

  if (user.role === 'GATEKEEPER') {
    return normalizeDepartmentList([user.gatekeeper?.department])
  }

  if (user.role === 'COORDINATOR') {
    return normalizeDepartmentList([
      ...(Array.isArray(user.coordinator?.departments) ? user.coordinator.departments : []),
      user.coordinator?.department
    ])
  }

  return []
}

const isCoordinatorInstructorDepartmentUpdate = (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context, /** @type {ManagedUser | null} */ user, /** @type {boolean} */ hasInstructorDepartmentUpdate) => (
  context?.user?.role === 'COORDINATOR' &&
  user?.role === 'INSTRUCTOR' &&
  hasInstructorDepartmentUpdate
)

// Fields safe to return from identity-management endpoints: never the password
// verifier, reset or verification tokens, or lockout state.
const PUBLIC_USER_SELECT = /** @type {const} */ ({
  id: true,
  name: true,
  email: true,
  role: true,
  phone: true,
  address: true,
  avatar: true,
  isActive: true,
  mustChangePassword: true,
  profileCompleted: true,
  emailVerified: true,
  createdAt: true,
  updatedAt: true
})

const coordinatorCanManageUser = (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context, /** @type {ManagedUser | null} */ user) => {
  if (context?.user?.role !== 'COORDINATOR') {
    return true
  }

  if (!user || ['ADMIN', 'COORDINATOR'].includes(user.role)) {
    return false
  }

  const coordinatorDepartments = getCoordinatorDepartments(context)
  if (coordinatorDepartments.length === 0) {
    return false
  }

  const targetDepartments = getManagedUserDepartments(user)
  if (targetDepartments.length === 0) {
    return false
  }

  // Exact names: a case-insensitive match could reach another department.
  const coordinatorDepartmentSet = new Set(coordinatorDepartments)

  return targetDepartments.some((department) => coordinatorDepartmentSet.has(department))
}

/**
 * Account-wide actions (suspend, delete, contact edits) affect the user in
 * every department. Sharing one department is enough to view an instructor or
 * manage that department's membership, but a coordinator controls the account
 * itself only when every one of the user's departments is theirs. Otherwise
 * an administrator must act.
 */
const coordinatorControlsAccount = (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context, /** @type {ManagedUser | null} */ user) => {
  if (context?.user?.role !== 'COORDINATOR') {
    return true
  }

  if (!coordinatorCanManageUser(context, user)) {
    return false
  }

  const coordinatorDepartments = new Set(getCoordinatorDepartments(context))
  return getManagedUserDepartments(user).every((department) => coordinatorDepartments.has(department))
}

const ACCOUNT_OUTSIDE_SCOPE_MESSAGE = 'This account also belongs to departments you do not manage. Ask an administrator to make account-wide changes.'

// ================================
// GET ALL USERS
// ================================
/**
 * @param {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} context - The request context passed by controllerAdapter
 * @param {import('../utils/serviceResult').ServiceResponder} [result] - The serviceResult responder
 * @returns {Promise<import('../utils/serviceResult').ServiceResult | void>} Service result
 */
const getAllUsers = async (context, result = createServiceResponder()) => {
    const { role, excludeRole, isActive, search, includeAssignable, semester, section, graduated } = context.query
  const { page, limit, skip } = getPagination(context.query)

  /** @type {import("@prisma/client").Prisma.UserWhereInput} */
  const filters = { deletedAt: null }
  /** @type {import("@prisma/client").Prisma.UserWhereInput[]} */
  const andFilters = []
  if (context.user?.role === 'COORDINATOR') {
    const allowedRoles = /** @type {import('@prisma/client').Role[]} */ (['STUDENT', 'INSTRUCTOR', 'GATEKEEPER']).filter((allowedRole) => allowedRole !== excludeRole)
    const canSearchAssignableInstructors = includeAssignable === 'true' && role === 'INSTRUCTOR'
    const coordinatorDepartments = getCoordinatorDepartments(context)

    if (canSearchAssignableInstructors) {
      filters.role = 'INSTRUCTOR'
    } else if (role) {
      if (!allowedRoles.some(allowedRole => allowedRole === role)) {
        return result.ok({ total: 0, page, limit, users: [] })
      }

      filters.role = role
    } else {
      filters.role = { in: allowedRoles }
    }

    if (coordinatorDepartments.length > 0) {
      /** @type {import("@prisma/client").Prisma.UserWhereInput[]} */
      const departmentScopedRoles = []

      if ((!role || role === 'STUDENT') && allowedRoles.includes('STUDENT')) {
        departmentScopedRoles.push({
          role: 'STUDENT',
          student: {
            is: {
              department: {
                in: coordinatorDepartments
              }
            }
          }
        })
      }

      if ((!role || role === 'INSTRUCTOR') && allowedRoles.includes('INSTRUCTOR')) {
        departmentScopedRoles.push({
          role: 'INSTRUCTOR',
          instructor: {
            is: {
              OR: [
                {
                  department: {
                    in: coordinatorDepartments
                  }
                },
                {
                  departmentMemberships: {
                    some: {
                      department: {
                        is: {
                          name: {
                            in: coordinatorDepartments
                          }
                        }
                      }
                    }
                  }
                }
              ]
            }
          }
        })
      }

      if ((!role || role === 'GATEKEEPER') && allowedRoles.includes('GATEKEEPER')) {
        departmentScopedRoles.push({
          role: 'GATEKEEPER',
          gatekeeper: {
            is: {
              department: {
                in: coordinatorDepartments
              }
            }
          }
        })
      }

      andFilters.push({
        OR: departmentScopedRoles
      })
    }
  } else if (role) {
    filters.role = role
  } else if (excludeRole) {
    filters.role = { not: excludeRole }
  }

  if (isActive !== undefined) filters.isActive = isActive === 'true'
  if (semester !== undefined || section || graduated !== undefined) {
    /** @type {import("@prisma/client").Prisma.StudentWhereInput} */
    const studentFilters = {}

    if (semester !== undefined) {
      studentFilters.semester = Number(semester)
    }

    if (section) {
      studentFilters.section = String(section).trim().toUpperCase()
    }

    if (graduated !== undefined) {
      studentFilters.isGraduated = graduated === 'true'
    }

    andFilters.push({
      role: 'STUDENT',
      student: {
        is: studentFilters
      }
    })
  }

  if (typeof search === "string" && search) {
    andFilters.push({
      OR: [
      { name: buildContainsSearch(search) },
      { email: buildContainsSearch(search) },
      { phone: buildContainsSearch(search) },
      { student: { is: { rollNumber: buildContainsSearch(search) } } },
      { student: { is: { department: buildContainsSearch(search) } } },
      { instructor: { is: { department: buildContainsSearch(search) } } },
      { instructor: { is: { departmentMemberships: { some: { department: { is: { name: buildContainsSearch(search) } } } } } } },
      { gatekeeper: { is: { department: buildContainsSearch(search) } } },
      { coordinator: { is: { department: buildContainsSearch(search) } } }
      ]
    })
  }

  if (andFilters.length > 0) {
    filters.AND = andFilters
  }

  const shouldSortStudentsByName = filters.role === 'STUDENT' || andFilters.some((filter) => filter.role === 'STUDENT')

  const [users, total] = await Promise.all([
    prisma.user.findMany({
      where: filters,
      skip,
      take: limit,
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      phone: true,
      isActive: true,
      mustChangePassword: true,
      profileCompleted: true,
      emailVerified: true,
      createdAt: true,
      student: true,
      instructor: { include: instructorDepartmentMembershipInclude },
      gatekeeper: true,
      admin: true,
      coordinator: true
      },
      orderBy: shouldSortStudentsByName
        ? [{ name: 'asc' }, { student: { rollNumber: 'asc' } }, { id: 'asc' }]
        : [{ createdAt: 'desc' }, { id: 'desc' }]
    }),
    prisma.user.count({ where: filters })
  ])

  result.ok({ total, page, limit, users: users.map(addUserInstructorDepartments) })

}

// ================================
// GET USER BY ID
// ================================
/**
 * @param {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} context - The request context passed by controllerAdapter
 * @param {import('../utils/serviceResult').ServiceResponder} [result] - The serviceResult responder
 * @returns {Promise<import('../utils/serviceResult').ServiceResult | void>} Service result
 */
const getUserById = async (context, result = createServiceResponder()) => {
    const { id } = context.params

  const user = await prisma.user.findFirst({
    where: { id, deletedAt: null },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      phone: true,
      address: true,
      avatar: true,
      isActive: true,
      emailVerified: true,
      createdAt: true,
      student: true,
      instructor: { include: instructorDepartmentMembershipInclude },
      gatekeeper: true,
      admin: true,
      coordinator: true,
    }
  })

  if (!user) {
    return result.withStatus(404, { message: 'User not found' })
  }

  if (!coordinatorCanManageUser(context, user)) {
    return result.withStatus(403, { message: 'You can only access users in your own department' })
  }

  result.ok({ user: addUserInstructorDepartments(user) })

}

const exportStudents = async (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context, result = createServiceResponder()) => {
  const { semester, section, graduated } = context.query
  const filters = studentExportFiltersFromQuery(context)

  const students = await prisma.user.findMany({
    where: filters,
    select: {
      name: true,
      email: true,
      phone: true,
      isActive: true,
      student: {
        select: {
          rollNumber: true,
          department: true,
          semester: true,
          section: true,
          isGraduated: true,
          graduationYear: true
        }
      }
    },
    orderBy: [
      { name: 'asc' },
      { student: { rollNumber: 'asc' } }
    ]
  })

  const workbook = new ExcelJS.Workbook()
  const worksheet = workbook.addWorksheet('Students')
  const semesterLabel = semester ? `semester-${semester}${section ? `-section-${section}` : ''}` : graduated === 'true' ? 'graduates' : 'all-semesters'
  const fileName = `students-${sanitizeFilenamePart(semesterLabel)}.xlsx`

  worksheet.columns = [
    { header: 'S.N.', key: 'sn', width: 8 },
    { header: 'Student Name', key: 'name', width: 28 },
    { header: 'Student ID', key: 'studentId', width: 20 },
    { header: 'Department', key: 'department', width: 18 },
    { header: 'Semester', key: 'semester', width: 12 },
    { header: 'Section', key: 'section', width: 12 },
    { header: 'Email', key: 'email', width: 32 },
    { header: 'Phone', key: 'phone', width: 18 },
    { header: 'Status', key: 'status', width: 14 }
  ]

  students.forEach((user, index) => {
    worksheet.addRow({
      sn: index + 1,
      name: sanitizeXlsxCell(user.name),
      studentId: sanitizeXlsxCell(user.student?.rollNumber || ''),
      department: sanitizeXlsxCell(user.student?.department || ''),
      semester: user.student?.isGraduated ? 'Graduate' : user.student?.semester,
      section: sanitizeXlsxCell(user.student?.section || ''),
      email: sanitizeXlsxCell(user.email),
      phone: sanitizeXlsxCell(user.phone || ''),
      status: user.isActive ? 'Active' : 'Disabled'
    })
  })

  worksheet.getRow(1).font = { bold: true }
  worksheet.views = [{ state: 'frozen', ySplit: 1 }]

  result.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  result.header('Content-Disposition', `attachment; filename="${fileName}"`)
  await workbook.xlsx.write(result)
  result.end()
}

const getStudentsForIdTemplate = async (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context) => prisma.user.findMany({
  where: studentExportFiltersFromQuery(context),
  select: {
    name: true,
    student: {
      select: {
        rollNumber: true,
        department: true,
        semester: true,
        section: true
      }
    }
  },
  orderBy: [
    { name: 'asc' },
    { student: { rollNumber: 'asc' } }
  ]
})

const exportStudentIdUpdateTemplate = async (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context, result = createServiceResponder()) => {
  const { semester, section, graduated } = context.query
  const students = await getStudentsForIdTemplate(context)
  const workbook = new ExcelJS.Workbook()
  const worksheet = workbook.addWorksheet('Student ID Updates')
  const semesterLabel = semester ? `semester-${semester}${section ? `-section-${section}` : ''}` : graduated === 'true' ? 'graduates' : 'all-semesters'
  const fileName = `student-id-update-template-${sanitizeFilenamePart(semesterLabel)}.xlsx`

  worksheet.columns = [
    { header: 'currentStudentId', key: 'currentStudentId', width: 20 },
    { header: 'newStudentId', key: 'newStudentId', width: 20 },
    { header: 'studentName', key: 'studentName', width: 28 },
    { header: 'department', key: 'department', width: 18 },
    { header: 'semester', key: 'semester', width: 12 },
    { header: 'section', key: 'section', width: 12 }
  ]

  students.forEach((user) => {
    worksheet.addRow({
      currentStudentId: sanitizeXlsxCell(user.student?.rollNumber || ''),
      newStudentId: '',
      studentName: sanitizeXlsxCell(user.name),
      department: sanitizeXlsxCell(user.student?.department || ''),
      semester: user.student?.semester,
      section: sanitizeXlsxCell(user.student?.section || '')
    })
  })

  worksheet.getRow(1).font = { bold: true }
  worksheet.views = [{ state: 'frozen', ySplit: 1 }]

  result.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  result.header('Content-Disposition', `attachment; filename="${fileName}"`)
  await workbook.xlsx.write(result)
  result.end()
}

const resolveStudentIdUpdateColumns = (/** @type {unknown[]} */ headers = []) => {
  const normalizedHeaders = headers.map((value) => normalizeSpreadsheetHeader(value))
  const findColumn = (/** @type {string | string[]} */ aliases) => {
    const index = normalizedHeaders.findIndex((header) => aliases.includes(header))
    return index >= 0 ? index + 1 : null
  }

  return {
    currentStudentId: findColumn(['currentstudentid', 'oldstudentid', 'currentid', 'oldid', 'studentid', 'rollnumber', 'rollno']),
    newStudentId: findColumn(['newstudentid', 'newid', 'updatedstudentid', 'updatedid'])
  }
}

// Bounds for the Student ID update sheet. rowCount and cellCount follow the
// last populated position, so one stray far-away cell would otherwise make the
// loops below visit millions of empty rows or cells.
const MAX_STUDENT_ID_UPDATE_ROWS = 5000
const MAX_STUDENT_ID_UPDATE_COLUMNS = 50
const TOO_MANY_ID_UPDATE_ROWS_MESSAGE = `The uploaded file has too many rows. Split it into files of at most ${MAX_STUDENT_ID_UPDATE_ROWS} updates.`
const TOO_MANY_ID_UPDATE_COLUMNS_MESSAGE = 'The uploaded file has too many columns. Remove stray cells to the right of the data.'

const buildStudentIdUpdateRowsFromWorksheet = (/** @type {ExcelJS.Worksheet} */ worksheet) => {
  if (Math.max(worksheet.rowCount || 0, worksheet.actualRowCount || 0) > MAX_STUDENT_ID_UPDATE_ROWS + 1) {
    throw new Error(TOO_MANY_ID_UPDATE_ROWS_MESSAGE)
  }

  const headerRow = worksheet.getRow(1)
  if (headerRow.cellCount > MAX_STUDENT_ID_UPDATE_COLUMNS) {
    throw new Error(TOO_MANY_ID_UPDATE_COLUMNS_MESSAGE)
  }
  const headers = Array.from({ length: headerRow.cellCount }, (_, index) => headerRow.getCell(index + 1).text)
  const columns = resolveStudentIdUpdateColumns(headers)

  if (!columns.currentStudentId || !columns.newStudentId) {
    throw new Error('Missing required columns: currentStudentId, newStudentId')
  }

  const rows = []
  for (let rowNumber = 2; rowNumber <= worksheet.rowCount; rowNumber += 1) {
    const row = worksheet.getRow(rowNumber)
    const currentStudentId = normalizeStudentIdValue(row.getCell(columns.currentStudentId).text)
    const newStudentId = normalizeStudentIdValue(row.getCell(columns.newStudentId).text)

    if (currentStudentId || newStudentId) {
      rows.push({ rowNumber, currentStudentId, newStudentId })
    }
  }

  return rows
}

/**
 * Reads an uploaded spreadsheet from whichever storage holds it. With S3 the
 * upload's path is an API URL, not a local file, so it is fetched by name.
 * @param {string} filePath
 * @param {string | undefined} fileName
 */
const readUploadedSpreadsheet = async (filePath, fileName) => {
  const storedBuffer = fileName && typeof getFileBuffer === 'function' ? await getFileBuffer(fileName) : null
  return storedBuffer || fs.promises.readFile(filePath)
}

const loadStudentIdUpdateRows = async (/** @type {string} */ filePath, /** @type {string} */ originalName, /** @type {string | undefined} */ fileName) => {
  const extension = path.extname(String(originalName || filePath)).toLowerCase()
  if (extension !== '.csv' && extension !== '.xlsx') {
    throw new Error('Please upload a CSV or XLSX file')
  }
  const buffer = await readUploadedSpreadsheet(filePath, fileName)
  // Compression bombs and oversized sheets are rejected before the workbook
  // is built in memory.
  const worksheet = await readBoundedFirstSheet({
    buffer,
    extension,
    maxRows: MAX_STUDENT_ID_UPDATE_ROWS,
    maxColumns: MAX_STUDENT_ID_UPDATE_COLUMNS,
    messages: { rows: TOO_MANY_ID_UPDATE_ROWS_MESSAGE, columns: TOO_MANY_ID_UPDATE_COLUMNS_MESSAGE }
  })
  if (!worksheet) {
    throw new Error('The uploaded file does not contain any worksheet data')
  }

  return buildStudentIdUpdateRowsFromWorksheet(worksheet)
}

const buildStudentIdUpdateError = (/** @type {number} */ rowNumber, /** @type {string} */ message, /** @type {{currentStudentId?: string, newStudentId?: string}} */ row = {}) => ({
  rowNumber,
  currentStudentId: row.currentStudentId || '',
  newStudentId: row.newStudentId || '',
  message
})

// The uploaded sheet is only an input. It is deleted, from local disk or S3,
// together with its registry row, whether the update succeeds or fails.
const bulkUpdateStudentIds = async (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context, result = createServiceResponder()) => {
  try {
    return await applyStudentIdUpdatesFromUpload(context, result)
  } finally {
    await disposeTemporaryUpload(context.file)
  }
}

const applyStudentIdUpdatesFromUpload = async (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context, /** @type {import('../utils/serviceResult').ServiceResponder} */ result) => {
  if (!context.file?.path) {
    return result.withStatus(400, { message: 'Please upload a CSV or XLSX file' })
  }

  let rows
  try {
    rows = await loadStudentIdUpdateRows(context.file.path, context.file.originalname, context.file.filename)
  } catch (error) {
    return result.withStatus(400, { message: errorInfo(error).message || 'Unable to read uploaded file' })
  }

  if (rows.length === 0) {
    return result.withStatus(400, { message: 'No Student ID updates found in the uploaded file' })
  }

  /** @type {ReturnType<typeof buildStudentIdUpdateError>[]} */
  const failures = []
  const seenCurrentIds = new Set()
  const seenNewIds = new Set()
  /**
   * @type {{ rowNumber: number; currentStudentId: string; newStudentId: string; }[]}
   */
  const candidateRows = []

  rows.forEach((row) => {
    if (!row.currentStudentId) {
      failures.push(buildStudentIdUpdateError(row.rowNumber, 'Current Student ID is required', row))
      return
    }

    if (!row.newStudentId) {
      failures.push(buildStudentIdUpdateError(row.rowNumber, 'New Student ID is required', row))
      return
    }

    if (row.currentStudentId === row.newStudentId) {
      return
    }

    if (seenCurrentIds.has(row.currentStudentId)) {
      failures.push(buildStudentIdUpdateError(row.rowNumber, 'Current Student ID appears more than once in this file', row))
      return
    }

    if (seenNewIds.has(row.newStudentId)) {
      failures.push(buildStudentIdUpdateError(row.rowNumber, 'New Student ID appears more than once in this file', row))
      return
    }

    seenCurrentIds.add(row.currentStudentId)
    seenNewIds.add(row.newStudentId)
    candidateRows.push(row)
  })

  if (candidateRows.length === 0 && failures.length === 0) {
    return result.ok({
      message: 'No Student ID changes were needed.',
      summary: { processed: rows.length, updated: 0, failed: 0 },
      failures: []
    })
  }

  const currentIds = candidateRows.map((row) => row.currentStudentId)
  const newIds = candidateRows.map((row) => row.newStudentId)
  const [currentStudents, conflictingStudents] = await Promise.all([
    prisma.student.findMany({
      where: { rollNumber: { in: currentIds } },
      select: {
        id: true,
        rollNumber: true,
        department: true,
        user: {
          select: {
            id: true,
            deletedAt: true
          }
        }
      }
    }),
    prisma.student.findMany({
      where: { rollNumber: { in: newIds } },
      select: { id: true, rollNumber: true }
    })
  ])
  const currentStudentMap = new Map(currentStudents.map((student) => [student.rollNumber, student]))
  const conflictingStudentMap = new Map(conflictingStudents.map((student) => [student.rollNumber, student]))
  const coordinatorDepartments = getCoordinatorDepartments(context)

  candidateRows.forEach((row) => {
    const student = currentStudentMap.get(row.currentStudentId)
    if (!student || student.user?.deletedAt) {
      failures.push(buildStudentIdUpdateError(row.rowNumber, 'Current Student ID was not found', row))
      return
    }

    if (coordinatorDepartments.length > 0 && !coordinatorDepartments.includes(student.department || "")) {
      failures.push(buildStudentIdUpdateError(row.rowNumber, 'You can only update students in your own department', row))
      return
    }

    const conflict = conflictingStudentMap.get(row.newStudentId)
    if (conflict && conflict.id !== student.id) {
      failures.push(buildStudentIdUpdateError(row.rowNumber, 'New Student ID already exists', row))
    }
  })

  if (failures.length > 0) {
    return result.withStatus(400, {
      message: 'Student ID update file has validation errors. No changes were applied.',
      summary: { processed: rows.length, updated: 0, failed: failures.length },
      failures
    })
  }

  await prisma.$transaction(candidateRows.map((row) => prisma.student.update({
    where: { rollNumber: row.currentStudentId },
    data: { rollNumber: row.newStudentId }
  })))

  await recordAuditLog({
    actorId: context.user.id,
    actorRole: context.user.role,
    action: 'STUDENT_IDS_BULK_UPDATED',
    entityType: 'Student',
    entityId: context.user.id,
    metadata: {
      updated: candidateRows.length
    }
  })

  result.ok({
    message: `${candidateRows.length} Student ID${candidateRows.length === 1 ? '' : 's'} updated successfully.`,
    summary: { processed: rows.length, updated: candidateRows.length, failed: 0 },
    failures: []
  })
}

// ================================
// CREATE COORDINATOR
// ================================
/**
 * @param {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} context - The request context passed by controllerAdapter
 * @param {import('../utils/serviceResult').ServiceResponder} [result] - The serviceResult responder
 * @returns {Promise<import('../utils/serviceResult').ServiceResult | void>} Service result
 */
const createCoordinator = async (context, result = createServiceResponder()) => {
    const { name, email, password, phone, address, department } = context.body
  const normalizedEmail = normalizeEmail(email)
  const normalizedDepartment = department?.trim() || null
  const sanitizedName = sanitizePlainText(name)
  const sanitizedPhone = sanitizeOptionalPlainText(phone)
  const sanitizedAddress = sanitizeOptionalPlainText(address)

  const existingUser = await prisma.user.findUnique({ where: { email: normalizedEmail } })
  if (existingUser && !existingUser.deletedAt) {
    return result.withStatus(400, { message: 'Email already exists' })
  }

  if (normalizedDepartment) {
    const validDepartment = await ensureDepartmentExists(normalizedDepartment)
    if (!validDepartment) {
      return result.withStatus(400, { message: 'Please select a valid department' })
    }
  }

  const hashedPassword = await hashPassword(password)

  const user = await prisma.$transaction(async (tx) => {
    await releaseDeletedUserEmail(tx, existingUser)

    return tx.user.create({
      data: {
        name: sanitizedName,
        email: normalizedEmail,
        password: hashedPassword,
        role: 'COORDINATOR',
        phone: sanitizedPhone,
        address: sanitizedAddress,
        coordinator: {
          create: { department: normalizedDepartment }
        }
      },
      include: { coordinator: true }
    })
  })
  clearStatsCache()

  if (!user.coordinator) throw new Error('Created coordinator profile is missing')
  result.withStatus(201, {
    message: 'Coordinator created successfully!',
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      department: user.coordinator.department
    }
  })

  await recordAuditLog({
    actorId: context.user.id,
    actorRole: context.user.role,
    action: 'USER_CREATED',
    entityType: 'User',
    entityId: user.id,
    metadata: {
      role: user.role,
      department: user.coordinator.department
    }
  })
}

// ================================
// CREATE GATEKEEPER
// ================================
/**
 * @param {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} context - The request context passed by controllerAdapter
 * @param {import('../utils/serviceResult').ServiceResponder} [result] - The serviceResult responder
 * @returns {Promise<import('../utils/serviceResult').ServiceResult | void>} Service result
 */
const createGatekeeper = async (context, result = createServiceResponder()) => {
    const { name, email, password, phone, address, department } = context.body
  const normalizedEmail = normalizeEmail(email)
  const normalizedDepartment = department?.trim() || context.coordinator?.department || null
  const sanitizedName = sanitizePlainText(name)
  const sanitizedPhone = sanitizeOptionalPlainText(phone)
  const sanitizedAddress = sanitizeOptionalPlainText(address)

  const existingUser = await prisma.user.findUnique({ where: { email: normalizedEmail } })
  if (existingUser && !existingUser.deletedAt) {
    return result.withStatus(400, { message: 'Email already exists' })
  }

  if (normalizedDepartment) {
    const validDepartment = await ensureDepartmentExists(normalizedDepartment)
    if (!validDepartment) {
      return result.withStatus(400, { message: 'Please select a valid department' })
    }
  }

  const candidateUser = {
    role: 'GATEKEEPER',
    gatekeeper: {
      department: normalizedDepartment
    }
  }
  if (!coordinatorCanManageUser(context, candidateUser)) {
    return result.withStatus(403, { message: 'Coordinators can only create gatekeepers in their own department' })
  }

  const hashedPassword = await hashPassword(password)

  const user = await prisma.$transaction(async (tx) => {
    await releaseDeletedUserEmail(tx, existingUser)

    return tx.user.create({
      data: {
        name: sanitizedName,
        email: normalizedEmail,
        password: hashedPassword,
        role: 'GATEKEEPER',
        phone: sanitizedPhone,
        address: sanitizedAddress,
        gatekeeper: {
          create: {
            department: normalizedDepartment
          }
        }
      }
    })
  })
  clearStatsCache()

  result.withStatus(201, {
    message: 'Gatekeeper created successfully!',
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      department: normalizedDepartment
    }
  })

  await recordAuditLog({
    actorId: context.user.id,
    actorRole: context.user.role,
    action: 'USER_CREATED',
    entityType: 'User',
    entityId: user.id,
    metadata: {
      role: user.role,
      department: normalizedDepartment
    }
  })
}

// ================================
// CREATE INSTRUCTOR
// ================================
/**
 * @param {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} context - The request context passed by controllerAdapter
 * @param {import('../utils/serviceResult').ServiceResponder} [result] - The serviceResult responder
 * @returns {Promise<import('../utils/serviceResult').ServiceResult | void>} Service result
 */
const createInstructor = async (context, result = createServiceResponder()) => {
    const { name, email, password, phone, address, department, departments } = context.body
  const normalizedEmail = normalizeEmail(email)
  const sanitizedName = sanitizePlainText(name)
  const sanitizedPhone = sanitizeOptionalPlainText(phone)
  const sanitizedAddress = sanitizeOptionalPlainText(address)

  const existingUser = await prisma.user.findUnique({ where: { email: normalizedEmail } })
  if (existingUser) {
    return result.withStatus(400, { message: 'Email already exists' })
  }

  const instructorDepartments = await resolveInstructorDepartmentsInput({ department, departments })
  if (!instructorDepartments?.primaryDepartment) {
    return result.withStatus(400, { message: 'Please select at least one valid department' })
  }

  const coordinatorDepartments = getCoordinatorDepartments(context)
  if (
    coordinatorDepartments.length > 0 &&
    !instructorDepartments.departments.every((value) => coordinatorDepartments.includes(value))
  ) {
    return result.withStatus(403, { message: 'Coordinators can only create instructors in their own department' })
  }

  const hashedPassword = await hashPassword(password)

  const user = await prisma.user.create({
    data: {
      name: sanitizedName,
      email: normalizedEmail,
      password: hashedPassword,
      role: 'INSTRUCTOR',
      phone: sanitizedPhone,
      address: sanitizedAddress,
      instructor: {
        create: {
          department: instructorDepartments.primaryDepartment,
          departmentMemberships: {
            create: instructorDepartments.departments.map((departmentName) => ({
              department: {
                connect: { name: departmentName }
              }
            }))
          }
        }
      }
    },
    include: { instructor: { include: instructorDepartmentMembershipInclude } }
  })
  const createdInstructor = addInstructorDepartments(user.instructor)
  if (!createdInstructor) throw new Error("Created instructor profile is missing")
  clearStatsCache()

  result.withStatus(201, {
    message: 'Instructor created successfully!',
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      department: createdInstructor.department,
      departments: createdInstructor.departments
    }
  })

  await recordAuditLog({
    actorId: context.user.id,
    actorRole: context.user.role,
    action: 'USER_CREATED',
    entityType: 'User',
    entityId: user.id,
    metadata: {
      role: user.role,
      department: createdInstructor.department,
      departments: createdInstructor.departments
    }
  })

}

// ================================
// CREATE STUDENT
// ================================
/**
 * @param {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} context - The request context passed by controllerAdapter
 * @param {import('../utils/serviceResult').ServiceResponder} [result] - The serviceResult responder
 * @returns {Promise<import('../utils/serviceResult').ServiceResult | void>} Service result
 */
const createStudent = async (context, result = createServiceResponder()) => {
    const { name, email, studentId, phone, address, semester, section, department } = context.body
  const normalizedDepartment = department?.trim() || null
  const normalizedStudentId = studentId.trim().toUpperCase()
  const normalizedEmail = email.trim().toLowerCase()
  const normalizedSection = normalizeSectionValue(section)

  // Authorize and validate before touching any existing account.
  if (normalizedDepartment) {
    const validDepartment = await ensureDepartmentExists(normalizedDepartment)
    if (!validDepartment) {
      return result.withStatus(400, { message: 'Please select a valid department' })
    }
  }

  const coordinatorDepartments = getCoordinatorDepartments(context)
  if (coordinatorDepartments.length > 0 && !coordinatorDepartments.includes(normalizedDepartment)) {
    return result.withStatus(403, { message: 'Coordinators can only create students in their own department' })
  }

  const validSection = await hasDepartmentSection({
    department: normalizedDepartment,
    semester: semester || 1,
    section: normalizedSection
  })

  if (!validSection) {
    return result.withStatus(400, { message: 'Please create this section under the selected department and semester first' })
  }

  await releaseArchivedStudentIdentifiers(prisma, {
    emails: [normalizedEmail],
    studentIds: [normalizedStudentId],
    allowedDepartments: context.user?.role === 'COORDINATOR' ? coordinatorDepartments : null
  })

  const [existingUser, existingStudent] = await Promise.all([
    prisma.user.findUnique({ where: { email: normalizedEmail } }),
    prisma.student.findUnique({ where: { rollNumber: normalizedStudentId } })
  ])
  if (existingUser) {
    return result.withStatus(400, { message: 'Student email already exists' })
  }

  if (existingStudent) {
    return result.withStatus(400, { message: 'Student ID already exists' })
  }

  const { user, temporaryPassword, emailVerificationToken } = await createStudentAccountRecord({
    name,
    email: normalizedEmail,
    studentId: normalizedStudentId,
    phone,
    address,
    semester: semester || 1,
    section: normalizedSection,
    department: normalizedDepartment
  })
  if (!user.student) throw new Error("Created student profile is missing")
  const welcomeEmailSent = await sendStudentWelcomeEmail({
    name: user.name,
    email: user.email,
    temporaryPassword,
    userId: user.id,
    emailVerificationToken
  })
  clearStatsCache()

  result.withStatus(201, {
    message: welcomeEmailSent
      ? 'Student created and enrolled in matching semester subjects successfully!'
      : 'Student created successfully, but the welcome email could not be delivered.',
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      rollNumber: user.student.rollNumber,
      semester: user.student.semester
    },
    welcomeEmailSent
  })

  await recordAuditLog({
    actorId: context.user.id,
    actorRole: context.user.role,
    action: 'USER_CREATED',
    entityType: 'User',
    entityId: user.id,
    metadata: {
      role: user.role,
      department: user.student.department,
      semester: user.student.semester,
      section: user.student.section,
      mustChangePassword: true
    }
  })

}

// ================================
// UPDATE USER
// ================================
/**
 * @param {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} context - The request context passed by controllerAdapter
 * @param {import('../utils/serviceResult').ServiceResponder} [result] - The serviceResult responder
 * @returns {Promise<import('../utils/serviceResult').ServiceResult | void>} Service result
 */
const updateUser = async (context, result = createServiceResponder()) => {
    const { id } = context.params
  const { name, phone, address, department, departments, semester, section, studentId } = context.body
  const normalizedDepartment = department?.trim() || null
  const normalizedStudentId = studentId === undefined ? undefined : studentId.trim().toUpperCase()
  const sanitizedName = name === undefined ? undefined : sanitizePlainText(name)
  const sanitizedPhone = phone === undefined ? undefined : sanitizeOptionalPlainText(phone)
  const sanitizedAddress = address === undefined ? undefined : sanitizeOptionalPlainText(address)
  const normalizedSection = section === undefined ? undefined : normalizeSectionValue(section)
  const hasInstructorDepartmentUpdate = (
    Object.prototype.hasOwnProperty.call(context.body, 'department') ||
    Object.prototype.hasOwnProperty.call(context.body, 'departments')
  )

  const user = await prisma.user.findFirst({
    where: { id, deletedAt: null },
    select: {
      id: true,
      role: true,
      student: {
        select: {
          id: true,
          rollNumber: true,
          semester: true,
          section: true,
          department: true,
          isGraduated: true
        }
      },
      instructor: {
        select: {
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
      coordinator: {
        select: {
          department: true
        }
      },
      // The department scope check needs it for gatekeeper accounts.
      gatekeeper: {
        select: { department: true }
      }
    }
  })
  if (!user) {
    return result.withStatus(404, { message: 'User not found' })
  }

  if (!isCoordinatorInstructorDepartmentUpdate(context, user, hasInstructorDepartmentUpdate) && !coordinatorCanManageUser(context, user)) {
    return result.withStatus(403, { message: 'You can only manage users in your own department' })
  }

  if (normalizedDepartment && user.role !== 'INSTRUCTOR') {
    const validDepartment = await ensureDepartmentExists(normalizedDepartment)
    if (!validDepartment) {
      return result.withStatus(400, { message: 'Please select a valid department' })
    }
  }

  const userUpdateData = omitUndefined({
    name: sanitizedName,
    phone: sanitizedPhone,
    address: sanitizedAddress
  })

  // The instructor-membership path lets a coordinator add their own department
  // to an instructor outside it. It must not also edit that instructor's
  // contact details.
  if (Object.keys(userUpdateData).length > 0 && !coordinatorControlsAccount(context, user)) {
    return result.withStatus(403, { message: coordinatorCanManageUser(context, user) ? ACCOUNT_OUTSIDE_SCOPE_MESSAGE : 'You can only manage users in your own department' })
  }

  // Validate every requested change before writing any of them.
  let instructorDepartments = user.role === 'INSTRUCTOR' && hasInstructorDepartmentUpdate
    ? await resolveInstructorDepartmentsInput({ department, departments })
    : null

  if (user.role === 'INSTRUCTOR' && hasInstructorDepartmentUpdate) {
    if (!instructorDepartments?.primaryDepartment) {
      return result.withStatus(400, { message: 'Please select at least one valid department' })
    }

    const coordinatorDepartments = getCoordinatorDepartments(context)
    if (
      coordinatorDepartments.length > 0 &&
      context.user?.role === 'COORDINATOR'
    ) {
      const currentInstructorDepartments = normalizeDepartmentList([
        ...getInstructorDepartments(user.instructor),
        user.instructor?.department
      ])
      const requestedDepartments = instructorDepartments.departments
      const addedDepartments = requestedDepartments.filter((value) => !currentInstructorDepartments.includes(value))
      const removedDepartments = currentInstructorDepartments.filter((value) => !requestedDepartments.includes(value))

      if (
        addedDepartments.some((value) => !coordinatorDepartments.includes(value)) ||
        removedDepartments.some((value) => !coordinatorDepartments.includes(value))
      ) {
        return result.withStatus(403, { message: 'You can only manage your own department assignments for instructors' })
      }

      // The first department sent becomes the primary one. A coordinator may
      // move the primary only from a department they manage, or one being
      // removed, to one they manage; a reordered list does not otherwise
      // change another department's instructor's affiliation.
      const currentPrimary = user.instructor?.department || null
      const requestedPrimary = instructorDepartments.primaryDepartment
      const keptDepartments = instructorDepartments.departments
      const currentPrimaryKept = Boolean(currentPrimary && keptDepartments.includes(currentPrimary))
      const mayMovePrimary = coordinatorDepartments.includes(requestedPrimary) &&
        (!currentPrimaryKept || coordinatorDepartments.includes(/** @type {string} */ (currentPrimary)))
      if (requestedPrimary !== currentPrimary && !mayMovePrimary) {
        const primary = currentPrimaryKept
          ? /** @type {string} */ (currentPrimary)
          : keptDepartments.find((value) => coordinatorDepartments.includes(value)) || requestedPrimary
        instructorDepartments = {
          departments: [primary, ...keptDepartments.filter((value) => value !== primary)],
          primaryDepartment: primary
        }
      }
    }
  }

  if (user.role === 'COORDINATOR' && normalizedDepartment !== null && getCoordinatorDepartments(context).length > 0) {
    return result.withStatus(403, { message: 'You can only manage users in your own department' })
  }

  if (user.role === 'STUDENT') {
    const coordinatorDepartments = getCoordinatorDepartments(context)
    if (coordinatorDepartments.length > 0 && normalizedDepartment && !coordinatorDepartments.includes(normalizedDepartment)) {
      return result.withStatus(403, { message: 'You can only manage users in your own department' })
    }

    if (semester !== undefined && semester > MAX_STUDENT_SEMESTER) {
      return result.withStatus(400, { message: `Semester must be between 1 and ${MAX_STUDENT_SEMESTER}` })
    }

    if (normalizedStudentId && normalizedStudentId !== user.student?.rollNumber) {
      const existingStudent = await prisma.student.findUnique({
        where: { rollNumber: normalizedStudentId },
        select: { id: true }
      })

      if (existingStudent && existingStudent.id !== user.student?.id) {
        return result.withStatus(400, { message: 'Student ID already exists' })
      }
    }

    const nextDepartment = normalizedDepartment ?? user.student?.department
    const nextSemester = semester ?? user.student?.semester
    const nextSection = normalizedSection === undefined ? user.student?.section : normalizedSection

    if (nextSection) {
      const validSection = await hasDepartmentSection({
        department: nextDepartment,
        semester: nextSemester,
        section: nextSection
      })

      if (!validSection) {
        return result.withStatus(400, { message: 'Please choose a section that exists for the selected department and semester' })
      }
    }
  }

  if (instructorDepartments?.primaryDepartment) {
    const departmentsChanged = await prisma.$transaction(async (tx) => {
      // A coordinator's choice of primary department was made against the
      // instructor's departments as read above. They are locked and read
      // again here: if an administrator changed them since, writing this
      // request would restore what it replaced, so it is refused instead.
      if (context.user?.role === 'COORDINATOR') {
        const [locked] = /** @type {{ id: string, department: string | null }[]} */ (await tx.$queryRaw`
          SELECT "id", "department" FROM "Instructor" WHERE "userId" = ${id} FOR UPDATE`)
        const memberships = locked
          ? await tx.instructorDepartmentMembership.findMany({ where: { instructorId: locked.id }, select: { department: { select: { name: true } } } })
          : []
        const sameList = (/** @type {string[]} */ left, /** @type {string[]} */ right) => (
          JSON.stringify([...left].sort()) === JSON.stringify([...right].sort())
        )
        if (!locked || (locked.department || null) !== (user.instructor?.department || null) ||
          !sameList(memberships.map((membership) => membership.department.name), getInstructorDepartments(user.instructor))) {
          return true
        }
      }
      const updatedInstructor = await tx.instructor.update({
        where: { userId: id },
        data: {
          department: instructorDepartments.primaryDepartment
        },
        select: { id: true }
      })

      await syncInstructorDepartmentMemberships(
        tx,
        updatedInstructor.id,
        instructorDepartments.departments
      )
      return false
    })
    if (departmentsChanged) {
      return result.withStatus(409, { message: "This instructor's departments changed while you were editing. Reload and try again." })
    }
  }

  // Written after the department check, so a refused request changes nothing.
  const updatedUser = Object.keys(userUpdateData).length > 0
    ? await prisma.user.update({
        where: { id },
        data: userUpdateData,
        select: PUBLIC_USER_SELECT
      })
    : user

  if (user.role === 'COORDINATOR' && normalizedDepartment !== null) {
    await prisma.coordinator.update({
      where: { userId: id },
      data: { department: normalizedDepartment }
    })
  }

  if (user.role === 'STUDENT') {
    const shouldResetGraduation = semester !== undefined

    // The cohort change and the enrollments it implies commit together.
    await prisma.$transaction(async (tx) => {
      const updatedStudent = await tx.student.update({
        where: { userId: id },
        data: omitUndefined({
          rollNumber: normalizedStudentId,
          semester,
          section: normalizedSection,
          department: normalizedDepartment ?? undefined,
          ...(shouldResetGraduation
            ? {
                isGraduated: false,
                graduationYear: null,
                graduatedAt: null
              }
            : {})
        })
      })

      await reconcileStudentCohort({
        studentId: updatedStudent.id,
        before: user.student,
        after: updatedStudent
      }, tx)
    })
  }

  result.ok({ message: 'User updated successfully!', user: updatedUser })

  await recordAuditLog({
    actorId: context.user.id,
    actorRole: context.user.role,
    action: 'USER_UPDATED',
    entityType: 'User',
    entityId: id,
    metadata: {
      role: user.role,
      department: normalizedDepartment,
      semester,
      section,
      studentId: normalizedStudentId
    }
  })

}

// ================================
// TOGGLE USER STATUS (enable/disable)
// ================================
/**
 * Enables or disables a managed user after scope checks and revokes access
 * tokens when disabling the account.
 * @param {ReturnType<typeof import("../utils/controllerAdapter").buildServiceContext>} context - Toggle-status request context.
 * @param {import('../utils/serviceResult').ServiceResponder} [result] - Service result responder.
 * @returns {Promise<import('../utils/serviceResult').ServiceResult | void>} Service result.
 */
const toggleUserStatus = async (context, result = createServiceResponder()) => {
    const { id } = context.params

  const user = await prisma.user.findFirst({
    where: { id, deletedAt: null },
    select: {
      id: true,
      role: true,
      isActive: true,
      email: true,
      student: {
        select: { department: true }
      },
      instructor: {
        select: {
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
      coordinator: {
        select: { department: true }
      },
      gatekeeper: {
        select: { department: true }
      }
    }
  })

  if (!user) {
    return result.withStatus(404, { message: 'User not found' })
  }

  if (user.id === context.user.id) {
    return result.withStatus(400, { message: 'You cannot disable yourself' })
  }

  if (!coordinatorCanManageUser(context, user)) {
    return result.withStatus(403, { message: 'You can only manage users in your own department' })
  }

  if (!coordinatorControlsAccount(context, user)) {
    return result.withStatus(403, { message: ACCOUNT_OUTSIDE_SCOPE_MESSAGE })
  }

  const writeStatus = (/** @type {any} */ client) => client.user.updateMany({
    where: {
      id,
      isActive: user.isActive
    },
    // Disabling ends every session: refresh tokens issued before now must not
    // work again if the account is enabled later.
    data: user.isActive
      ? { isActive: false, sessionsRevokedAt: new Date() }
      : { isActive: true }
  })
  // Attendance and grades are written only for active students, under the
  // enrollment lock in shared mode. Disabling a student takes it exclusively,
  // so a write already past that check commits first instead of landing after.
  const updateResult = user.isActive && user.student
    ? await withEnrollmentLock(prisma, writeStatus)
    : await writeStatus(prisma)

  if (updateResult.count === 0) {
    return result.withStatus(409, {
      message: 'User status changed before this request could be applied. Please refresh and try again.'
    })
  }

  const updatedUser = await prisma.user.findFirst({
    where: { id, deletedAt: null },
    select: {
      id: true,
      isActive: true
    }
  })

  if (!updatedUser) return result.withStatus(409, { message: "User changed before the status could be confirmed. Please refresh." })
  result.ok({
    message: `User ${updatedUser.isActive ? 'enabled' : 'disabled'} successfully!`,
    isActive: updatedUser.isActive
  })

  if (!updatedUser.isActive) {
    await prisma.refreshToken.updateMany({
      where: { userId: id, revokedAt: null },
      data: { revokedAt: new Date() }
    })
    await revokeAllAccessTokensForUser(id)
  }

  await recordAuditLog({
    actorId: context.user.id,
    actorRole: context.user.role,
    action: updatedUser.isActive ? 'USER_ENABLED' : 'USER_DISABLED',
    entityType: 'User',
    entityId: id,
    metadata: {
      role: user.role
    }
  })

}

// ================================
// DELETE USER
// ================================
/**
 * @param {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} context - The request context passed by controllerAdapter
 * @param {import('../utils/serviceResult').ServiceResponder} [result] - The serviceResult responder
 * @returns {Promise<import('../utils/serviceResult').ServiceResult | void>} Service result
 */
const deleteUser = async (context, result = createServiceResponder()) => {
    const { id } = context.params

  const user = await prisma.user.findFirst({
    where: { id, deletedAt: null },
    include: {
      student: true,
      instructor: {
        include: instructorDepartmentMembershipInclude
      },
      coordinator: true,
      gatekeeper: true
    }
  })
  if (!user) {
    return result.withStatus(404, { message: 'User not found' })
  }

  if (user.id === context.user.id) {
    return result.withStatus(400, { message: 'You cannot delete yourself' })
  }

  if (!coordinatorCanManageUser(context, user)) {
    return result.withStatus(403, { message: 'You can only manage users in your own department' })
  }

  if (!coordinatorControlsAccount(context, user)) {
    return result.withStatus(403, { message: ACCOUNT_OUTSIDE_SCOPE_MESSAGE })
  }

  if (user.role === 'ADMIN') {
    const adminCount = await prisma.user.count({
      where: { role: 'ADMIN', deletedAt: null }
    })

    if (adminCount <= 1) {
      return result.withStatus(400, { message: 'You cannot delete the last admin user' })
    }
  }

  await prisma.$transaction(async (tx) => {
    // Removing a student's enrollments is a roster change: like every other
    // one it takes the enrollment lock exclusively, so an attendance or grade
    // write already past its enrollment check commits before the student goes.
    if (user.student) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('trilearn:enrollment'))`
    }
    const deletedAt = new Date()

    await tx.user.update({
      where: { id },
      data: {
        deletedAt,
        email: buildDeletedEmail(user, deletedAt)
      }
    })

    if (user.student && tx.subjectEnrollment) {
      await tx.subjectEnrollment.deleteMany({
        where: { studentId: user.student.id }
      })
    }

    // Revoke all active sessions for the deleted user
    await tx.refreshToken.updateMany({
      where: { userId: user.id, revokedAt: null },
      data: { revokedAt: deletedAt }
    })

    // Also revoke the current access token from Redis if available
    await revokeAllAccessTokensForUser(user.id, { throwOnFailure: true })
  })
  clearStatsCache()

  result.ok({ message: 'User deleted successfully!' })

  await recordAuditLog({
    actorId: context.user.id,
    actorRole: context.user.role,
    action: 'USER_DELETED',
    entityType: 'User',
    entityId: id,
    metadata: {
      role: user.role,
      email: user.email
    }
  })

}

/**
 * @param {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} context - The request context passed by controllerAdapter
 * @param {import('../utils/serviceResult').ServiceResponder} [result] - The serviceResult responder
 * @returns {Promise<import('../utils/serviceResult').ServiceResult | void>} Service result
 */
const bulkAssignStudentSection = async (context, result = createServiceResponder()) => {
    const { userIds, department, semester, section } = context.body
  const normalizedDepartment = normalizeDepartmentValue(department)
  const normalizedSection = normalizeSectionValue(section)

  const validDepartment = await ensureDepartmentExists(normalizedDepartment)
  if (!validDepartment) {
    return result.withStatus(400, { message: 'Please select a valid department' })
  }

  const coordinatorDepartments = getCoordinatorDepartments(context)
  if (coordinatorDepartments.length > 0 && !coordinatorDepartments.includes(normalizedDepartment)) {
    return result.withStatus(403, { message: 'You can only manage students in your own department' })
  }

  const validSection = await hasDepartmentSection({
    department: normalizedDepartment,
    semester,
    section: normalizedSection
  })
  if (!validSection) {
    return result.withStatus(400, { message: 'Please choose a section configured for the selected department and semester' })
  }

  const targetUsers = await prisma.user.findMany({
    where: {
      id: { in: userIds },
      role: 'STUDENT',
      deletedAt: null
    },
    select: {
      id: true,
      role: true,
      student: {
        select: {
          id: true,
          department: true,
          semester: true,
          section: true,
          isGraduated: true
        }
      }
    }
  })

  if (targetUsers.length !== userIds.length) {
    return result.withStatus(400, { message: 'Some selected users are missing or not student accounts' })
  }

  const blockedUser = targetUsers.find((user) => !coordinatorCanManageUser(context, user))
  if (blockedUser) {
    return result.withStatus(403, { message: 'You can only manage students in your own department' })
  }

  const updatedStudents = await prisma.$transaction(async (tx) => {
    const updates = []

    for (const targetUser of targetUsers) {
      const updatedStudent = await tx.student.update({
        where: { userId: targetUser.id },
        data: {
          department: normalizedDepartment,
          semester,
          section: normalizedSection,
          isGraduated: false,
          graduationYear: null,
          graduatedAt: null
        },
        select: {
          id: true,
          userId: true,
          department: true,
          semester: true,
          section: true
        }
      })

      await reconcileStudentCohort({
        studentId: updatedStudent.id,
        before: targetUser.student,
        after: { ...updatedStudent, isGraduated: false }
      }, tx)

      updates.push(updatedStudent)
    }

    return updates
  })

  result.ok({
    message: `Updated sections for ${updatedStudents.length} student${updatedStudents.length === 1 ? '' : 's'}.`,
    updated: updatedStudents.length
  })

  await recordAuditLog({
    actorId: context.user.id,
    actorRole: context.user.role,
    action: 'STUDENT_SECTION_BULK_ASSIGNED',
    entityType: 'Student',
    metadata: {
      userIds,
      department: normalizedDepartment,
      semester,
      section: normalizedSection
    }
  })
}

/**
 * @param {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} context - The request context passed by controllerAdapter
 * @param {import('../utils/serviceResult').ServiceResponder} [result] - The serviceResult responder
 * @returns {Promise<import('../utils/serviceResult').ServiceResult | void>} Service result
 */
const promoteStudentSemester = async (context, result = createServiceResponder()) => {
    const { id } = context.params

  const user = await prisma.user.findFirst({
    where: { id, deletedAt: null },
    select: {
      id: true,
      role: true,
      name: true,
      student: {
        select: {
          id: true,
          semester: true,
          department: true,
          isGraduated: true,
          graduationYear: true
        }
      }
    }
  })

  if (!user || user.role !== 'STUDENT' || !user.student) {
    return result.withStatus(404, { message: 'Student not found' })
  }

  if (!coordinatorCanManageUser(context, user)) {
    return result.withStatus(403, { message: 'You can only manage users in your own department' })
  }

  if (user.student.isGraduated) {
    return result.withStatus(400, { message: `Student already graduated in ${user.student.graduationYear || 'the recorded year'}` })
  }

  if (user.student.semester >= MAX_STUDENT_SEMESTER) {
    const graduatedAt = new Date()
    const graduationYear = getGraduationYear(graduatedAt)
    const graduatedStudent = await prisma.student.update({
      where: { userId: id },
      data: {
        isGraduated: true,
        graduationYear,
        graduatedAt
      },
      select: {
        id: true,
        semester: true,
        department: true,
        section: true,
        rollNumber: true,
        isGraduated: true,
        graduationYear: true,
        graduatedAt: true
      }
    })

    result.ok({
      message: `${user.name} marked as graduated for ${graduationYear}.`,
      student: graduatedStudent
    })

    await recordAuditLog({
      actorId: context.user.id,
      actorRole: context.user.role,
      action: 'STUDENT_GRADUATED',
      entityType: 'Student',
      entityId: graduatedStudent.id,
      metadata: {
        userId: id,
        finalSemester: user.student.semester,
        graduationYear,
        department: graduatedStudent.department
      }
    })

    return
  }

  const nextSemester = user.student.semester + 1
  const updatedStudent = await prisma.$transaction(async (tx) => {
    const promoted = await tx.student.update({
      where: { userId: id },
      data: {
        semester: nextSemester,
        isGraduated: false,
        graduationYear: null,
        graduatedAt: null
      },
      select: {
        id: true,
        semester: true,
        department: true,
        section: true,
        rollNumber: true,
        isGraduated: true,
        graduationYear: true
      }
    })

    await reconcileStudentCohort({
      studentId: promoted.id,
      before: null,
      after: promoted
    }, tx)
    return promoted
  })

  result.ok({
    message: `Student promoted to semester ${updatedStudent.semester} successfully!`,
    student: updatedStudent
  })

  await recordAuditLog({
    actorId: context.user.id,
    actorRole: context.user.role,
    action: 'STUDENT_SEMESTER_PROMOTED',
    entityType: 'Student',
    entityId: updatedStudent.id,
    metadata: {
      userId: id,
      previousSemester: user.student.semester,
      newSemester: updatedStudent.semester,
      department: updatedStudent.department
    }
  })
}

module.exports = {
  getAllUsers,
  getUsers: getAllUsers,
  exportStudents,
  exportStudentIdUpdateTemplate,
  bulkUpdateStudentIds,
  getUserById,
  createCoordinator,
  createGatekeeper,
  createInstructor,
  createStudent,
  createUser: createStudent,
  updateUser,
  toggleUserStatus,
  suspendUser: toggleUserStatus,
  unsuspendUser: toggleUserStatus,
  deleteUser,
  bulkAssignStudentSection,
  promoteStudentSemester
}


