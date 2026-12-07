const { createServiceResponder } = require('../utils/serviceResult')
const prisma = require('../utils/prisma')
const { errorInfo } = require('../utils/errorInfo')
const { buildUploadedFileUrl } = require('../utils/fileStorage')
const { attachUploadedFileToEntity } = require('../utils/uploadRecords')
const { lockSubjectAuthority } = require('../utils/subjectLock')
const { getPagination } = require('../utils/pagination')
const ExcelJS = require('exceljs')
const PDFDocument = require('pdfkit')
const { sanitizePlainText, sanitizeXlsxCell } = require('../utils/sanitize')

const resolveAssignmentManager = async (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context, /** @type {string} */ subjectId) => {
  const { user, instructor } = context
  const subject = await prisma.subject.findUnique({
    where: { id: subjectId },
    include: {
      instructor: {
        include: {
          user: { select: { name: true, email: true } }
        }
      }
    }
  })

  if (!subject) {
    return { error: { status: 404, message: 'Subject not found' } }
  }

  if (user.role === 'COORDINATOR' || user.role === 'ADMIN') {
    if (!subject.instructorId) {
      return { error: { status: 400, message: 'Assign an instructor to this subject before managing assignments' } }
    }

    return { subject, instructorId: subject.instructorId }
  }

  if (!instructor) {
    return { error: { status: 403, message: 'Instructor profile not found' } }
  }

  if (!subject.instructorId) {
    return { error: { status: 403, message: 'Assign an instructor to this subject before managing assignments' } }
  }

  if (subject.instructorId !== instructor.id) {
    return { error: { status: 403, message: 'You can only manage assignments for your assigned subjects' } }
  }

  return { subject, instructorId: instructor.id }
}

const ensureAssignmentViewer = (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context, /** @type {{instructorId: string, subject?: {department: string | null, instructorId?: string | null}}} */ assignment, /** @type {import('../utils/serviceResult').ServiceResponder} */ result) => {
  if (context.user.role === 'ADMIN') {
    return true
  }

  if (context.user.role === 'INSTRUCTOR') {
    // The subject's current instructor, not whoever created the assignment.
    if (!context.instructor?.id || assignment.subject?.instructorId !== context.instructor.id) {
      result.withStatus(403, { message: 'You can only view assignments for your assigned subjects' })
      return false
    }

    return true
  }

  if (context.user.role === 'COORDINATOR') {
    if (!context.coordinator?.department) {
      result.withStatus(403, { message: 'Coordinator department is not configured yet' })
      return false
    }

    if (!assignment.subject?.department || assignment.subject.department !== context.coordinator.department) {
      result.withStatus(403, { message: 'You can only view assignments for subjects in your department' })
      return false
    }
  }

  return true
}

const sanitizeFilenamePart = (/** @type {string} */ value) => String(value || 'report')
  .replace(/[^a-z0-9-_]+/gi, '-')
  .replace(/-+/g, '-')
  .replace(/^-|-$/g, '')
  .toLowerCase()

const parseOptionalDate = (/** @type {string | number | Date} */ value) => {
  if (!value) return null
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

/** @returns {{error: {status: number, message: string}, status?: undefined} | {status: import("@prisma/client").SubmissionStatus, error?: undefined}} */
const getAssignmentSubmissionStatus = (/** @type {{ title: string; description: string; id: string; createdAt: Date; subjectId: string; instructorId: string; totalMarks: number; dueDate: Date; extendedDueDate: Date | null; questionPdfUrl: string | null; }} */ assignment, now = new Date()) => {
  const dueDate = new Date(assignment.dueDate)
  const extendedDueDate = assignment.extendedDueDate ? new Date(assignment.extendedDueDate) : null
  const finalDeadline = extendedDueDate || dueDate

  if (now > finalDeadline) {
    return { error: { status: 400, message: 'Assignment submission deadline has passed' } }
  }

  if (extendedDueDate && now > dueDate && now <= extendedDueDate) {
    return { status: 'EXTENDED' }
  }

  return { status: 'SUBMITTED' }
}

const getSubmissionViewForRole = (/** @type {import('@prisma/client').Submission} */ submission, /** @type {string} */ role) => {
  if (role === 'STUDENT') {
    return {
      id: submission.id,
      assignmentId: submission.assignmentId,
      studentId: submission.studentId,
      fileUrl: submission.fileUrl,
      note: submission.note,
      feedback: submission.feedback,
      submittedAt: submission.submittedAt,
      isExtended: submission.isExtended,
      status: submission.status
    }
  }

  return submission
}

const buildAssignmentExportRows = (/** @type {{ totalMarks: number, submissions: (import('@prisma/client').Submission & { student: { rollNumber: string, user: { name: string, email: string } } })[] }} */ assignment) => (
  assignment.submissions.map((submission) => ({
    studentName: submission.student?.user?.name || 'Unknown Student',
    rollNumber: submission.student?.rollNumber || '-',
    email: submission.student?.user?.email || '-',
    submittedAt: submission.submittedAt,
    status: submission.status,
    obtainedMarks: submission.obtainedMarks ?? null,
    totalMarks: assignment.totalMarks,
    feedback: submission.feedback || '',
    percentage: submission.obtainedMarks !== null && submission.obtainedMarks !== undefined
      ? Number(((submission.obtainedMarks / assignment.totalMarks) * 100).toFixed(2))
      : null
  }))
)

// ================================
// CREATE ASSIGNMENT
// ================================
/**
 * Handles create assignment business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const createAssignment = async (context, result = createServiceResponder()) => {
    const { title, description, subjectId, dueDate, extendedDueDate, totalMarks } = context.body
  const questionPdfUrl = buildUploadedFileUrl(context.file)
  const parsedTotalMarks = totalMarks ? parseInt(totalMarks, 10) : 100
  const parsedDueDate = new Date(dueDate)
  const parsedExtendedDueDate = parseOptionalDate(extendedDueDate)

  if (!questionPdfUrl) {
    return result.withStatus(400, { message: 'Please upload the assignment question PDF' })
  }

  if (Number.isNaN(parsedTotalMarks) || parsedTotalMarks <= 0) {
    return result.withStatus(400, { message: 'Total marks must be a valid positive number' })
  }

  if (Number.isNaN(parsedDueDate.getTime())) {
    return result.withStatus(400, { message: 'Deadline must be a valid date and time' })
  }

  if (extendedDueDate && !parsedExtendedDueDate) {
    return result.withStatus(400, { message: 'Extended deadline must be a valid date and time' })
  }

  if (parsedExtendedDueDate && parsedExtendedDueDate <= parsedDueDate) {
    return result.withStatus(400, { message: 'Extended deadline must be after the normal deadline' })
  }

  const access = await resolveAssignmentManager(context, subjectId)
  if (access.error) {
    return result.withStatus(access.error.status, { message: access.error.message })
  }

  const sanitizedTitle = sanitizePlainText(title)
  const sanitizedDescription = sanitizePlainText(description)

  // The record and its file's link to it are stored together, so a failed
  // link cannot leave a record pointing at an upload that gets removed.
  const assignment = await prisma.$transaction(async (tx) => {
    const saved = await tx.assignment.create({
      data: {
        title: sanitizedTitle,
        description: sanitizedDescription,
        questionPdfUrl,
        subjectId,
        instructorId: access.instructorId,
        dueDate: parsedDueDate,
        extendedDueDate: parsedExtendedDueDate,
        totalMarks: parsedTotalMarks
      },
      include: {
        subject: { select: { name: true, code: true, department: true } },
        instructor: { include: { user: { select: { name: true } } } }
      }
    })
    await attachUploadedFileToEntity(context.file, 'ASSIGNMENT', saved.id, tx)
    return saved
  })

  result.withStatus(201, {
    message: 'Assignment created successfully!',
    assignment
  })
}

// ================================
// GET ALL ASSIGNMENTS
// ================================
/**
 * Handles get all assignments business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const getAllAssignments = async (context, result = createServiceResponder()) => {
    const { subjectId } = context.query
  const { page, limit, skip } = getPagination(context.query)

  const filters = {}
  if (subjectId) filters.subjectId = subjectId

  if (context.user.role === 'COORDINATOR') {
    const department = context.coordinator?.department
    if (!department) return result.withStatus(403, { message: 'Coordinator department is not configured yet' })
    filters.subject = { department }
  }

  if (context.user.role === 'INSTRUCTOR') {
    filters.subject = { instructorId: context.instructor?.id || '__no_assignments__' }
  }

  if (context.user.role === 'STUDENT') {
    const student = context.student
    if (!student) {
      return result.withStatus(403, { message: 'Student profile not found' })
    }

    filters.subject = {
      enrollments: {
        some: {
          studentId: student.id
        }
      }
    }
  }

  const [assignments, total] = await Promise.all([
    prisma.assignment.findMany({
      where: filters,
      include: {
        subject: { select: { name: true, code: true } },
        instructor: { include: { user: { select: { name: true } } } },
        _count: { select: { submissions: true } }
      },
      // The id settles ties (a shared deadline), so the order is the same
      // on every page and none is repeated or skipped.
      orderBy: [{ dueDate: 'asc' }, { id: 'asc' }],
      skip,
      take: limit
    }),
    prisma.assignment.count({ where: filters })
  ])

  result.ok({ total, page, limit, assignments })
}

// ================================
// GET ASSIGNMENT BY ID
// ================================
/**
 * Handles get assignment by id business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const getAssignmentById = async (context, result = createServiceResponder()) => {
    const { id } = context.params

  const assignment = await prisma.assignment.findUnique({
    where: { id },
    include: {
      subject: { select: { name: true, code: true, department: true, instructorId: true } },
      instructor: { include: { user: { select: { name: true } } } },
      submissions: {
        include: {
          student: { select: { id: true, rollNumber: true, semester: true, section: true, department: true, user: { select: { name: true } } } }
        }
      }
    }
  })

  if (!assignment) {
    return result.withStatus(404, { message: 'Assignment not found' })
  }

  if (context.user.role === 'STUDENT') {
    const student = context.student

    if (!student) {
      return result.withStatus(403, { message: 'Student profile not found' })
    }

    const enrolled = await prisma.subjectEnrollment.findUnique({
      where: {
        subjectId_studentId: {
          subjectId: assignment.subjectId,
          studentId: student.id
        }
      }
    })

    if (!enrolled) {
      return result.withStatus(403, { message: 'You can only view assignments for your enrolled modules' })
    }

    return result.ok({
      assignment: {
        ...assignment,
        submissions: assignment.submissions
          .filter((submission) => submission.studentId === student.id)
          .map((submission) => getSubmissionViewForRole(submission, 'STUDENT'))
      }
    })
  }

  if (!ensureAssignmentViewer(context, assignment, result)) {
    return
  }

  result.ok({ assignment })
}

class TotalBelowGradeError extends Error {
  constructor (/** @type {number} */ highestGrade) {
    super('Total marks are below a saved grade')
    this.highestGrade = highestGrade
  }
}

// ================================
// UPDATE ASSIGNMENT
// ================================
/**
 * Handles update assignment business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const updateAssignment = async (context, result = createServiceResponder()) => {
    const { id } = context.params
  const { title, description, dueDate, extendedDueDate, totalMarks } = context.body
  const questionPdfUrl = buildUploadedFileUrl(context.file)
  const parsedTotalMarks = totalMarks !== undefined ? parseInt(totalMarks, 10) : undefined
  const parsedDueDate = new Date(dueDate)
  const parsedExtendedDueDate = parseOptionalDate(extendedDueDate)

  const assignment = await prisma.assignment.findUnique({ where: { id } })
  if (!assignment) {
    return result.withStatus(404, { message: 'Assignment not found' })
  }

  if (parsedTotalMarks !== undefined && (Number.isNaN(parsedTotalMarks) || parsedTotalMarks <= 0)) {
    return result.withStatus(400, { message: 'Total marks must be a valid positive number' })
  }

  if (Number.isNaN(parsedDueDate.getTime())) {
    return result.withStatus(400, { message: 'Deadline must be a valid date and time' })
  }

  if (extendedDueDate && !parsedExtendedDueDate) {
    return result.withStatus(400, { message: 'Extended deadline must be a valid date and time' })
  }

  if (parsedExtendedDueDate && parsedExtendedDueDate <= parsedDueDate) {
    return result.withStatus(400, { message: 'Extended deadline must be after the normal deadline' })
  }

  const sanitizedTitle = sanitizePlainText(title)
  const sanitizedDescription = sanitizePlainText(description)

  // The assignment, the retired question paper and the new one change together.
  // The paper is written only when one was uploaded: writing back the one read
  // above could restore a paper another edit has just replaced.
  let updated
  try {
    updated = await prisma.$transaction(async (tx) => {
      const saved = await tx.assignment.update({
        where: { id },
        data: {
          title: sanitizedTitle,
          description: sanitizedDescription,
          ...(questionPdfUrl ? { questionPdfUrl } : {}),
          dueDate: parsedDueDate,
          extendedDueDate: parsedExtendedDueDate,
          totalMarks: parsedTotalMarks
        }
      })
      if (parsedTotalMarks !== undefined) {
        // The update holds the assignment's row lock, and grading reads the
        // total under a share lock, so no grade can land in between.
        const highest = await tx.submission.aggregate({
          where: { assignmentId: id },
          _max: { obtainedMarks: true }
        })
        const highestGrade = highest._max.obtainedMarks
        if (highestGrade !== null && highestGrade !== undefined && highestGrade > parsedTotalMarks) {
          throw new TotalBelowGradeError(highestGrade)
        }
      }
      await attachUploadedFileToEntity(context.file, 'ASSIGNMENT', saved.id, tx)
      return saved
    })
  } catch (error) {
    if (error instanceof TotalBelowGradeError) {
      return result.withStatus(400, {
        message: `Total marks cannot be lower than a grade already given (${error.highestGrade})`
      })
    }
    throw error
  }

  result.ok({ message: 'Assignment updated successfully!', assignment: updated })
}

// ================================
// DELETE ASSIGNMENT
// ================================
/**
 * Handles delete assignment business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const deleteAssignment = async (context, result = createServiceResponder()) => {
    const { id } = context.params

  const assignment = await prisma.assignment.findUnique({ where: { id } })
  if (!assignment) {
    return result.withStatus(404, { message: 'Assignment not found' })
  }

  await prisma.assignment.delete({ where: { id } })

  result.ok({ message: 'Assignment deleted successfully!' })
}

// ================================
// SUBMIT ASSIGNMENT
// ================================
/**
 * Creates a student's assignment submission after enrollment, deadline, and
 * upload checks.
 * @param {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} context - Submission request context.
 * @param {import('../utils/serviceResult').ServiceResponder} [result] - Service result responder.
 * @returns {Promise<import('../utils/serviceResult').ServiceResult | void>} Service result.
 */
const submitAssignment = async (context, result = createServiceResponder()) => {
    const { id } = context.params
  const { note } = context.body
  const fileUrl = buildUploadedFileUrl(context.file)

  const student = context.student

  if (!student) {
    return result.withStatus(403, { message: 'Student profile not found' })
  }

  const assignment = await prisma.assignment.findUnique({ where: { id } })
  if (!assignment) {
    return result.withStatus(404, { message: 'Assignment not found' })
  }

  const enrolled = await prisma.subjectEnrollment.findUnique({
    where: {
      subjectId_studentId: {
        subjectId: assignment.subjectId,
        studentId: student.id
      }
    }
  })

  if (!enrolled) {
    return result.withStatus(403, { message: 'You can only submit assignments for your enrolled subjects' })
  }

  const existingSubmission = await prisma.submission.findFirst({
    where: { assignmentId: id, studentId: student.id }
  })

  if (existingSubmission) {
    return result.withStatus(400, { message: 'You have already submitted this assignment' })
  }

  if (!fileUrl) {
    return result.withStatus(400, { message: 'Please upload your answer PDF' })
  }

  const submissionStatus = getAssignmentSubmissionStatus(assignment)
  if (submissionStatus.error) {
    return result.withStatus(submissionStatus.error.status, { message: submissionStatus.error.message })
  }

  const sanitizedNote = sanitizePlainText(note)

  // The unique (assignment, student) index settles two overlapping requests:
  // the second one is refused like any repeat submission.
  // The submission and its file's link to it are stored together: if the link
  // fails, no submission is left to block a retry with a file that is gone.
  let submission
  try {
    submission = await prisma.$transaction(async (tx) => {
      const created = await tx.submission.create({
      data: {
        assignmentId: id,
        studentId: student.id,
        note: sanitizedNote,
        fileUrl,
        isExtended: submissionStatus.status === 'EXTENDED',
        status: submissionStatus.status
      },
      include: {
        assignment: { select: { title: true, dueDate: true } },
        student: { select: { id: true, rollNumber: true, semester: true, section: true, department: true, user: { select: { name: true } } } }
      }
      })
      await attachUploadedFileToEntity(context.file, 'SUBMISSION', created.id, tx)
      return created
    })
  } catch (error) {
    if (errorInfo(error).code === 'P2002') {
      return result.withStatus(400, { message: 'You have already submitted this assignment' })
    }
    throw error
  }

  result.withStatus(201, {
    message: submissionStatus.status === 'EXTENDED' ? 'Assignment submitted during the extended window!' : 'Assignment submitted successfully!',
    submission
  })
}

// ================================
// GET MY SUBMISSIONS
// ================================
/**
 * Handles get my submissions business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const getMySubmissions = async (context, result = createServiceResponder()) => {
    const student = context.student

  if (!student) {
    return result.withStatus(403, { message: 'Student profile not found' })
  }

  const submissions = await prisma.submission.findMany({
    where: { studentId: student.id },
    include: {
      assignment: {
        include: {
          subject: { select: { name: true, code: true } }
        }
      }
    },
    orderBy: { submittedAt: 'desc' }
  })

  result.ok({
    total: submissions.length,
    submissions: submissions.map((submission) => getSubmissionViewForRole(submission, 'STUDENT'))
  })
}

// ================================
// GRADE SUBMISSION
// ================================
/**
 * Grades a submission after verifying the actor can manage the assignment.
 * @param {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} context - Grade request context.
 * @param {import('../utils/serviceResult').ServiceResponder} [result] - Service result responder.
 * @returns {Promise<import('../utils/serviceResult').ServiceResult | void>} Service result.
 */
const gradeSubmission = async (context, result = createServiceResponder()) => {
    const { submissionId } = context.params
  const { obtainedMarks, feedback } = context.body

  const submission = await prisma.submission.findUnique({
    where: { id: submissionId },
    include: {
      assignment: {
        include: {
          subject: { select: { department: true, instructorId: true } }
        }
      }
    }
  })

  if (!submission) {
    return result.withStatus(404, { message: 'Submission not found' })
  }

  if (context.user.role === 'INSTRUCTOR') {
    if (!context.instructor?.id || submission.assignment.subject?.instructorId !== context.instructor.id) {
      return result.withStatus(403, { message: 'You can only grade submissions for your own assignments' })
    }
  }

  if (context.user.role === 'COORDINATOR') {
    if (!context.coordinator?.department) {
      return result.withStatus(403, { message: 'Coordinator department is not configured yet' })
    }

    if (!submission.assignment.subject?.department || submission.assignment.subject.department !== context.coordinator.department) {
      return result.withStatus(403, { message: 'You can only grade submissions for assignments in your department' })
    }
  }

  if (obtainedMarks > submission.assignment.totalMarks) {
    return result.withStatus(400, {
      message: `Marks cannot exceed total marks (${submission.assignment.totalMarks})`
    })
  }

  const sanitizedFeedback = sanitizePlainText(feedback)

  // Authority is checked again against the subject as it stands when the grade
  // is written, so a reassignment in between cannot be outrun.
  const outcome = await prisma.$transaction(async (tx) => {
    const subject = await lockSubjectAuthority(tx, submission.assignment.subjectId)
    if (context.user.role === 'INSTRUCTOR' && subject?.instructorId !== context.instructor?.id) return { forbidden: true }
    if (context.user.role === 'COORDINATOR' && subject?.department !== context.coordinator?.department) return { forbidden: true }
    // The total is read under a share lock, so a change to it waits for this
    // grade, or this grade sees the changed total.
    const totals = /** @type {{ totalMarks: number }[]} */ (
      await tx.$queryRaw`SELECT "totalMarks" FROM "Assignment" WHERE "id" = ${submission.assignmentId} FOR SHARE`
    )
    const currentTotal = totals[0]?.totalMarks
    if (typeof currentTotal === 'number' && obtainedMarks > currentTotal) return { totalMarks: currentTotal }
    const saved = await tx.submission.update({
      where: { id: submissionId },
      data: {
        obtainedMarks,
        feedback: sanitizedFeedback,
        status: 'GRADED'
      }
    })
    return { saved }
  })
  if ('forbidden' in outcome) {
    return result.withStatus(403, { message: 'You can no longer grade submissions for this assignment' })
  }
  if (!('saved' in outcome)) {
    return result.withStatus(400, { message: `Marks cannot exceed total marks (${outcome.totalMarks})` })
  }

  result.ok({ message: 'Submission graded successfully!', submission: outcome.saved })
}

/**
 * Handles export assignment grades business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const exportAssignmentGrades = async (context, result = createServiceResponder()) => {
    const { id } = context.params
  const { format = 'xlsx' } = context.query

  const assignment = await prisma.assignment.findUnique({
    where: { id },
    include: {
      subject: { select: { name: true, code: true, department: true, instructorId: true } },
      submissions: {
        include: {
          student: {
            select: {
              id: true,
              rollNumber: true,
              semester: true,
              section: true,
              department: true,
              user: { select: { name: true, email: true } }
            }
          }
        },
        orderBy: {
          submittedAt: 'asc'
        }
      }
    }
  })

  if (!assignment) {
    return result.withStatus(404, { message: 'Assignment not found' })
  }

  if (context.user.role === 'INSTRUCTOR' && (!context.instructor?.id || assignment.subject?.instructorId !== context.instructor.id)) {
    return result.withStatus(403, { message: 'You can only export grades for your own assignments' })
  }

  if (context.user.role === 'COORDINATOR') {
    if (!context.coordinator?.department) {
      return result.withStatus(403, { message: 'Coordinator department is not configured yet' })
    }

    if (!assignment.subject?.department || assignment.subject.department !== context.coordinator.department) {
      return result.withStatus(403, { message: 'You can only export grades for assignments in your department' })
    }
  }

  const rows = buildAssignmentExportRows(assignment)
  const fileBase = `assignment-grades-${sanitizeFilenamePart(assignment.subject?.code || assignment.title)}-${sanitizeFilenamePart(assignment.title)}`

  if (format === 'pdf') {
    result.header('Content-Type', 'application/pdf')
    result.header('Content-Disposition', `attachment; filename="${fileBase}.pdf"`)

    const doc = new PDFDocument({ margin: 40, size: 'A4' })
    doc.pipe(result)

    doc.fontSize(18).text('Assignment Grade Report', { align: 'center' })
    doc.moveDown(0.5)
    doc.fontSize(12).text(`Module: ${assignment.subject?.name || '-'}`)
    doc.text(`Code: ${assignment.subject?.code || '-'}`)
    doc.text(`Assignment: ${assignment.title}`)
    doc.text(`Due date: ${new Date(assignment.dueDate).toLocaleString()}`)
    doc.text(`Total marks: ${assignment.totalMarks}`)
    doc.text(`Generated: ${new Date().toLocaleString()}`)
    doc.moveDown()

    if (rows.length === 0) {
      doc.text('No submissions found.')
    } else {
      rows.forEach((row, index) => {
        if (doc.y > 720) {
          doc.addPage()
        }

        doc
          .fontSize(11)
          .text(`${index + 1}. ${row.studentName} (${row.rollNumber})`)
          .fontSize(10)
          .text(`Email: ${row.email}`)
          .text(`Status: ${row.status}`)
          .text(`Submitted: ${new Date(row.submittedAt).toLocaleString()}`)
          .text(`Marks: ${row.obtainedMarks ?? '-'} / ${row.totalMarks}`)
          .text(`Percentage: ${row.percentage ?? '-'}${row.percentage !== null ? '%' : ''}`)
          .text(`Feedback: ${row.feedback || '-'}`)
        doc.moveDown()
      })
    }

    doc.end()
    return
  }

  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('Assignment Grades')
  sheet.columns = [
    { header: 'Student', key: 'studentName', width: 24 },
    { header: 'Roll Number', key: 'rollNumber', width: 18 },
    { header: 'Email', key: 'email', width: 28 },
    { header: 'Submitted At', key: 'submittedAt', width: 24 },
    { header: 'Status', key: 'status', width: 14 },
    { header: 'Obtained Marks', key: 'obtainedMarks', width: 16 },
    { header: 'Total Marks', key: 'totalMarks', width: 14 },
    { header: 'Percentage', key: 'percentage', width: 14 },
    { header: 'Feedback', key: 'feedback', width: 40 }
  ]

  rows.forEach((row) => {
    sheet.addRow({
      studentName: sanitizeXlsxCell(row.studentName),
      rollNumber: sanitizeXlsxCell(row.rollNumber),
      email: sanitizeXlsxCell(row.email),
      submittedAt: sanitizeXlsxCell(new Date(row.submittedAt).toLocaleString()),
      status: sanitizeXlsxCell(row.status),
      obtainedMarks: row.obtainedMarks,
      totalMarks: row.totalMarks,
      percentage: row.percentage,
      feedback: sanitizeXlsxCell(row.feedback || '')
    })
  })

  result.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  result.header('Content-Disposition', `attachment; filename="${fileBase}.xlsx"`)
  await workbook.xlsx.write(result)
  result.end()
}

module.exports = {
  createAssignment,
  getAllAssignments,
  getAssignmentById,
  updateAssignment,
  deleteAssignment,
  submitAssignment,
  getMySubmissions,
  gradeSubmission,
  exportAssignmentGrades
}
