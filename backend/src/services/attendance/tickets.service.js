const { createServiceResponder } = require('../../utils/serviceResult')
const { teachingStudentSelect } = require('../../utils/studentSelect')
const {
  prisma,
  hasAbsenceTicketDelegate,
  respondAttendanceTicketUnavailable
} = require('./shared.service')
const { createNotification } = require('../../utils/notifications')
const { getPagination } = require('../../utils/pagination')

/**
 * Handles get my absence tickets business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const getMyAbsenceTickets = async (context, result = createServiceResponder()) => {
    const student = context.student
  if (!student) {
    return result.withStatus(403, { message: 'Student profile not found' })
  }

  if (!hasAbsenceTicketDelegate()) {
    return result.ok({ tickets: [], absencesWithoutTicket: [] })
  }

  const [tickets, absencesWithoutTicket] = await Promise.all([
    prisma.absenceTicket.findMany({
      where: { studentId: student.id },
      include: {
        attendance: {
          include: {
            subject: { select: { id: true, name: true, code: true } }
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    }),
    prisma.attendance.findMany({
      where: {
        studentId: student.id,
        status: 'ABSENT',
        absenceTicket: {
          is: null
        }
      },
      include: {
        subject: { select: { id: true, name: true, code: true } }
      },
      orderBy: { date: 'desc' }
    })
  ])

  result.ok({ tickets, absencesWithoutTicket })
}

/**
 * Handles create absence ticket business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const createAbsenceTicket = async (context, result = createServiceResponder()) => {
    const student = context.student
  if (!student) {
    return result.withStatus(403, { message: 'Student profile not found' })
  }

  if (!hasAbsenceTicketDelegate()) {
    return respondAttendanceTicketUnavailable(result)
  }

  const { attendanceId, reason } = context.body
  const attendance = await prisma.attendance.findFirst({
    where: {
      id: attendanceId,
      studentId: student.id,
      status: 'ABSENT'
    }
  })

  if (!attendance) {
    return result.withStatus(404, { message: 'Absent attendance record not found' })
  }

  const existingTicket = await prisma.absenceTicket.findUnique({ where: { attendanceId } })
  if (existingTicket) {
    return result.withStatus(400, { message: 'A ticket already exists for this absence.' })
  }

  const ticket = await prisma.absenceTicket.create({
    data: {
      attendanceId,
      studentId: student.id,
      reason
    },
    include: {
      attendance: {
        include: {
          subject: { select: { id: true, name: true, code: true } }
        }
      }
    }
  })

  result.withStatus(201, { message: 'Absence ticket submitted successfully.', ticket })
}

/**
 * Handles get absence tickets for staff business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const getAbsenceTicketsForStaff = async (context, result = createServiceResponder()) => {
    if (!hasAbsenceTicketDelegate()) {
    return result.ok({ tickets: [] })
  }
  const { page, limit, skip } = getPagination(context.query)

  const where = {}
  if (context.user.role === 'INSTRUCTOR') {
    if (!context.instructor) return result.withStatus(403, { message: 'Instructor profile not found' })
    // The subject's current instructor reviews its tickets, not whoever
    // recorded the attendance before the subject was reassigned.
    where.attendance = { subject: { instructorId: context.instructor.id } }
  }

  if (context.user.role === 'COORDINATOR') {
    if (!context.coordinator?.department) return result.withStatus(403, { message: 'Coordinator department is not configured yet' })
    where.attendance = { student: { department: context.coordinator.department } }
  }

  const [tickets, total] = await Promise.all([
    prisma.absenceTicket.findMany({
      where,
      include: {
        student: { select: teachingStudentSelect },
        attendance: { include: { subject: { select: { id: true, name: true, code: true } } } }
      },
      orderBy: [{ status: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }],
      skip,
      take: limit
    }),
    prisma.absenceTicket.count({ where })
  ])

  result.ok({ total, page, limit, tickets })
}

/**
 * Handles review absence ticket business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const reviewAbsenceTicket = async (context, result = createServiceResponder()) => {
    if (!hasAbsenceTicketDelegate()) {
    return respondAttendanceTicketUnavailable(result)
  }

  const { id } = context.params
  const { status, response: reviewResponse } = context.body
  const existing = await prisma.absenceTicket.findUnique({
    where: { id },
    include: {
      attendance: { include: { student: true, subject: { select: { instructorId: true } } } }
    }
  })

  if (!existing) return result.withStatus(404, { message: 'Absence ticket not found' })
  if (context.user.role === 'INSTRUCTOR' && (!context.instructor?.id || existing.attendance.subject?.instructorId !== context.instructor.id)) {
    return result.withStatus(403, { message: 'You can only review tickets for your own classes' })
  }
  if (context.user.role === 'COORDINATOR' && existing.attendance.student.department !== context.coordinator?.department) {
    return result.withStatus(403, { message: 'You can only review tickets for your department' })
  }
  if (existing.status === 'APPROVED') return result.withStatus(409, { message: 'Approved requests are locked and cannot be edited.' })

  // Apply the review only if the ticket is still in the state this reviewer
  // saw. A concurrent review that committed first wins; this one gets 409 and
  // sends no notification, so an approval can never be silently reversed.
  // For an instructor, the subject is held while the decision is written and
  // its current instructor checked again, so a reassignment cannot commit
  // between the permission check above and this write.
  const outcome = await prisma.$transaction(async (tx) => {
    if (context.user.role === 'INSTRUCTOR') {
      const subjectId = existing.attendance.subjectId
      const rows = /** @type {{instructorId: string | null}[]} */ (await tx.$queryRaw`SELECT "instructorId" FROM "Subject" WHERE "id" = ${subjectId} FOR SHARE`)
      const subject = rows[0]
      if (!subject || subject.instructorId !== context.instructor?.id) return 'forbidden'
    }
    if (context.user.role === 'COORDINATOR') {
      // The student's and the coordinator's departments, read again under
      // share locks: a transfer that commits first moves the ticket out of
      // this coordinator's hands, and one that comes later waits.
      const students = /** @type {{department: string | null}[]} */ (await tx.$queryRaw`SELECT "department" FROM "Student" WHERE "id" = ${existing.attendance.studentId} FOR SHARE`)
      const coordinators = /** @type {{department: string | null}[]} */ (await tx.$queryRaw`SELECT "department" FROM "Coordinator" WHERE "userId" = ${context.user.id} FOR SHARE`)
      const studentDepartment = students[0]?.department
      if (!studentDepartment || studentDepartment !== coordinators[0]?.department) return 'forbidden-department'
    }
    const claim = await tx.absenceTicket.updateMany({
      where: { id, status: existing.status },
      data: { status, response: reviewResponse, reviewedBy: context.user.id, reviewedAt: new Date() }
    })
    return claim.count === 1 ? 'reviewed' : 'conflict'
  })
  if (outcome === 'forbidden') {
    return result.withStatus(403, { message: 'You can only review tickets for your own classes' })
  }
  if (outcome === 'forbidden-department') {
    return result.withStatus(403, { message: 'You can only review tickets for your department' })
  }
  if (outcome !== 'reviewed') {
    return result.withStatus(409, { message: 'This request was reviewed by someone else. Please refresh and try again.' })
  }

  const ticket = await prisma.absenceTicket.findUnique({ where: { id } })
  if (!ticket) return result.withStatus(404, { message: 'Absence ticket not found' })

  result.ok({ message: 'Absence ticket reviewed successfully.', ticket })

  await createNotification({
    userId: existing.attendance.student.userId,
    type: 'ABSENCE_TICKET_REVIEWED',
    title: `Absence ticket ${status.toLowerCase()}`,
    message: reviewResponse || `Your absence ticket has been ${status.toLowerCase()}.`,
    link: '/student/tickets',
    metadata: {
      ticketId: ticket.id,
      status,
      attendanceId: ticket.attendanceId
    },
    dedupeKey: `absence-ticket:${ticket.id}:${status}:${ticket.updatedAt?.toISOString?.() || new Date().toISOString()}`
  })
}

module.exports = { getMyAbsenceTickets, createAbsenceTicket, getAbsenceTicketsForStaff, reviewAbsenceTicket }
