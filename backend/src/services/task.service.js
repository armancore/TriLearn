const { createServiceResponder } = require('../utils/serviceResult')
const prisma = require('../utils/prisma')
const { buildUploadedFileUrl } = require('../utils/fileStorage')
const { attachUploadedFileToEntity } = require('../utils/uploadRecords')
const { getPagination } = require('../utils/pagination')
const { sanitizePlainText } = require('../utils/sanitize')
const { errorInfo } = require('../utils/errorInfo')
const { lockSubjectAuthority } = require('../utils/subjectLock')

/**
 * Whether the acting instructor still teaches the subject, read under a share
 * lock that holds until the caller's transaction ends.
 * @param {import('@prisma/client').Prisma.TransactionClient} tx
 * @param {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} context
 * @param {string} subjectId
 */
const stillTeachesSubject = async (tx, context, subjectId) => {
  const subject = await lockSubjectAuthority(tx, subjectId)
  return Boolean(subject && context.instructor?.id && subject.instructorId === context.instructor.id)
}

const resolveInstructorTaskSubject = async (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context, /** @type {string} */ subjectId) => {
  const { user, instructor } = context

  if (user.role !== 'INSTRUCTOR') {
    return { error: { status: 403, message: 'Only instructors can manage tasks' } }
  }

  if (!instructor) {
    return { error: { status: 403, message: 'Instructor profile not found' } }
  }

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

  if (subject.instructorId !== instructor.id) {
    return { error: { status: 403, message: 'You can only manage tasks for your assigned subjects' } }
  }

  return { subject, instructorId: instructor.id }
}

const getTaskSubmissionViewForRole = (/** @type {import('@prisma/client').TaskSubmission} */ submission, /** @type {string} */ role) => {
  if (role === 'STUDENT') {
    return {
      id: submission.id,
      taskId: submission.taskId,
      studentId: submission.studentId,
      fileUrl: submission.fileUrl,
      note: submission.note,
      feedback: submission.feedback,
      submittedAt: submission.submittedAt,
      reviewedAt: submission.reviewedAt,
      status: submission.status
    }
  }

  return submission
}

const createTask = async (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context, result = createServiceResponder()) => {
  const { title, description, subjectId, dueDate } = context.body
  const questionPdfUrl = buildUploadedFileUrl(context.file)

  const access = await resolveInstructorTaskSubject(context, subjectId)
  if (access.error) {
    return result.withStatus(access.error.status, { message: access.error.message })
  }

  // The record and its file's link to it are stored together, so a failed
  // link cannot leave a record pointing at an upload that gets removed. The
  // subject is read again under a share lock in the same transaction: a
  // handover that committed after the check above is seen, and one still
  // running waits for this task.
  const task = await prisma.$transaction(async (tx) => {
    if (!(await stillTeachesSubject(tx, context, subjectId))) return null
    const saved = await tx.task.create({
      data: {
        title: sanitizePlainText(title),
        description: sanitizePlainText(description),
        questionPdfUrl,
        subjectId,
        instructorId: access.instructorId,
        dueDate: new Date(dueDate)
      },
      include: {
        subject: { select: { name: true, code: true } },
        instructor: { include: { user: { select: { name: true } } } },
        _count: { select: { submissions: true } }
      }
    })
    await attachUploadedFileToEntity(context.file, 'TASK', saved.id, tx)
    return saved
  })
  if (!task) {
    return result.withStatus(403, { message: 'You can only manage tasks for your assigned subjects' })
  }

  result.withStatus(201, {
    message: 'Task created successfully!',
    task
  })
}

const getAllTasks = async (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context, result = createServiceResponder()) => {
  const { subjectId } = context.query
  const { page, limit, skip } = getPagination(context.query)
  const filters = {}

  if (subjectId) filters.subjectId = subjectId

  if (context.user.role === 'INSTRUCTOR') {
    filters.subject = { instructorId: context.instructor?.id || '__no_tasks__' }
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

  const [tasks, total] = await Promise.all([
    prisma.task.findMany({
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
    prisma.task.count({ where: filters })
  ])

  result.ok({ total, page, limit, tasks })
}

const getTaskById = async (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context, result = createServiceResponder()) => {
  const { id } = context.params

  const task = await prisma.task.findUnique({
    where: { id },
    include: {
      subject: { select: { name: true, code: true, instructorId: true } },
      instructor: { include: { user: { select: { name: true } } } },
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
        orderBy: { submittedAt: 'desc' }
      }
    }
  })

  if (!task) {
    return result.withStatus(404, { message: 'Task not found' })
  }

  if (context.user.role === 'INSTRUCTOR' && (!context.instructor?.id || task.subject?.instructorId !== context.instructor.id)) {
    return result.withStatus(403, { message: 'You can only view tasks for your assigned subjects' })
  }

  if (context.user.role === 'STUDENT') {
    const student = context.student

    if (!student) {
      return result.withStatus(403, { message: 'Student profile not found' })
    }

    const enrolled = await prisma.subjectEnrollment.findUnique({
      where: {
        subjectId_studentId: {
          subjectId: task.subjectId,
          studentId: student.id
        }
      }
    })

    if (!enrolled) {
      return result.withStatus(403, { message: 'You can only view tasks for your enrolled subjects' })
    }

    return result.ok({
      task: {
        ...task,
        submissions: task.submissions
          .filter((submission) => submission.studentId === student.id)
          .map((submission) => getTaskSubmissionViewForRole(submission, 'STUDENT'))
      }
    })
  }

  result.ok({ task })
}

const updateTask = async (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context, result = createServiceResponder()) => {
  const { id } = context.params
  const { title, description, dueDate } = context.body
  const questionPdfUrl = buildUploadedFileUrl(context.file)

  const task = await prisma.task.findUnique({ where: { id } })
  if (!task) {
    return result.withStatus(404, { message: 'Task not found' })
  }

  const access = await resolveInstructorTaskSubject(context, task.subjectId)
  if (access.error) {
    return result.withStatus(access.error.status, { message: access.error.message })
  }

  // The task, the retired question paper and the new one change together. The
  // paper is written only when one was uploaded, so a text edit cannot restore
  // a paper another edit has just replaced.
  const updated = await prisma.$transaction(async (tx) => {
    if (!await stillTeachesSubject(tx, context, task.subjectId)) return null
    const saved = await tx.task.update({
      where: { id },
      data: {
        title: sanitizePlainText(title),
        description: sanitizePlainText(description),
        ...(questionPdfUrl ? { questionPdfUrl } : {}),
        dueDate: new Date(dueDate)
      }
    })
    await attachUploadedFileToEntity(context.file, 'TASK', saved.id, tx)
    return saved
  })
  if (!updated) {
    return result.withStatus(403, { message: 'You can only manage tasks for your assigned subjects' })
  }

  result.ok({ message: 'Task updated successfully!', task: updated })
}

const deleteTask = async (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context, result = createServiceResponder()) => {
  const { id } = context.params

  const task = await prisma.task.findUnique({ where: { id } })
  if (!task) {
    return result.withStatus(404, { message: 'Task not found' })
  }

  const access = await resolveInstructorTaskSubject(context, task.subjectId)
  if (access.error) {
    return result.withStatus(access.error.status, { message: access.error.message })
  }

  // Checked again under the subject lock, so a handover that commits after the
  // check above cannot let the former instructor delete the task.
  const deleted = await prisma.$transaction(async (tx) => {
    if (!await stillTeachesSubject(tx, context, task.subjectId)) return false
    await tx.task.delete({ where: { id } })
    return true
  })
  if (!deleted) {
    return result.withStatus(403, { message: 'You can only manage tasks for your assigned subjects' })
  }
  result.ok({ message: 'Task deleted successfully!' })
}

const submitTask = async (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context, result = createServiceResponder()) => {
  const { id } = context.params
  const { note } = context.body
  const fileUrl = buildUploadedFileUrl(context.file)
  const student = context.student

  if (!student) {
    return result.withStatus(403, { message: 'Student profile not found' })
  }

  const task = await prisma.task.findUnique({ where: { id } })
  if (!task) {
    return result.withStatus(404, { message: 'Task not found' })
  }

  const enrolled = await prisma.subjectEnrollment.findUnique({
    where: {
      subjectId_studentId: {
        subjectId: task.subjectId,
        studentId: student.id
      }
    }
  })

  if (!enrolled) {
    return result.withStatus(403, { message: 'You can only submit tasks for your enrolled subjects' })
  }

  if (!fileUrl) {
    return result.withStatus(400, { message: 'Please upload your answer PDF' })
  }

  const existingSubmission = await prisma.taskSubmission.findUnique({
    where: {
      taskId_studentId: {
        taskId: id,
        studentId: student.id
      }
    }
  })

  if (existingSubmission) {
    return result.withStatus(400, { message: 'You have already submitted this task' })
  }

  const isLate = new Date() > new Date(task.dueDate)
  // The submission and its file's link to it are stored together: if the link
  // fails, no submission is left to block a retry with a file that is gone.
  let submission
  try {
    submission = await prisma.$transaction(async (tx) => {
      const created = await tx.taskSubmission.create({
        data: {
          taskId: id,
          studentId: student.id,
          note: sanitizePlainText(note),
          fileUrl,
          status: isLate ? 'LATE' : 'SUBMITTED'
        },
        include: {
          task: { select: { title: true, dueDate: true } },
          student: { select: { id: true, rollNumber: true, semester: true, section: true, department: true, user: { select: { name: true } } } }
        }
      })
      await attachUploadedFileToEntity(context.file, 'TASK_SUBMISSION', created.id, tx)
      return created
    })
  } catch (error) {
    if (errorInfo(error).code === 'P2002') {
      return result.withStatus(400, { message: 'You have already submitted this task' })
    }
    throw error
  }

  result.withStatus(201, {
    message: isLate ? 'Task submitted late!' : 'Task submitted successfully!',
    submission
  })
}

const getMyTaskSubmissions = async (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context, result = createServiceResponder()) => {
  const student = context.student

  if (!student) {
    return result.withStatus(403, { message: 'Student profile not found' })
  }

  const submissions = await prisma.taskSubmission.findMany({
    where: { studentId: student.id },
    include: {
      task: {
        include: {
          subject: { select: { name: true, code: true } }
        }
      }
    },
    orderBy: { submittedAt: 'desc' }
  })

  result.ok({
    total: submissions.length,
    submissions: submissions.map((submission) => getTaskSubmissionViewForRole(submission, 'STUDENT'))
  })
}

const reviewTaskSubmission = async (/** @type {ReturnType<typeof import('../utils/controllerAdapter').buildServiceContext>} */ context, result = createServiceResponder()) => {
  const { submissionId } = context.params
  const { feedback } = context.body

  const submission = await prisma.taskSubmission.findUnique({
    where: { id: submissionId },
    include: { task: { include: { subject: { select: { instructorId: true } } } } }
  })

  if (!submission) {
    return result.withStatus(404, { message: 'Task submission not found' })
  }

  // The subject's current instructor reviews, not whoever created the task.
  if (!context.instructor?.id || submission.task.subject?.instructorId !== context.instructor.id) {
    return result.withStatus(403, { message: 'You can only review submissions for your own tasks' })
  }

  // Checked again against the subject as it stands when the feedback is saved.
  const updated = await prisma.$transaction(async (tx) => {
    const subject = await lockSubjectAuthority(tx, submission.task.subjectId)
    if (subject?.instructorId !== context.instructor?.id) return null
    return tx.taskSubmission.update({
      where: { id: submissionId },
      data: {
        feedback: sanitizePlainText(feedback),
        status: 'REVIEWED',
        reviewedAt: new Date()
      }
    })
  })
  if (!updated) {
    return result.withStatus(403, { message: 'You can only review submissions for your own tasks' })
  }

  result.ok({ message: 'Feedback saved successfully!', submission: updated })
}

module.exports = {
  createTask,
  getAllTasks,
  getTaskById,
  updateTask,
  deleteTask,
  submitTask,
  getMyTaskSubmissions,
  reviewTaskSubmission
}
