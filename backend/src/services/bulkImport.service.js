const { errorInfo } = require('../utils/errorInfo')
const { createServiceResponder } = require('../utils/serviceResult')
const prisma = require('../utils/prisma')
const crypto = require('crypto')
const fs = require('fs')
const { getFileBuffer } = require('../utils/fileStorage')
const path = require('path')
const logger = require('../utils/logger')
const { recordAuditLog } = require('../utils/audit')
const { sendMail } = require('../utils/mailer')
const { welcomeTemplate } = require('../utils/emailTemplates')
const {
  buildEmailVerificationUrl,
  createEmailVerificationToken
} = require('../utils/emailVerification')
const { hashPassword, generateTemporaryPassword } = require('../utils/security')
const { sanitizePlainText, sanitizeXlsxCell } = require('../utils/sanitize')
const { clearStatsCache } = require('../utils/statsCache')
const {
  BULK_STUDENT_IMPORT_JOB,
  notificationQueue
} = require('../jobs/notificationQueue')
const {
  sanitizeOptionalPlainText,
  releaseArchivedStudentIdentifiers
} = require('../utils/adminHelpers')
const { normalizeDepartmentList } = require('../utils/instructorDepartments')
const { readBoundedFirstSheet, isSheetLimitError } = require('../utils/boundedSheet')
const { disposeTemporaryUpload, STUDENT_IMPORT_UPLOAD } = require('../utils/temporaryUploads')

/** @typedef {{rowNumber: number, name: string, email: string, studentId: string, phone: string, address: string, department: string, semester: string, section: string}} ImportRow */
/** @typedef {Omit<ImportRow, 'phone' | 'address' | 'semester'> & {phone: string | null, address: string | null, semester: number}} NormalizedRow */
/** @typedef {Pick<NormalizedRow, 'rowNumber' | 'name' | 'email' | 'studentId' | 'department' | 'semester' | 'section'> & {id: string, status: string, temporaryPassword: string, emailVerificationToken: string, welcomeEmailSent: boolean}} CreatedRow */
const MAX_STUDENT_SEMESTER = 8
// Hard ceiling on rows parsed from an uploaded workbook. xlsx is zip-compressed,
// so a small file can decompress into millions of rows (decompression bomb);
// reject oversized sheets before materialising them into memory.
const MAX_IMPORT_ROWS = 5000
// Real import templates have under a dozen columns. A wider header means a
// stray cell far to the right, which would make every row read that many cells.
const MAX_IMPORT_COLUMNS = 50
const WELCOME_EMAIL_SEND_DELAY_MS = 1200
const WELCOME_EMAIL_RATE_LIMIT_RETRY_DELAY_MS = 2500
const WELCOME_EMAIL_MAX_ATTEMPTS = 3
const sanitizeImportedSpreadsheetText = (/** @type {unknown} */ value) => sanitizeXlsxCell(sanitizePlainText(value))
const sanitizeImportedOptionalText = (/** @type {unknown} */ value) => {
  const sanitized = sanitizeImportedSpreadsheetText(value)
  return sanitized || null
}


const normalizeImportHeader = (/** @type {unknown} */ value) => String(value || '')
  .trim()
  .toLowerCase()
  .replace(/[^a-z0-9]/g, '')

const STUDENT_IMPORT_HEADER_ALIASES = {
  name: ['name', 'fullname', 'studentname'],
  email: ['email', 'studentemail', 'personalemail'],
  studentId: ['studentid', 'rollnumber', 'rollno', 'roll'],
  phone: ['phone', 'mobile', 'mobilenumber'],
  address: ['address', 'temporaryaddress'],
  department: ['department', 'departmentname'],
  semester: ['semester', 'sem'],
  section: ['section']
}

const resolveStudentImportColumns = (/** @type {unknown[]} */ headerValues = []) => {
  const normalizedHeaders = headerValues.map((/** @type {unknown} */ value) => normalizeImportHeader(value))

  return Object.entries(STUDENT_IMPORT_HEADER_ALIASES).reduce((acc, [field, aliases]) => {
    const columnIndex = normalizedHeaders.findIndex((header) => aliases.includes(header))
    if (columnIndex >= 0) {
      acc[field] = columnIndex + 1
    }
    return acc
  }, /** @type {Record<string, number>} */ ({}))
}

const buildStudentImportRowsFromTable = (/** @type {unknown[]} */ headerValues = [], /** @type {unknown[][]} */ dataRows = []) => {
  const columns = resolveStudentImportColumns(headerValues)
  const requiredColumns = ['name', 'email', 'studentId', 'department', 'semester', 'section']
  const missingColumns = requiredColumns.filter((field) => !columns[field])

  if (missingColumns.length > 0) {
    throw new Error(`Missing required columns: ${missingColumns.join(', ')}`)
  }

  const getValue = (/** @type {unknown[]} */ rowValues, /** @type {string} */ field) => {
    const columnIndex = columns[field]
    return columnIndex ? rowValues[columnIndex - 1] : ''
  }

  return dataRows.reduce((/** @type {ImportRow[]} */ rows, rowValues, rowIndex) => {
    const entry = {
      rowNumber: rowIndex + 2,
      name: sanitizeImportedSpreadsheetText(getValue(rowValues, 'name')),
      email: sanitizeImportedSpreadsheetText(getValue(rowValues, 'email')),
      studentId: sanitizeImportedSpreadsheetText(getValue(rowValues, 'studentId')),
      phone: sanitizeImportedSpreadsheetText(getValue(rowValues, 'phone')),
      address: sanitizeImportedSpreadsheetText(getValue(rowValues, 'address')),
      department: sanitizeImportedSpreadsheetText(getValue(rowValues, 'department')),
      semester: sanitizeImportedSpreadsheetText(getValue(rowValues, 'semester')),
      section: sanitizeImportedSpreadsheetText(getValue(rowValues, 'section'))
    }

    const hasData = Object.entries(entry).some(([key, value]) => (
      key !== 'rowNumber' && value && String(value).trim() !== ''
    ))
    if (hasData) {
      rows.push(entry)
    }

    return rows
  }, /** @type {ImportRow[]} */ ([]))
}

const TOO_MANY_IMPORT_ROWS_MESSAGE = `The uploaded file has too many rows. Split the import into files of at most ${MAX_IMPORT_ROWS} students.`
const TOO_MANY_IMPORT_COLUMNS_MESSAGE = `The uploaded file has too many columns. Keep the import to at most ${MAX_IMPORT_COLUMNS} columns and remove stray cells to the right of the data.`

const assertImportRowCountWithinLimit = (/** @type {number} */ rowCount) => {
  if (Number(rowCount) > MAX_IMPORT_ROWS + 1) {
    throw new Error(TOO_MANY_IMPORT_ROWS_MESSAGE)
  }
}

const assertImportColumnCountWithinLimit = (/** @type {number} */ columnCount) => {
  if (Number(columnCount) > MAX_IMPORT_COLUMNS) {
    throw new Error(TOO_MANY_IMPORT_COLUMNS_MESSAGE)
  }
}

const buildStudentImportRowsFromExcelWorksheet = (/** @type {import('exceljs').Worksheet} */ worksheet) => {
  // rowCount is the last row number, populated or not, and includes the
  // header row, hence the +1 allowance in the guard.
  assertImportRowCountWithinLimit(Math.max(worksheet.rowCount || 0, worksheet.actualRowCount || 0))

  const headerRow = worksheet.getRow(1)
  assertImportColumnCountWithinLimit(headerRow.cellCount)
  const headerValues = Array.from({ length: headerRow.cellCount }, (_, index) => headerRow.getCell(index + 1).text)
  const dataRows = []
  const lastRowNumber = Math.min(worksheet.rowCount, MAX_IMPORT_ROWS + 1)

  for (let rowNumber = 2; rowNumber <= lastRowNumber; rowNumber += 1) {
    const row = worksheet.getRow(rowNumber)
    dataRows.push(Array.from({ length: headerRow.cellCount }, (_, index) => row.getCell(index + 1).text))
  }

  return buildStudentImportRowsFromTable(headerValues, dataRows)
}

const loadStudentImportRows = async (/** @type {string} */ filePath, /** @type {string} */ originalName, /** @type {string} */ fileName) => {
  const extension = path.extname(String(originalName || filePath)).toLowerCase()
  if (extension !== '.csv' && extension !== '.xlsx') {
    throw new Error('Please upload a CSV or XLSX file')
  }
  const storedBuffer = fileName && typeof getFileBuffer === 'function' ? await getFileBuffer(fileName) : null
  const buffer = storedBuffer || await fs.promises.readFile(filePath)

  /** @type {import('exceljs').Worksheet | null} */
  let worksheet
  try {
    // Compression bombs and oversized sheets are rejected before the
    // workbook is built in memory.
    worksheet = await readBoundedFirstSheet({
      buffer,
      extension,
      maxRows: MAX_IMPORT_ROWS,
      maxColumns: MAX_IMPORT_COLUMNS,
      messages: { rows: TOO_MANY_IMPORT_ROWS_MESSAGE, columns: TOO_MANY_IMPORT_COLUMNS_MESSAGE }
    })
  } catch (readError) {
    if (extension === '.csv' || isSheetLimitError(readError)) throw readError
    logger.warn('Student import XLSX parse failed', {
      message: errorInfo(readError).message,
      fileName: originalName
    })
    throw new Error('Unable to read the XLSX file. Please save/export it as a real .xlsx workbook or use the CSV template from this import dialog.')
  }

  if (!worksheet) {
    throw new Error('The uploaded file does not contain any worksheet data')
  }

  return buildStudentImportRowsFromExcelWorksheet(worksheet)
}

const buildDepartmentLookup = async () => {
  const departments = await prisma.department.findMany({
    select: {
      name: true,
      code: true
    }
  })

  return departments.reduce((acc, department) => {
    acc[normalizeDepartmentValue(department.name).toLowerCase()] = department.name
    acc[normalizeDepartmentValue(department.code).toLowerCase()] = department.name
    return acc
  }, /** @type {Record<string, string>} */ ({}))
}

const buildStudentImportError = (/** @type {number} */ rowNumber, /** @type {string} */ message, /** @type {{name?: string, email?: string, studentId?: string}} */ student) => ({
  rowNumber,
  status: 'failed',
  name: student?.name || '',
  email: student?.email || '',
  studentId: student?.studentId || '',
  message
})

const getStudentImportSubjectFilter = (/** @type {number} */ semester, /** @type {string | null} */ department) => ({
  semester,
  OR: [
    { department: null },
    { department: '' },
    ...(department ? [{ department }] : [])
  ]
})

const normalizeDepartmentValue = (/** @type {string} */ value) => String(value || '').trim()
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

/** @param {{department: string, semester: number, section: string | null}} input */
const sectionScopeKey = ({ department, semester, section }) => (
  `${normalizeDepartmentValue(department).toLowerCase()}::${Number(semester)}::${normalizeSectionValue(section) || ''}`
)

const getCoordinatorDepartments = (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context) => {
  if (context?.user?.role !== 'COORDINATOR') {
    return []
  }

  return normalizeDepartmentList([
    ...(Array.isArray(context.coordinator?.departments) ? context.coordinator.departments : []),
    context.coordinator?.department
  ])
}

const wait = (/** @type {number | undefined} */ ms) => new Promise((resolve) => {
  setTimeout(resolve, ms)
})

const isRateLimitedEmailError = (/** @type {unknown} */ error) => (
  /too many requests|rate limit/i.test(String(errorInfo(error).message || ''))
)

/** @param {{row: {email: string, id: string}, subject: string, html: string, text: string}} input */
const sendWelcomeEmailWithRetry = async ({ row, subject, html, text }) => {
  for (let attempt = 1; attempt <= WELCOME_EMAIL_MAX_ATTEMPTS; attempt += 1) {
    try {
      await sendMail({ to: row.email, subject, html, text })
      return true
    } catch (emailError) {
      if (attempt < WELCOME_EMAIL_MAX_ATTEMPTS && isRateLimitedEmailError(emailError)) {
        await wait(WELCOME_EMAIL_RATE_LIMIT_RETRY_DELAY_MS * attempt)
        continue
      }

      logger.error('Welcome email failed', {
        message: errorInfo(emailError).message,
        stack: errorInfo(emailError).stack,
        userId: row.id,
        attempt
      })
      return false
    }
  }

  return false
}

class ImportActorChangedError extends Error {}

/**
 * Checks, inside the transaction that creates the accounts, that the actor
 * may still import into these departments. The rows are read FOR SHARE, so a
 * role, suspension, deletion or department change waits for this import to
 * commit instead of landing between the check and the writes. Parsing and
 * password hashing happen before this, and can take long enough for that to
 * matter.
 * @param {import('@prisma/client').Prisma.TransactionClient} tx
 * @param {any} context
 */
const assertImportActorUnderLock = async (tx, context) => {
  const userId = context?.user?.id
  const role = context?.user?.role
  if (!userId || !tx.$queryRaw) return
  const [account] = /** @type {{ role: string, isActive: boolean, deletedAt: Date | null }[]} */ (
    await tx.$queryRaw`SELECT "role", "isActive", "deletedAt" FROM "User" WHERE "id" = ${userId} FOR SHARE`
  )
  if (!account || !account.isActive || account.deletedAt || account.role !== role) {
    throw new ImportActorChangedError('Student import cancelled: the account that queued it is no longer allowed to import students')
  }
  if (role !== 'COORDINATOR') return
  const [coordinator] = /** @type {{ department: string | null }[]} */ (
    await tx.$queryRaw`SELECT "department" FROM "Coordinator" WHERE "userId" = ${userId} FOR SHARE`
  )
  const current = normalizeDepartmentValue(coordinator?.department || '')
  const allowed = normalizeDepartmentList([
    ...(Array.isArray(context.coordinator?.departments) ? context.coordinator.departments : []),
    context.coordinator?.department
  ])
  if (!current || !allowed.includes(current)) {
    throw new ImportActorChangedError('Student import cancelled: the coordinator has changed department since the import was queued')
  }
}

/**
 * Handles import students business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const processStudentImportFile = async (context, result = createServiceResponder()) => {
  const uploadedFilePath = context.file?.path

  try {
    if (!context.file?.path) {
      return result.withStatus(400, { message: 'Please upload a CSV or XLSX file to import students' })
    }

    let importedRows
    try {
      importedRows = await loadStudentImportRows(context.file.path, context.file.originalname, context.file.filename)
    } catch (error) {
      return result.withStatus(400, {
        message: errorInfo(error).message || 'Unable to read the uploaded student import file'
      })
    }
    if (importedRows.length === 0) {
      return result.withStatus(400, { message: 'The uploaded file does not contain any student rows' })
    }

    const departmentSectionDelegate = getDepartmentSectionDelegate()
    const [departmentLookup, configuredSections] = await Promise.all([
      buildDepartmentLookup(),
      departmentSectionDelegate
        ? departmentSectionDelegate.findMany({
            select: {
              semester: true,
              section: true,
              department: {
                select: { name: true }
              }
            }
          })
        : Promise.resolve([])
    ])

    const sectionScopeSet = new Set(
      configuredSections.map((entry) => sectionScopeKey({
        department: entry.department?.name,
        semester: entry.semester,
        section: entry.section
      }))
    )
    const coordinatorDepartments = getCoordinatorDepartments(context)
    const seenEmails = new Set()
    const seenStudentIds = new Set()
    /** @type {NormalizedRow[]} */
    const normalizedRows = []
    const failures = []

    importedRows.forEach((row) => {
      const importedName = sanitizeImportedSpreadsheetText(row.name)
      const importedEmail = sanitizeImportedSpreadsheetText(row.email)
      const importedStudentId = sanitizeImportedSpreadsheetText(row.studentId)
      const importedDepartment = sanitizeImportedSpreadsheetText(row.department)
      const importedSection = sanitizeImportedSpreadsheetText(row.section)
      const normalizedEmail = importedEmail.trim().toLowerCase()
      const normalizedStudentId = importedStudentId.trim().toUpperCase()
      const normalizedDepartmentKey = normalizeDepartmentValue(importedDepartment).toLowerCase()
      const resolvedDepartment = departmentLookup[normalizedDepartmentKey] || null
      const semester = Number.parseInt(row.semester, 10)
      const sanitizedName = importedName
      const sanitizedPhone = sanitizeImportedOptionalText(row.phone)
      const sanitizedAddress = sanitizeImportedOptionalText(row.address)
      const sanitizedSection = normalizeSectionValue(importedSection)

      if (!sanitizedName || sanitizedName.length < 2) {
        failures.push(buildStudentImportError(row.rowNumber, 'Name must be at least 2 characters long', row))
        return
      }

      if (!/\S+@\S+\.\S+/.test(normalizedEmail)) {
        failures.push(buildStudentImportError(row.rowNumber, 'Email must be a valid email address', row))
        return
      }

      if (!normalizedStudentId) {
        failures.push(buildStudentImportError(row.rowNumber, 'Student ID is required', row))
        return
      }

      if (!resolvedDepartment) {
        failures.push(buildStudentImportError(row.rowNumber, 'Department must match an existing department name or code', row))
        return
      }

      if (coordinatorDepartments.length > 0 && !coordinatorDepartments.includes(resolvedDepartment)) {
        failures.push(buildStudentImportError(row.rowNumber, 'Coordinators can only import students in their own department', row))
        return
      }

      if (!Number.isInteger(semester) || semester < 1 || semester > MAX_STUDENT_SEMESTER) {
        failures.push(buildStudentImportError(row.rowNumber, `Semester must be a number between 1 and ${MAX_STUDENT_SEMESTER}`, row))
        return
      }

      if (!sanitizedSection || sanitizedSection.length < 1) {
        failures.push(buildStudentImportError(row.rowNumber, 'Section is required', row))
        return
      }

      const configuredSectionKey = sectionScopeKey({
        department: resolvedDepartment,
        semester,
        section: sanitizedSection
      })

      if (departmentSectionDelegate && !sectionScopeSet.has(configuredSectionKey)) {
        failures.push(buildStudentImportError(row.rowNumber, 'Section is not configured for this department and semester', row))
        return
      }

      if (seenEmails.has(normalizedEmail)) {
        failures.push(buildStudentImportError(row.rowNumber, 'This email is duplicated in the import file', row))
        return
      }

      if (seenStudentIds.has(normalizedStudentId)) {
        failures.push(buildStudentImportError(row.rowNumber, 'This student ID is duplicated in the import file', row))
        return
      }

      seenEmails.add(normalizedEmail)
      seenStudentIds.add(normalizedStudentId)

      normalizedRows.push({
        rowNumber: row.rowNumber,
        name: sanitizedName,
        email: normalizedEmail,
        studentId: normalizedStudentId,
        phone: sanitizedPhone,
        address: sanitizedAddress,
        department: resolvedDepartment,
        semester,
        section: sanitizedSection
      })
    })

    const rowsToCreate = [...normalizedRows]

    /** @type {CreatedRow[]} */
    let created = []

    if (rowsToCreate.length > 0) {
      try {
        const preparedRows = await Promise.all(rowsToCreate.map(async (row) => {
          const temporaryPassword = generateTemporaryPassword()
          const hashedPassword = await hashPassword(temporaryPassword)
          const emailVerification = createEmailVerificationToken()

          return {
            ...row,
            userId: crypto.randomUUID(),
            studentProfileId: crypto.randomUUID(),
            temporaryPassword,
            hashedPassword,
            emailVerificationToken: emailVerification.token,
            emailVerificationTokenHash: emailVerification.tokenHash,
            emailVerificationExpiry: emailVerification.expiresAt
          }
        }))

        const { createdRows, conflictFailures } = await prisma.$transaction(async (tx) => {
          await assertImportActorUnderLock(tx, context)
          await releaseArchivedStudentIdentifiers(tx, {
            emails: preparedRows.map((row) => row.email),
            studentIds: preparedRows.map((row) => row.studentId),
            allowedDepartments: context?.user?.role === 'COORDINATOR' ? coordinatorDepartments : null
          })

          const [existingUsers, existingStudents] = await Promise.all([
            tx.user.findMany({
              where: {
                email: { in: preparedRows.map((row) => row.email) }
              },
              select: { email: true }
            }),
            tx.student.findMany({
              where: {
                rollNumber: { in: preparedRows.map((row) => row.studentId) }
              },
              select: { rollNumber: true }
            })
          ])

          const existingEmails = new Set(existingUsers.map((user) => user.email.toLowerCase()))
          const existingStudentIds = new Set(existingStudents.map((student) => student.rollNumber.toUpperCase()))
          /** @type {ReturnType<typeof buildStudentImportError>[]} */
          const conflictFailures = []
          /**
           * @type {typeof preparedRows}
           */
          const insertableRows = []

          preparedRows.forEach((row) => {
            if (existingEmails.has(row.email)) {
              conflictFailures.push(buildStudentImportError(row.rowNumber, 'An account already exists with this email address', row))
              return
            }

            if (existingStudentIds.has(row.studentId)) {
              conflictFailures.push(buildStudentImportError(row.rowNumber, 'Student ID already exists', row))
              return
            }

            insertableRows.push(row)
          })

          if (insertableRows.length === 0) {
            return { createdRows: [], conflictFailures }
          }

          const uniqueSemesterDepartments = Array.from(new Map(
            insertableRows.map((row) => [
              `${row.semester}::${row.department || ''}`,
              { semester: row.semester, department: row.department || null }
            ])
          ).values())

          // Read the subjects under the lock every roster writer takes, so a
          // cohort change committed meanwhile is the one these rows join.
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('trilearn:enrollment'))`
          const subjectGroups = await Promise.all(uniqueSemesterDepartments.map(async ({ semester, department }) => {
            const subjects = await tx.subject.findMany({
              where: getStudentImportSubjectFilter(semester, department),
              select: { id: true }
            })

            return /** @type {[string, {id: string}[]]} */ ([`${semester}::${department || ''}`, subjects])
          }))

          const subjectMap = new Map(subjectGroups)

          await tx.user.createMany({
            data: insertableRows.map((row) => ({
              id: row.userId,
              name: row.name,
              email: row.email,
              password: row.hashedPassword,
              role: 'STUDENT',
              phone: row.phone,
              address: row.address,
              mustChangePassword: true,
              profileCompleted: false,
              emailVerified: false,
              emailVerificationToken: row.emailVerificationTokenHash,
              emailVerificationExpiry: row.emailVerificationExpiry
            }))
          })

          await tx.student.createMany({
            data: insertableRows.map((row) => ({
              id: row.studentProfileId,
              userId: row.userId,
              rollNumber: row.studentId,
              semester: row.semester,
              section: row.section,
              department: row.department
            }))
          })

          const enrollmentRows = insertableRows.flatMap((row) => (
            (subjectMap.get(`${row.semester}::${row.department || ''}`) || []).map((subject) => ({
              subjectId: subject.id,
              studentId: row.studentProfileId
            }))
          ))

          if (enrollmentRows.length > 0) {
            await tx.subjectEnrollment.createMany({
              data: enrollmentRows,
              skipDuplicates: true
            })
          }

          return {
            createdRows: insertableRows.map((row) => ({
              rowNumber: row.rowNumber,
              status: 'created',
              id: row.userId,
              name: row.name,
              email: row.email,
              studentId: row.studentId,
              department: row.department,
              semester: row.semester,
              section: row.section,
              temporaryPassword: row.temporaryPassword,
              emailVerificationToken: row.emailVerificationToken,
              welcomeEmailSent: false
            })),
            conflictFailures
          }
        })

        created = createdRows
        failures.push(...conflictFailures)

        for (const [index, row] of created.entries()) {
          if (index > 0) {
            await wait(WELCOME_EMAIL_SEND_DELAY_MS)
          }

          const { subject, html, text } = welcomeTemplate({
            name: row.name,
            email: row.email,
            tempPassword: row.temporaryPassword,
            verificationUrl: buildEmailVerificationUrl(row.emailVerificationToken)
          })

          const wasSent = await sendWelcomeEmailWithRetry({ row, subject, html, text })
          if (wasSent) {
            row.welcomeEmailSent = true
          }
        }
      } catch (error) {
        // A cancelled import fails the job, as the check before parsing does.
        if (error instanceof ImportActorChangedError) throw error
        rowsToCreate.forEach((row) => {
          failures.push(buildStudentImportError(row.rowNumber, errorInfo(error).message || 'Unable to create the student accounts', row))
        })
      }
    }

    if (created.length > 0) {
      clearStatsCache()

      await recordAuditLog({
        actorId: context.user.id,
        actorRole: context.user.role,
        action: 'USER_BULK_IMPORTED',
        entityType: 'User',
        metadata: {
          importedStudents: created.length,
          failedRows: failures.length
        }
      })
    }

    result.withStatus(created.length > 0 ? 201 : 400, {
      message: created.length > 0
        ? 'Student import completed.'
        : 'No student accounts were created from the uploaded file.',
      summary: {
        processed: importedRows.length,
        created: created.length,
        failed: failures.length
      },
      created: created.map(({ temporaryPassword: _temporaryPassword, emailVerificationToken: _emailVerificationToken, ...row }) => row),
      failures
    })
  }  finally {
    if (uploadedFilePath && !context.keepUploadForRetry) {
      await cleanupStudentImportUpload(context.file)
    }
  }
}

const cleanupStudentImportUpload = async (/** @type {{path?: string, filename?: string} | null | undefined} */ file) => disposeTemporaryUpload(file)

const buildStudentImportJobPayload = (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context) => {
  if (!context.file) throw new Error('Import file is required')
  return ({
  file: {
    path: context.file.path,
    originalname: context.file.originalname,
    filename: context.file.filename,
    mimetype: context.file.mimetype,
    size: context.file.size
  },
  user: context.user
    ? {
        id: context.user.id,
        role: context.user.role
      }
    : null,
  coordinator: context.coordinator
    ? {
        id: context.coordinator.id,
        department: context.coordinator.department,
        departments: context.coordinator.departments
      }
    : null
})
}

const importStudents = async (/** @type {ReturnType<typeof import("../utils/controllerAdapter").buildServiceContext>} */ context, result = createServiceResponder()) => {
  if (!context.file?.path) {
    return result.withStatus(400, { message: 'Please upload a CSV or XLSX file to import students' })
  }

  try {
    // The input is claimed for the job before it is queued, so the stale-upload
    // sweep leaves it alone however long the job waits.
    const jobId = crypto.randomUUID()
    if (context.file.filename && prisma.uploadedFile?.updateMany) {
      await prisma.uploadedFile.updateMany({
        where: { fileName: path.basename(String(context.file.filename)), entityType: null },
        data: { entityType: STUDENT_IMPORT_UPLOAD, entityId: jobId }
      })
    }
    const job = await notificationQueue.add(BULK_STUDENT_IMPORT_JOB, buildStudentImportJobPayload(context), {
      jobId,
      removeOnComplete: 100,
      removeOnFail: 500
    })

    if (job) {
      return result.withStatus(202, {
        message: 'Student import queued.',
        jobId: String(job.id),
        statusUrl: `/api/v1/admin/users/student-import/${job.id}`
      })
    }
  } catch (error) {
    logger.error('Student import queue failed', {
      message: errorInfo(error).message,
      stack: errorInfo(error).stack
    })

    await disposeTemporaryUpload(context.file)
    return result.withStatus(503, { message: 'Student import queue is temporarily unavailable. Please try again shortly.' })
  }

  return processStudentImportFile(context, result)
}

/**
 * The job may run some time after it was queued. Load the account again so an
 * import from someone who has since been disabled, changed role, or moved to
 * another department is refused instead of running with the old rights.
 * @param {ReturnType<typeof buildStudentImportJobPayload>} payload
 */
const loadCurrentImportActor = async (payload) => {
  const queuedBy = payload.user
  const account = queuedBy?.id
    ? await prisma.user.findUnique({
        where: { id: queuedBy.id },
        select: { id: true, role: true, isActive: true, deletedAt: true, coordinator: { select: { id: true, department: true } } }
      })
    : null

  // A deleted account keeps isActive, so deletedAt is checked as well.
  if (!account || !account.isActive || account.deletedAt || account.role !== queuedBy?.role) {
    throw new Error('Student import cancelled: the account that queued it is no longer allowed to import students')
  }

  if (account.role === 'ADMIN') {
    return { user: { id: account.id, role: account.role }, coordinator: null }
  }

  if (account.role !== 'COORDINATOR') {
    throw new Error('Student import cancelled: the account that queued it is no longer allowed to import students')
  }

  const currentDepartment = normalizeDepartmentValue(account.coordinator?.department || '')
  const queuedDepartments = normalizeDepartmentList([
    ...(Array.isArray(payload.coordinator?.departments) ? payload.coordinator.departments : []),
    payload.coordinator?.department
  ])
  if (!currentDepartment || !queuedDepartments.includes(currentDepartment)) {
    throw new Error('Student import cancelled: the coordinator has changed department since the import was queued')
  }

  return {
    user: { id: account.id, role: account.role },
    coordinator: { id: account.coordinator?.id, department: currentDepartment, departments: [currentDepartment] }
  }
}

const processStudentImportJob = async (/** @type {ReturnType<typeof buildStudentImportJobPayload>} */ payload) => {
  const actor = await loadCurrentImportActor(payload)
  const result = createServiceResponder()
  await processStudentImportFile({
    file: payload.file,
    keepUploadForRetry: true,
    user: actor.user,
    coordinator: actor.coordinator
  }, result)

  const serviceResult = result.toServiceResult()
  if (!serviceResult || (serviceResult.statusCode || 200) >= 400) {
    const error = Object.assign(new Error(errorInfo(serviceResult?.body).message || 'Student import failed'), { result: serviceResult?.body })
    throw error
  }

  return serviceResult.body
}

/**
 * A coordinator sees the students an import created only while they still
 * manage the department it ran for. One who has since moved department keeps
 * the outcome counts but not the names, emails and IDs.
 * @param {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} context
 * @param {any} jobData
 */
const canSeeImportedStudents = (context, jobData) => {
  if (context.user?.role === 'ADMIN') return true
  const currentDepartments = getCoordinatorDepartments(context)
  const jobDepartments = normalizeDepartmentList([
    ...(Array.isArray(jobData?.coordinator?.departments) ? jobData.coordinator.departments : []),
    jobData?.coordinator?.department
  ])
  return jobDepartments.length > 0 && jobDepartments.every((department) => currentDepartments.includes(department))
}

const withoutStudentRows = (/** @type {any} */ jobResult) => (
  jobResult ? { message: jobResult.message, summary: jobResult.summary } : null
)

const getStudentImportJob = async (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context, result = createServiceResponder()) => {
  const jobId = String(context.params.jobId || '').trim()
  if (!jobId) {
    return result.withStatus(400, { message: 'Job id is required' })
  }

  const job = await notificationQueue.getJob(jobId)
  if (!job || job.name !== BULK_STUDENT_IMPORT_JOB ||
    !context.user || (context.user.role !== 'ADMIN' &&
      (context.user.role !== 'COORDINATOR' || job.data?.user?.id !== context.user.id))) {
    return result.withStatus(404, { message: 'Student import job not found' })
  }

  const state = await job.getState()
  const jobResult = state === 'completed' ? job.returnvalue || null : null
  return result.ok({
    id: String(job.id),
    state,
    progress: job.progress,
    failedReason: job.failedReason || null,
    result: canSeeImportedStudents(context, job.data) ? jobResult : withoutStudentRows(jobResult)
  })
}

module.exports = {
  cleanupStudentImportUpload,
  importStudents,
  getStudentImportJob,
  processStudentImportJob,
  processStudentImportFile
}

