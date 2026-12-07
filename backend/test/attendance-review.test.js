const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { createRequire } = require('node:module')

const src = (...parts) => path.resolve(__dirname, '..', 'src', ...parts)

const loadWithMocks = (targetPath, mocks) => {
  const modulePath = path.resolve(targetPath)
  const localRequire = createRequire(modulePath)
  const touched = []
  for (const [request, exports] of Object.entries(mocks)) {
    const resolved = localRequire.resolve(request)
    touched.push({ resolved, previous: require.cache[resolved] })
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports }
  }
  delete require.cache[modulePath]
  try {
    return require(modulePath)
  } finally {
    delete require.cache[modulePath]
    for (const { resolved, previous } of touched) {
      if (previous) require.cache[resolved] = previous
      else delete require.cache[resolved]
    }
  }
}

const createResponder = () => {
  const responder = {
    result: null,
    withStatus: (statusCode, body) => { responder.result = { statusCode, body }; return responder.result },
    ok: (body) => { responder.result = { statusCode: 200, body }; return responder.result }
  }
  return responder
}

const { withTeachingLocks } = require('./fixtures/teachingLocks')
const { getDayRange } = require('../src/services/attendance/time.helpers')

const loadQrService = (overrides = {}) => {
  const signed = []
  const shared = {
    QR_VALIDITY_MINUTES: 15,
    prisma: {},
    getDayRange,
    getOwnedSubject: async () => ({ subject: { id: 'subject-1', instructorId: 'instructor-1', name: 'Maths' }, instructor: { id: 'instructor-1' } }),
    createSignedQrPayload: (payload) => { signed.push(payload); return JSON.stringify(payload) },
    parseQrPayload: (value) => { try { return JSON.parse(value) } catch { return null } },
    hashQrPayload: () => 'hash',
    getDailyGateWindows: async () => ({ holiday: null, active: [] }),
    normalizeSemesterList: (values) => values,
    getEligibleGateAttendanceForStudent: async () => ({ error: { status: 400, message: 'not reached' } }),
    upsertPresentAttendanceForRoutines: async () => ({ error: { status: 400, message: 'not reached' } }),
    getStudentByIdCardQr: async () => ({ student: { id: 'student-1', isGraduated: false, user: { name: 'Asha' } }, parsedQr: {} }),
    getStudentByRollNumber: async () => ({ student: { id: 'student-1', isGraduated: false, user: { name: 'Asha' } } }),
    recordAuditLog: async () => {},
    ...overrides
  }
  const service = loadWithMocks(src('services', 'attendance', 'qr.service.js'), {
    './shared.service': shared,
    qrcode: { toDataURL: async () => 'data:image/png;base64,' },
    '../../utils/redis': { getReadyRedisClient: async () => ({ set: async () => 'OK' }) }
  })
  return { ...service, signed, shared }
}

test('a gatekeeper cannot record attendance from a typed roll number', async () => {
  const { scanStudentIdAttendance } = loadQrService()
  const responder = createResponder()

  await scanStudentIdAttendance({ user: { id: 'gate', role: 'GATEKEEPER' }, body: { rollNumber: 'CS-001' } }, responder)

  assert.equal(responder.result.statusCode, 400)
  assert.match(responder.result.body.message, /ID card/)
})

test('a graduate cannot record new attendance from their ID card', async () => {
  const { scanStudentIdAttendance } = loadQrService({
    getStudentByIdCardQr: async () => ({ student: { id: 'student-1', isGraduated: true, user: { name: 'Asha' } }, parsedQr: {} })
  })
  const responder = createResponder()

  await scanStudentIdAttendance({ user: { id: 'gate', role: 'GATEKEEPER' }, body: { qrData: '{"card":1}' } }, responder)

  assert.equal(responder.result.statusCode, 403)
})

test('a subject QR made for yesterday records attendance on yesterday', async () => {
  const created = []
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000)
  const yesterdayKey = new Intl.DateTimeFormat('en-CA', { timeZone: process.env.ATTENDANCE_TIMEZONE || 'Asia/Kathmandu' }).format(yesterday)
  const prisma = withTeachingLocks({
    subject: { findUnique: async () => ({ id: 'subject-1' }) },
    subjectEnrollment: { findUnique: async () => ({ id: 'enrollment' }) },
    attendance: {
      findUnique: async () => null,
      create: async ({ data }) => { created.push(data); return { id: 'a-1', ...data, subject: { name: 'Maths' }, student: { user: { name: 'Asha' } } } }
    }
  }, { instructorId: 'instructor-1' })
  const { generateQR, markAttendanceQR, signed } = loadQrService({ prisma })

  await generateQR({ user: { id: 'i', role: 'INSTRUCTOR' }, body: { subjectId: 'subject-1', date: yesterdayKey } }, createResponder())
  assert.equal(signed[0].date, getDayRange(yesterdayKey).start.toISOString())

  const responder = createResponder()
  await markAttendanceQR({
    user: { id: 'u', role: 'STUDENT' },
    student: { id: 'student-1', isGraduated: false },
    body: { qrData: JSON.stringify(signed[0]) }
  }, responder)

  assert.equal(responder.result.statusCode, 201)
  assert.equal(created[0].date.toISOString(), getDayRange(yesterdayKey).start.toISOString())
})

test('a gate scan never overwrites attendance staff already recorded', async () => {
  const inserts = []
  const { upsertPresentAttendanceForRoutines } = loadWithMocks(src('services', 'attendance', 'attendance-write.service.js'), {
    '../../utils/prisma': {
      attendance: {
        // The database keeps the staff-entered row for maths and inserts physics only.
        createManyAndReturn: async ({ data, skipDuplicates }) => {
          inserts.push({ data, skipDuplicates })
          return data.filter((row) => row.subjectId === 'physics').map((row) => ({ id: 'new', ...row }))
        },
        upsert: async () => { throw new Error('must not upsert') }
      }
    },
    '../../utils/audit': { recordAuditLog: async () => {} }
  })
  const day = getDayRange(new Date())

  const outcome = await upsertPresentAttendanceForRoutines({
    student: { id: 'student-1' },
    routines: [
      { subjectId: 'maths', instructorId: 'i1', subject: { name: 'Maths', code: 'M' }, startTime: '09:00', endTime: '10:00' },
      { subjectId: 'physics', instructorId: 'i2', subject: { name: 'Physics', code: 'P' }, startTime: '10:00', endTime: '11:00' }
    ],
    attendanceDate: day,
    qrData: 'card',
    actorRole: 'GATEKEEPER',
    actorId: 'gate'
  })

  assert.equal(inserts[0].skipDuplicates, true)
  assert.deepEqual(outcome.markedSubjects.map((subject) => subject.id), ['physics'])
})

test('every attendance report counts a late arrival as attended', () => {
  const { getAttendanceRate } = require('../src/services/attendance/subject.helpers')
  assert.equal(getAttendanceRate({ present: 6, late: 2, total: 10 }), 80)
  assert.equal(getAttendanceRate({ present: 0, late: 0, total: 0 }), 0)
})

test('an earlier day is settled from the records as they were that day', async () => {
  const day = getDayRange('2026-12-04') // a Friday
  const before = new Date(day.start.getTime() - 86400000)
  const after = new Date(day.end.getTime() + 3600000)
  const created = []
  const prisma = {
    attendanceHoliday: { findMany: async () => [] },
    attendanceHolidayVersion: { findMany: async () => [] },
    gateScanWindow: { findMany: async () => [{ id: 'w', title: 'Morning', dayOfWeek: 'FRIDAY', startTime: '06:00', endTime: '07:00', allowedSemesters: [1, 2], isActive: true, createdAt: before }] },
    gateScanWindowVersion: { findMany: async () => [] },
    // Changed after the day: the student moved from semester 1 to 2, and the
    // second student's account was disabled.
    studentCohortVersion: { findMany: async () => [{ studentId: 'moved', semester: 1, section: 'A', department: 'CS', isGraduated: false, replacedAt: after }] },
    userStatusVersion: { findMany: async () => [{ userId: 'user-disabled', isActive: true, deletedAt: null, replacedAt: after }] },
    // Changed after the day: the class moved from Friday to Monday, and
    // another Friday class was deleted.
    routineVersion: {
      findMany: async () => [
        { routineId: 'moved-class', subjectId: 'maths', instructorId: 'teacher', semester: 1, section: 'A', department: 'CS', dayOfWeek: 'FRIDAY', startTime: '09:00', endTime: '10:00', createdAt: before, removed: false, replacedAt: after },
        { routineId: 'deleted-class', subjectId: 'physics', instructorId: 'teacher', semester: 1, section: 'A', department: 'CS', dayOfWeek: 'FRIDAY', startTime: '11:00', endTime: '12:00', createdAt: before, removed: true, replacedAt: after }
      ]
    },
    student: {
      findMany: async () => [
        { id: 'moved', userId: 'user-moved', semester: 2, section: 'A', department: 'CS', isGraduated: false, user: { isActive: true, deletedAt: null } },
        { id: 'disabled', userId: 'user-disabled', semester: 1, section: 'A', department: 'CS', isGraduated: false, user: { isActive: false, deletedAt: null } }
      ]
    },
    routine: {
      findMany: async () => [
        { id: 'moved-class', subjectId: 'maths', instructorId: 'teacher', semester: 1, section: 'A', department: 'CS', dayOfWeek: 'MONDAY', startTime: '09:00', createdAt: before },
        // Added after the day: not part of it.
        { id: 'new-class', subjectId: 'chemistry', instructorId: 'teacher', semester: 1, section: 'A', department: 'CS', dayOfWeek: 'FRIDAY', startTime: '13:00', createdAt: after }
      ]
    },
    subject: { findMany: async ({ where }) => where.id.in.map((id) => ({ id })) },
    instructor: { findMany: async ({ where }) => where.id.in.map((id) => ({ id })) },
    // Removed after the day: both students were on maths and physics then.
    subjectEnrollment: { findMany: async () => [] },
    subjectEnrollmentRemoval: {
      findMany: async () => ['maths', 'physics'].flatMap((subjectId) => [
        { subjectId, studentId: 'moved' },
        { subjectId, studentId: 'disabled' }
      ])
    },
    attendance: {
      findMany: async () => [],
      createMany: async ({ data }) => { created.push(...data) }
    }
  }
  const snapshots = []
  prisma.$transaction = async (work, options) => { snapshots.push(options?.isolationLevel); return work(prisma) }
  const { syncClosedRoutineAbsences } = loadWithMocks(src('services', 'attendance', 'gate-window.service.js'), { '../../utils/prisma': prisma })

  await syncClosedRoutineAbsences(new Date(day.end.getTime() - 1))

  assert.deepEqual(
    created.map((record) => `${record.studentId}:${record.subjectId}`).sort(),
    ['disabled:maths', 'disabled:physics', 'moved:maths', 'moved:physics']
  )
  // The windows and the roster were read from one snapshot.
  assert.deepEqual(snapshots, ['RepeatableRead'])
})

test('an earlier day keeps the gate windows and holiday it had', async () => {
  const day = getDayRange('2026-12-04') // a Friday
  const before = new Date(day.start.getTime() - 86400000)
  const after = new Date(day.end.getTime() + 3600000)
  const versionsOf = { window: [], holiday: [] }
  const current = { windows: [], holidays: [] }
  const prisma = {
    gateScanWindow: { findMany: async () => current.windows },
    gateScanWindowVersion: { findMany: async () => versionsOf.window },
    attendanceHoliday: { findMany: async () => current.holidays },
    attendanceHolidayVersion: { findMany: async () => versionsOf.holiday }
  }
  const { getGateDayAsOf } = loadWithMocks(src('services', 'attendance', 'gate-window.service.js'), { '../../utils/prisma': prisma })
  const reference = new Date(day.end.getTime() - 1)

  // The day's only window was disabled after it, and another deleted after it.
  current.windows = [{ id: 'disabled', dayOfWeek: 'FRIDAY', startTime: '06:00', endTime: '07:00', allowedSemesters: [1], isActive: false, createdAt: before }]
  versionsOf.window = [
    { windowId: 'disabled', dayOfWeek: 'FRIDAY', startTime: '06:00', endTime: '07:00', allowedSemesters: [1], isActive: true, createdAt: before, removed: false, replacedAt: after },
    { windowId: 'deleted', dayOfWeek: 'FRIDAY', startTime: '08:00', endTime: '09:00', allowedSemesters: [2], isActive: true, createdAt: before, removed: true, replacedAt: after }
  ]
  let gateDay = await getGateDayAsOf(reference)
  assert.deepEqual(gateDay.windows.map((window) => window.id), ['disabled', 'deleted'])
  assert.deepEqual([...gateDay.semesterCutoffMap.keys()].sort(), [1, 2])

  // A window added after the day, or one moved to Friday after it, is not part of it.
  current.windows = [
    { id: 'new', dayOfWeek: 'FRIDAY', startTime: '06:00', endTime: '07:00', allowedSemesters: [1], isActive: true, createdAt: after },
    { id: 'moved', dayOfWeek: 'FRIDAY', startTime: '06:00', endTime: '07:00', allowedSemesters: [1], isActive: true, createdAt: before }
  ]
  versionsOf.window = [{ windowId: 'moved', dayOfWeek: 'MONDAY', startTime: '06:00', endTime: '07:00', allowedSemesters: [1], isActive: true, createdAt: before, removed: false, replacedAt: after }]
  gateDay = await getGateDayAsOf(reference)
  assert.deepEqual(gateDay.windows, [])

  // A holiday added after the day does not cancel it; one removed after it still does.
  current.holidays = [{ id: 'late', date: day.start, title: 'Added later', isActive: true, createdAt: after }]
  versionsOf.holiday = []
  assert.equal((await getGateDayAsOf(reference)).holiday, null)
  current.holidays = []
  versionsOf.holiday = [{ holidayId: 'gone', date: day.start, title: 'Festival', isActive: true, createdAt: before, removed: true, replacedAt: after }]
  assert.equal((await getGateDayAsOf(reference)).holiday?.title, 'Festival')
})

test('a change made exactly at the next campus midnight belongs to the next day', async () => {
  const day = getDayRange('2026-12-04') // a Friday
  const before = new Date(day.start.getTime() - 86400000)
  const queries = []
  const prisma = {
    gateScanWindow: { findMany: async () => [{ id: 'w', dayOfWeek: 'FRIDAY', startTime: '06:00', endTime: '07:00', allowedSemesters: [1], isActive: false, createdAt: before }] },
    gateScanWindowVersion: {
      findMany: async ({ where }) => {
        queries.push(where)
        const version = { windowId: 'w', dayOfWeek: 'FRIDAY', startTime: '06:00', endTime: '07:00', allowedSemesters: [1], isActive: true, createdAt: before, removed: false, replacedAt: day.end }
        return [version].filter((row) => (where.replacedAt.gte ? row.replacedAt >= where.replacedAt.gte : row.replacedAt > where.replacedAt.gt))
      }
    },
    attendanceHoliday: { findMany: async () => [] },
    attendanceHolidayVersion: { findMany: async () => [] }
  }
  const { getGateDayAsOf } = loadWithMocks(src('services', 'attendance', 'gate-window.service.js'), { '../../utils/prisma': prisma })

  const gateDay = await getGateDayAsOf(new Date(day.end.getTime() - 1))
  assert.deepEqual(gateDay.windows.map((window) => window.id), ['w'])
  assert.deepEqual(queries, [{ replacedAt: { gte: day.end } }])
})
