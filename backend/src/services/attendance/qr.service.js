const { createServiceResponder } = require('../../utils/serviceResult')
const crypto = require('crypto')
const QRCode = require('qrcode')
const { getReadyRedisClient } = require('../../utils/redis')
const { isTodayOrYesterdayOnCampus } = require('./time.helpers')
const { withTeachingWrite } = require('../../utils/subjectLock')
const {
  QR_VALIDITY_MINUTES,
  prisma,
  getDayRange,
  getOwnedSubject,
  createSignedQrPayload,
  parseQrPayload,
  hashQrPayload,
  getDailyGateWindows,
  normalizeSemesterList,
  getEligibleGateAttendanceForStudent,
  upsertPresentAttendanceForRoutines,
  getStudentByIdCardQr,
  getStudentByRollNumber,
  recordAuditLog
} = require('./shared.service')

const GRADUATED_MESSAGE = 'Graduated students cannot record new attendance.'

/**
 * Whether the student has graduated, read from the database when the profile
 * at hand does not say. Their enrollments stay as a record, so enrollment
 * alone does not keep them from new attendance.
 * @param {{ id: string, isGraduated?: boolean | null }} student
 */
const hasGraduated = async (student) => {
  if (typeof student.isGraduated === 'boolean') return student.isGraduated
  if (!prisma.student?.findUnique) return false
  const current = await prisma.student.findUnique({ where: { id: student.id }, select: { isGraduated: true } })
  return Boolean(current?.isGraduated)
}

/** @param {{studentId: string, qrData?: string}} options */
const getStudentIdQrReplayKey = ({ studentId, qrData }) => {
  if (!studentId || typeof qrData !== 'string' || !qrData.trim()) {
    return null
  }

  const qrHash = crypto.createHash('sha256').update(qrData).digest('hex')
  return `qr-used:${studentId}:${qrHash}`
}

/** @param {{student: {id: string}, qrData?: string, parsedQr?: unknown}} options */
const reserveStudentIdQrScan = async ({ student, qrData, parsedQr }) => {
  const key = getStudentIdQrReplayKey({ studentId: student.id, qrData })
  if (!key || !parsedQr) {
    return { reserved: false }
  }

  const dayRange = getDayRange(new Date())
  const ttlSeconds = dayRange
    ? Math.max(1, Math.ceil((dayRange.end.getTime() - Date.now()) / 1000))
    : 24 * 60 * 60

  try {
    const redis = await getReadyRedisClient({ context: 'student ID QR replay guard' })
    if (!redis) {
      return { reserved: false }
    }

    const reservationResult = await redis.set(key, '1', { EX: ttlSeconds, NX: true })
    if (reservationResult !== 'OK') {
      return { error: { status: 409, message: 'Student ID QR code has already been used for this scan window' } }
    }

    return { reserved: true }
  } catch {
    return { reserved: false }
  }
}

/**
 * Handles generate q r business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const generateQR = async (context, result = createServiceResponder()) => {
    const { subjectId, date, validMinutes } = context.body
  const parsedValidMinutes = Number(validMinutes)
  const qrValidityMinutes = Number.isInteger(parsedValidMinutes) && parsedValidMinutes >= 1 && parsedValidMinutes <= 15
    ? parsedValidMinutes
    : QR_VALIDITY_MINUTES

  if (date !== undefined && date !== null && date !== '') {
    // The date is a campus calendar day: today or yesterday in the campus
    // timezone, so a QR made just after campus midnight is accepted.
    const isIsoDateString = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(date)

    if (!isIsoDateString || !isTodayOrYesterdayOnCampus(date)) {
      return result.withStatus(400, { message: 'Please provide a valid attendance date.' })
    }
  }

  const access = await getOwnedSubject(subjectId, context)
  if (access.error) return result.withStatus(access.error.status, { message: access.error.message })

  const instructorId = access.instructor?.id || access.subject.instructorId
  if (!instructorId) return result.withStatus(400, { message: 'Assign an instructor to this subject before managing attendance' })

  // The signed date is the campus day the attendance is for, chosen here, so
  // a scan of yesterday's code, or one made after campus midnight, is recorded
  // on that day rather than on the day of scanning.
  const attendanceDay = getDayRange(date || new Date())
  if (!attendanceDay) return result.withStatus(400, { message: 'Please provide a valid attendance date.' })
  const expiresAt = new Date(Date.now() + (qrValidityMinutes * 60 * 1000)).toISOString()
  const qrData = createSignedQrPayload({
    subjectId,
    instructorId,
    date: attendanceDay.start.toISOString(),
    expiresAt
  })

  const qrCode = await QRCode.toDataURL(qrData)
  result.ok({
    message: 'QR Code generated successfully!',
    qrCode,
    expiresIn: `${qrValidityMinutes} minutes`,
    validMinutes: qrValidityMinutes,
    expiresAt,
    subjectId,
    instructorId
  })
}

/**
 * Marks subject attendance from a signed QR payload for the authenticated student.
 * @param {Record<string, any> & { body: { qrData: string }, student?: { id: string }, user: { id: string, role: import("@prisma/client").Role } }} context - QR attendance request context.
 * @param {import('../../utils/serviceResult').ServiceResponder} [result] - Service result responder.
 * @returns {Promise<import('../../utils/serviceResult').ServiceResult | void>} Service result.
 */
const markAttendanceQR = async (context, result = createServiceResponder()) => {
    const { qrData } = context.body
  const student = context.student
  if (!student) return result.withStatus(403, { message: 'Student profile not found' })

  const parsedQR = parseQrPayload(qrData)
  if (!parsedQR) return result.withStatus(400, { message: 'Invalid QR code' })
  const expiresAt = new Date(parsedQR.expiresAt)
  const now = new Date()
  if (now > expiresAt) return result.withStatus(400, { message: 'QR code has expired' })
  if (await hasGraduated(student)) return result.withStatus(403, { message: GRADUATED_MESSAGE })

  const qrHash = crypto.createHash('sha256').update(qrData).digest('hex')
  const qrReplayKey = `qr-used:${student.id}:${qrHash}`
  const remainingValiditySeconds = Math.max(1, Math.ceil((expiresAt.getTime() - Date.now()) / 1000))
  try {
    const redis = await getReadyRedisClient({ context: 'QR attendance replay guard' })
    if (!redis) {
      return result.withStatus(503, { message: 'Attendance service temporarily unavailable, try again shortly' })
    }

    const reservationResult = await redis.set(qrReplayKey, '1', { EX: remainingValiditySeconds, NX: true })
    if (reservationResult !== 'OK') {
      return result.withStatus(409, { message: 'Attendance already recorded for this QR code' })
    }
  } catch {
    return result.withStatus(503, { message: 'Attendance service temporarily unavailable, try again shortly' })
  }

  const { subjectId, instructorId } = parsedQR
  const subject = await prisma.subject.findUnique({ where: { id: subjectId } })
  if (!subject) return result.withStatus(404, { message: 'Subject not found' })

  const enrollment = await prisma.subjectEnrollment.findUnique({
    where: { subjectId_studentId: { subjectId, studentId: student.id } }
  })
  if (!enrollment) return result.withStatus(403, { message: 'You are not eligible to mark attendance for this subject' })

  // The day the code was issued for (signed), not the day of scanning.
  const todayRange = getDayRange(parsedQR.date ? new Date(parsedQR.date) : new Date())
  if (!todayRange) return result.withStatus(400, { message: 'Invalid QR code' })
  const existingAttendance = await prisma.attendance.findUnique({
    where: {
      studentId_subjectId_date: {
        studentId: student.id,
        subjectId,
        date: todayRange.start
      }
    }
  })

  if (existingAttendance) {
    return result.withStatus(409, {
      message: 'Attendance has already been recorded for this subject today.'
    })
  }

  // The code names the instructor who issued it. It is only honoured while
  // that instructor still teaches the subject and the student is still
  // enrolled, both checked under the locks the write is made in.
  const written = await withTeachingWrite(prisma, { subjectId, instructorId, studentIds: [student.id] }, (tx) => tx.attendance.create({
    data: {
      studentId: student.id,
      subjectId,
      instructorId,
      status: 'PRESENT',
      qrCode: hashQrPayload(qrData),
      date: todayRange.start
    },
    include: {
      subject: { select: { name: true, code: true } },
      student: { include: { user: { select: { name: true } } } }
    }
  }))
  if (written.refusal?.reason === 'HANDED_OVER') {
    return result.withStatus(409, { message: 'This QR code was issued by an instructor who no longer teaches this subject. Ask for a new code.' })
  }
  if (written.refusal?.reason === 'NOT_ENROLLED') {
    return result.withStatus(403, { message: 'You are not eligible to mark attendance for this subject' })
  }
  if (written.refusal) return result.withStatus(written.refusal.status, { message: written.refusal.message })
  const attendance = /** @type {any} */ (written.value)

  result.withStatus(201, {
    message: 'Attendance marked successfully!',
    attendance: {
      id: attendance.id,
      student: attendance.student.user.name,
      subject: attendance.subject.name,
      status: attendance.status,
      date: attendance.date
    }
  })

  await recordAuditLog({
    actorId: context.user.id,
    actorRole: context.user.role,
    action: 'ATTENDANCE_MARKED_BY_QR',
    entityType: 'Attendance',
    entityId: attendance.id,
    metadata: { subjectId, attendanceDate: todayRange.start }
  })
}

/**
 * Handles mark daily attendance q r business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const markDailyAttendanceQR = async (context, result = createServiceResponder()) => {
    const { qrData } = context.body
  const student = context.student
  if (!student) return result.withStatus(403, { message: 'Student profile not found' })

  const parsedQR = parseQrPayload(qrData)
  if (!parsedQR || parsedQR.type !== 'GATE_STUDENT_QR' || !Array.isArray(parsedQR.windowIds) || !parsedQR.windowIds.every((/** @type {unknown} */ id) => typeof id === 'string')) {
    return result.withStatus(400, { message: 'Invalid gate attendance QR code' })
  }

  const now = new Date()
  if (new Date(parsedQR.expiresAt) <= now) return result.withStatus(400, { message: 'This gate QR has already rotated. Please scan the latest QR.' })
  if (await hasGraduated(student)) return result.withStatus(403, { message: GRADUATED_MESSAGE })

  const gateDay = await getDailyGateWindows(now)
  if (gateDay.holiday) return result.withStatus(400, { message: `Today is marked as a holiday: ${gateDay.holiday.title}` })
  if (!gateDay.active.length) return result.withStatus(400, { message: 'The scan time has passed for now. Please wait for the next active window.' })

  const activeMap = new Map(gateDay.active.map((window) => [window.id, window]))
  /** @type {string[]} */
  const windowIds = parsedQR.windowIds
  const eligibleWindows = windowIds.map((windowId) => activeMap.get(windowId)).filter(window => window !== undefined)
  if (!eligibleWindows.length) return result.withStatus(400, { message: 'This gate QR is not valid for the current routine window.' })

  const allowedSemesters = normalizeSemesterList([...(parsedQR.allowedSemesters || []), ...eligibleWindows.flatMap((window) => window.allowedSemesters)])
  if (!allowedSemesters.includes(student.semester)) return result.withStatus(403, { message: 'Your semester is not allowed to scan this Student QR right now.' })

  const eligibility = await getEligibleGateAttendanceForStudent(student, now)
  if (eligibility.error) return result.withStatus(eligibility.error.status, { message: eligibility.error.message })

  const attendanceResult = await upsertPresentAttendanceForRoutines({
    student,
    routines: eligibility.routines,
    attendanceDate: gateDay.dayRange,
    qrData,
    actorRole: context.user.role,
    actorId: context.user.id
  })
  if (attendanceResult.error) return result.withStatus(attendanceResult.error.status, { message: attendanceResult.error.message })

  result.withStatus(201, {
    message: `Attendance marked for ${attendanceResult.markedSubjects.length} class${attendanceResult.markedSubjects.length > 1 ? 'es' : ''}.`,
    markedSubjects: attendanceResult.markedSubjects,
    date: gateDay.dayRange.start,
    expiresAt: parsedQR.expiresAt
  })
}

const getLiveGateAttendanceQrPayload = async (/** @type {ReturnType<typeof import('../../utils/controllerAdapter').buildServiceContext>} */ context) => {
  const now = new Date()
  const windows = await getDailyGateWindows(now)

  if (windows.holiday) {
    return {
      active: false,
      holiday: true,
      dayOfWeek: windows.dayOfWeek,
      serverTime: now.toISOString(),
      holidayInfo: {
        id: windows.holiday.id,
        title: windows.holiday.title,
        description: windows.holiday.description,
        date: windows.holiday.date.toISOString()
      },
      nextWindow: null
    }
  }

  if (!windows.active.length) {
    return {
      active: false,
      dayOfWeek: windows.dayOfWeek,
      serverTime: now.toISOString(),
      timePassed: windows.windows.length > 0 && !windows.nextWindow,
      nextWindow: windows.nextWindow ? {
        id: windows.nextWindow.id,
        startTime: windows.nextWindow.startTime,
        endTime: windows.nextWindow.endTime,
        startsAt: windows.nextWindow.startsAt.toISOString(),
        scanClosesAt: windows.nextWindow.endsAt.toISOString(),
        allowedSemesters: windows.nextWindow.allowedSemesters
      } : null
    }
  }

  const expiresAt = new Date(Math.min(now.getTime() + (60 * 1000), ...windows.active.map((window) => window.endsAt.getTime())))
  const allowedSemesters = normalizeSemesterList(windows.active.flatMap((window) => window.allowedSemesters))
  const qrData = createSignedQrPayload({
    type: 'GATE_STUDENT_QR',
    issuedBy: context.user.id,
    issuedAt: now.toISOString(),
    expiresAt: expiresAt.toISOString(),
    dayOfWeek: windows.dayOfWeek,
    windowIds: windows.active.map((window) => window.id),
    allowedSemesters
  })
  const qrCode = await QRCode.toDataURL(qrData)

  return {
    active: true,
    qrCode,
    qrData,
    dayOfWeek: windows.dayOfWeek,
    serverTime: now.toISOString(),
    expiresAt: expiresAt.toISOString(),
    refreshInSeconds: Math.max(1, Math.ceil((expiresAt.getTime() - now.getTime()) / 1000)),
    allowedSemesters,
    periods: windows.active.map((window) => ({
      id: window.id,
      title: window.title,
      startTime: window.startTime,
      endTime: window.endTime,
      startsAt: window.startsAt.toISOString(),
      scanClosesAt: window.endsAt.toISOString(),
      allowedSemesters: window.allowedSemesters
    })),
    nextWindow: windows.nextWindow ? {
      id: windows.nextWindow.id,
      title: windows.nextWindow.title,
      startTime: windows.nextWindow.startTime,
      endTime: windows.nextWindow.endTime,
      startsAt: windows.nextWindow.startsAt.toISOString(),
      scanClosesAt: windows.nextWindow.endsAt.toISOString(),
      allowedSemesters: windows.nextWindow.allowedSemesters
    } : null
  }
}

/**
 * Handles get live gate attendance qr business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const getLiveGateAttendanceQr = async (context, result = createServiceResponder()) => {
    const payload = await getLiveGateAttendanceQrPayload(context)
  result.ok(payload)
}

/**
 * Handles generate daily attendance q r business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const generateDailyAttendanceQR = async (context, result = createServiceResponder()) => {
    const payload = await getLiveGateAttendanceQrPayload(context)
  if (!payload.active) {
    return result.withStatus(400, {
      message: payload.nextWindow
        ? 'There is no active attendance period right now. Please wait for the next scheduled class window.'
        : 'No routine is scheduled for today.'
    })
  }

  result.ok({ message: 'Rotating gate attendance QR generated successfully!', ...payload })

  await recordAuditLog({
    actorId: context.user.id,
    actorRole: context.user.role,
    action: 'DAILY_GATE_QR_GENERATED',
    entityType: 'Attendance',
    metadata: {
      windowIds: (payload.periods || []).map((period) => period.id),
      allowedSemesters: payload.allowedSemesters,
      expiresAt: payload.expiresAt
    }
  })
}

/**
 * Handles scan student id attendance business logic.
 * @param {any} context - Service context.
 * @returns {Promise<any>} Service result.
 */
const scanStudentIdAttendance = async (context, result = createServiceResponder()) => {
    const { qrData, rollNumber, subjectId, attendanceDate } = context.body
  const { role } = context.user
  // At the gate, attendance comes only from the signed student ID card, which
  // is what proves the student is there and what the replay guard keys on.
  // A typed roll number proves neither.
  if (role === 'GATEKEEPER' && (rollNumber || !qrData)) {
    return result.withStatus(400, { message: "Scan the student's ID card. Roll numbers cannot be used at the gate." })
  }
  const scanned = rollNumber
    ? await getStudentByRollNumber(rollNumber)
    : await getStudentByIdCardQr(qrData)
  if (scanned.error) return result.withStatus(scanned.error.status, { message: scanned.error.message })
  const { student } = scanned
  const parsedQr = "parsedQr" in scanned ? scanned.parsedQr : undefined
  if (await hasGraduated(student)) return result.withStatus(403, { message: GRADUATED_MESSAGE })

  if (role === 'GATEKEEPER') {
    const eligibility = await getEligibleGateAttendanceForStudent(student, new Date())
    if (eligibility.error) return result.withStatus(eligibility.error.status, { message: eligibility.error.message })

    const replayReservation = await reserveStudentIdQrScan({ student, qrData, parsedQr })
    if (replayReservation.error) {
      return result.withStatus(replayReservation.error.status, { message: replayReservation.error.message })
    }

    const attendanceResult = await upsertPresentAttendanceForRoutines({
      student,
      routines: eligibility.routines,
      attendanceDate: eligibility.gateDay.dayRange,
      qrData,
      actorRole: context.user.role,
      actorId: context.user.id
    })
    if (attendanceResult.error) return result.withStatus(attendanceResult.error.status, { message: attendanceResult.error.message })

    return result.withStatus(201, {
      message: `Attendance marked for ${student.user.name}.`,
      mode: 'GATE_WINDOW',
      student: {
        id: student.id,
        name: student.user.name,
        rollNumber: student.rollNumber,
        department: student.department,
        semester: student.semester,
        section: student.section
      },
      markedSubjects: attendanceResult.markedSubjects,
      date: eligibility.gateDay.dayRange.start
    })
  }

  if (!subjectId) {
    return result.withStatus(400, { message: 'subjectId is required for instructor/coordinator scans' })
  }

  const access = await getOwnedSubject(subjectId, context)
  if (access.error) return result.withStatus(access.error.status, { message: access.error.message })

  const dayRange = getDayRange(attendanceDate || new Date())
  if (!dayRange) return result.withStatus(400, { message: 'Please provide a valid attendance date.' })

  const enrollment = await prisma.subjectEnrollment.findUnique({
    where: { subjectId_studentId: { subjectId, studentId: student.id } }
  })
  if (!enrollment) return result.withStatus(400, { message: 'This student is not enrolled in the selected subject.' })

  const instructorId = access.instructor?.id || access.subject.instructorId
  if (!instructorId) return result.withStatus(400, { message: 'Assign an instructor to this subject before managing attendance.' })
  const qrCodeHash = hashQrPayload(qrData)

  // Written under the subject's and the roster's locks, after checking again
  // that the scanner still manages the subject, the instructor still teaches
  // it and the student is still enrolled.
  const written = await withTeachingWrite(prisma, { context, subjectId, instructorId, studentIds: [student.id] }, (tx) => tx.attendance.upsert({
    where: {
      studentId_subjectId_date: {
        studentId: student.id,
        subjectId,
        date: dayRange.start
      }
    },
    update: { instructorId, status: 'PRESENT', qrCode: qrCodeHash },
    create: {
      studentId: student.id,
      subjectId,
      instructorId,
      status: 'PRESENT',
      qrCode: qrCodeHash,
      date: dayRange.start
    }
  }))
  if (written.refusal) return result.withStatus(written.refusal.status, { message: written.refusal.message })
  const record = /** @type {import('@prisma/client').Attendance} */ (written.value)

  await recordAuditLog({
    actorId: context.user.id,
    actorRole: context.user.role,
    action: 'STAFF_STUDENT_ID_ATTENDANCE_MARKED',
    entityType: 'Attendance',
    metadata: { studentId: student.id, subjectId, attendanceId: record.id, date: dayRange.start }
  })

  return result.withStatus(201, {
    message: `Attendance marked for ${student.user.name} in ${access.subject.name}.`,
    mode: 'SUBJECT',
    student: {
      id: student.id,
      name: student.user.name,
      rollNumber: student.rollNumber,
      semester: student.semester,
      section: student.section
    },
    subject: {
      id: access.subject.id,
      name: access.subject.name,
      code: access.subject.code
    },
    date: dayRange.start
  })
}

module.exports = { generateQR, markAttendanceQR, markDailyAttendanceQR, getLiveGateAttendanceQr, generateDailyAttendanceQR, scanStudentIdAttendance }
