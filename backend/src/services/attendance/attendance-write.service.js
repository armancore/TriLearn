const prisma = require('../../utils/prisma')
const { recordAuditLog } = require('../../utils/audit')
const { hashQrPayload } = require('./qr-payload.helpers')

/** @param {{student: {id: string}, routines: (import('@prisma/client').Routine & {subject: {name: string, code: string}})[], attendanceDate: {start: Date, end: Date}, qrData: string, actorRole: import('@prisma/client').Role, actorId: string}} options */
const upsertPresentAttendanceForRoutines = async ({ student, routines, attendanceDate, qrData, actorRole, actorId }) => {
  const qrCodeHash = hashQrPayload(qrData)
  // One insert that skips any class already recorded for the day. A row staff
  // entered (ABSENT, LATE) is never overwritten, even one committed between a
  // read and this write, and only the rows actually inserted are reported.
  const seenSubjects = new Set()
  const candidates = routines.filter((routine) => {
    if (seenSubjects.has(routine.subjectId)) return false
    seenSubjects.add(routine.subjectId)
    return true
  })
  const records = await prisma.attendance.createManyAndReturn({
    data: candidates.map((routine) => ({
      studentId: student.id,
      subjectId: routine.subjectId,
      instructorId: routine.instructorId,
      status: 'PRESENT',
      qrCode: qrCodeHash,
      date: attendanceDate.start
    })),
    skipDuplicates: true
  })

  if (!records.length) {
    return { error: { status: 400, message: 'Attendance has already been recorded for the applicable class entries.' } }
  }

  const insertedSubjects = new Set(records.map((record) => record.subjectId))
  const routinesToMark = candidates.filter((routine) => insertedSubjects.has(routine.subjectId))

  await recordAuditLog({
    actorId,
    actorRole,
    action: 'STUDENT_ID_QR_ATTENDANCE_MARKED',
    entityType: 'Attendance',
    metadata: {
      studentId: student.id,
      subjectIds: records.map((record) => record.subjectId),
      date: attendanceDate.start
    }
  })

  return {
    records,
    markedSubjects: routinesToMark.map((routine) => ({
      id: routine.subjectId,
      name: routine.subject.name,
      code: routine.subject.code,
      startTime: routine.startTime,
      endTime: routine.endTime
    }))
  }
}

module.exports = {
  upsertPresentAttendanceForRoutines
}
