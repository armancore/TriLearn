const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { createRequire } = require('node:module')
const { createServiceResponder } = require('../src/utils/serviceResult')

const load = (name, prisma, extras = {}) => {
  // Services now run roster writes in a callback transaction under the
  // enrollment lock; mocks written for the array form get both.
  if (prisma && typeof prisma === 'object') {
    const arrayTransaction = prisma.$transaction
    if (arrayTransaction) {
      prisma.$transaction = async (work, ...rest) => {
        const out = await arrayTransaction(work, ...rest)
        // An array-only mock hands a callback straight back; run it.
        return typeof work === 'function' && out === work ? work(prisma) : out
      }
    }
    prisma.$executeRaw = prisma.$executeRaw || (async () => 1)
    prisma.subjectEnrollmentExclusion = prisma.subjectEnrollmentExclusion || {
      findMany: async () => [],
      deleteMany: async () => ({ count: 0 }),
      createMany: async () => ({ count: 0 })
    }
  }
  const file = path.resolve(__dirname, '../src/services', name + '.js')
  const localRequire = createRequire(file)
  const before = new Map(Object.entries(require.cache))
  const mocks = {
    '../utils/prisma': prisma,
    '../utils/audit': { recordAuditLog: async () => {} },
    '../utils/fileStorage': { buildUploadedFileUrl: () => '/uploads/test.pdf', uploadPath: __dirname, getFileBuffer: async () => Buffer.from('file') },
    '../utils/uploadRecords': { attachUploadedFileToEntity: async () => {} },
    '../middleware/upload.middleware': { removeUploadedFile: async () => {} },
    ...extras
  }
  for (const [request, exports] of Object.entries(mocks)) {
    let id
    // A default mock the service has no such path for is left out.
    try { id = localRequire.resolve(request) } catch { continue }
    require.cache[id] = { id, filename: id, loaded: true, exports }
  }
  delete require.cache[file]
  try { return require(file) } finally {
    for (const id of Object.keys(require.cache)) {
      if (id.includes(`${path.sep}src${path.sep}`) || Object.values(mocks).includes(require.cache[id]?.exports)) {
        if (before.has(id)) require.cache[id] = before.get(id)
        else delete require.cache[id]
      }
    }
  }
}
const call = async (fn, context) => {
  const result = createServiceResponder()
  const response = (await fn(context, result)) || result.toServiceResult()
  return { ...response, statusCode: response.statusCode || 200 }
}
const coordinator = { user: { id: 'coord', role: 'COORDINATOR', coordinator: { department: 'CS' } }, coordinator: { department: 'CS' }, query: {}, params: {}, body: {} }

test('assignment listing scopes both results and count, including a foreign subject filter', async () => {
  const queries = []
  const { getAllAssignments } = load('assignment.service', { assignment: {
    findMany: async ({ where }) => { queries.push(where); return [] },
    count: async ({ where }) => { queries.push(where); return 0 }
  } })
  await call(getAllAssignments, { ...coordinator, query: { subjectId: 'foreign' } })
  assert.deepEqual(queries, Array(2).fill({ subjectId: 'foreign', subject: { department: 'CS' } }))
  assert.equal((await call(getAllAssignments, { ...coordinator, coordinator: null })).statusCode, 403)
  queries.length = 0
  await call(getAllAssignments, { ...coordinator, user: { role: 'ADMIN' } })
  assert.deepEqual(queries, [{}, {}])
})

test('all attached file types enforce coordinator department even for the original uploader', async () => {
  for (const entityType of ['ASSIGNMENT', 'SUBMISSION', 'TASK', 'TASK_SUBMISSION', 'STUDY_MATERIAL']) {
    let department = 'Foreign'
    const entity = { id: 'entity', subjectId: 'subject', instructorId: 'teacher', studentId: 'student', assignment: { subjectId: 'subject', instructorId: 'teacher' }, task: { subjectId: 'subject', instructorId: 'teacher' } }
    const prisma = {
      uploadedFile: { findUnique: async () => ({ uploadedById: 'coord', entityType, entityId: 'entity' }) },
      subject: { findUnique: async () => ({ department }) },
      ...Object.fromEntries(['assignment', 'submission', 'task', 'taskSubmission', 'studyMaterial'].map(name => [name, { findUnique: async () => entity }]))
    }
    const { serveUploadedFile } = load('upload.service', prisma)
    const context = { ...coordinator, params: { filename: 'test.pdf' } }
    assert.equal((await call(serveUploadedFile, context)).statusCode, 403, entityType)
    department = 'CS'
    assert.notEqual((await call(serveUploadedFile, context)).statusCode, 403, entityType)
    assert.equal((await call(serveUploadedFile, { ...context, user: { ...coordinator.user, coordinator: null } })).statusCode, 403)
  }
})

test('material create/delete and both list routes use the parent subject department', async () => {
  let department = 'Foreign'
  let writes = 0
  const queries = []
  const materialPrisma = {
    subject: { findUnique: async () => ({ department, instructorId: 'teacher' }) },
    studyMaterial: {
      findUnique: async () => ({ id: 'material', subject: { department } }),
      create: async () => { writes++; return { id: 'material' } },
      delete: async () => { writes++ },
      findMany: async ({ where }) => { queries.push(where); return [] }, count: async () => 0
    }
  }
  materialPrisma.$transaction = async (fn) => fn(materialPrisma)
  materialPrisma.$queryRaw = async () => [{ department, instructorId: 'teacher' }]
  const svc = load('studyMaterial.service', materialPrisma)
  const context = { ...coordinator, body: { subjectId: 'subject', title: 'Title', description: 'Description' }, params: { id: 'material', subjectId: 'subject' } }
  assert.equal((await call(svc.createMaterial, context)).statusCode, 403)
  assert.equal((await call(svc.deleteMaterial, context)).statusCode, 403)
  assert.equal(writes, 0)
  department = 'CS'
  assert.equal((await call(svc.createMaterial, context)).statusCode, 201)
  await call(svc.deleteMaterial, context)
  assert.equal(writes, 2)
  await call(svc.getAllMaterials, context)
  await call(svc.getMaterialsBySubject, context)
  assert.ok(queries.every(where => where.subject.department === 'CS'))
})

test('student subject details omit peers while staff keep the roster and counts', async () => {
  const { getSubjectById } = load('subject.service', {
    student: { findUnique: async () => ({ id: 'student' }) },
    subject: { findFirst: async ({ include }) => ({ id: 'subject', _count: { enrollments: 2 }, ...(include.enrollments ? { enrollments: [{ student: { fatherPhone: 'private' } }] } : {}) }) }
  })
  const student = await call(getSubjectById, { user: { id: 'user', role: 'STUDENT' }, params: { id: 'subject' } })
  assert.equal(student.body.subject.enrollments, undefined)
  assert.equal(student.body.subject._count.enrollments, 2)
  const staff = await call(getSubjectById, { user: { role: 'ADMIN' }, params: { id: 'subject' } })
  assert.equal(staff.body.subject.enrollments.length, 1)
})

test('instructor profile tickets stay in assigned subjects; admin retains full history', async () => {
  const tickets = [{ id: 'own', attendance: { subjectId: 'own-subject' } }, { id: 'foreign', attendance: { subjectId: 'foreign-subject' } }]
  const svc = load('studentProfile.service', {
    student: { findFirst: async () => ({ id: 'student', user: { id: 'user' } }) },
    subject: { findMany: async () => [{ id: 'own-subject' }] },
    subjectEnrollment: { findFirst: async () => ({ id: 'enrollment' }) },
    ...Object.fromEntries(['attendance', 'mark', 'submission', 'taskSubmission', 'disciplinaryRecord'].map(name => [name, { findMany: async () => [] }])),
    absenceTicket: { findMany: async ({ where }) => tickets.filter(t => !where.attendance || where.attendance.subjectId.in.includes(t.attendance.subjectId)) }
  })
  const context = { user: { id: 'teacher-user', role: 'INSTRUCTOR' }, instructor: { id: 'teacher' }, params: { studentId: 'student' } }
  assert.deepEqual((await call(svc.getStudentProfile, context)).body.absenceTickets.map(t => t.id), ['own'])
  assert.equal((await call(svc.getStudentProfile, { ...context, user: { role: 'ADMIN' } })).body.absenceTickets.length, 2)
})

test('instructors cannot view profiles of students outside their subjects', async () => {
  const enrollmentQueries = []
  const loadWith = (subjects, enrollment) => load('studentProfile.service', {
    student: { findFirst: async () => ({ id: 'student', fatherPhone: 'private', user: { id: 'user' } }) },
    subject: { findMany: async () => subjects },
    subjectEnrollment: { findFirst: async ({ where }) => { enrollmentQueries.push(where); return enrollment } }
  })
  const context = { user: { id: 'teacher-user', role: 'INSTRUCTOR' }, instructor: { id: 'teacher' }, params: { studentId: 'student' } }

  const noSubjects = await call(loadWith([], null).getStudentProfile, context)
  assert.equal(noSubjects.statusCode, 403)
  assert.equal(noSubjects.body.student, undefined)

  const notEnrolled = await call(loadWith([{ id: 'own-subject' }], null).getStudentProfile, context)
  assert.equal(notEnrolled.statusCode, 403)
  assert.deepEqual(enrollmentQueries[enrollmentQueries.length - 1], { studentId: 'student', subjectId: { in: ['own-subject'] } })
})

test('profile completion rejects changed section, accepts unchanged or omitted section without writing it', async () => {
  const writes = []
  const tx = { user: { update: async () => ({ id: 'user' }) }, student: { update: async ({ data }) => writes.push(data) } }
  const svc = load('auth.profile.service', {
    student: { findUnique: async () => ({ section: 'A' }) }, $transaction: async fn => fn(tx)
  })
  const body = { phone: '9800000000', fatherName: 'Father', motherName: 'Mother', fatherPhone: '9800000000', motherPhone: '9800000000', localGuardianName: 'Guardian', localGuardianAddress: 'Address', localGuardianPhone: '9800000000', permanentAddress: 'Address', temporaryAddress: 'Address', dateOfBirth: '2005-01-01', section: 'B' }
  const context = { user: { id: 'user', role: 'STUDENT' }, body }
  assert.equal((await call(svc.completeProfile, context)).statusCode, 403)
  assert.equal(writes.length, 0)
  for (const section of ['A', undefined]) {
    assert.equal((await call(svc.completeProfile, { ...context, body: { ...body, section } })).statusCode, 200)
  }
  assert.equal(writes.length, 2)
  assert.ok(writes.every(data => !Object.prototype.hasOwnProperty.call(data, 'section')))
})

test('import polling denies foreign and unrelated jobs before reading their state', async () => {
  let job = { id: '1', name: 'bulk-student-import', data: { user: { id: 'other' } }, getState: async () => { throw new Error('must not read state') } }
  const { getStudentImportJob } = load('bulkImport.service', {}, {
    '../jobs/notificationQueue': { BULK_STUDENT_IMPORT_JOB: 'bulk-student-import', notificationQueue: { getJob: async () => job } }
  })
  const context = { ...coordinator, params: { jobId: '1' } }
  assert.equal((await call(getStudentImportJob, context)).statusCode, 404)
  job = { ...job, name: 'send-email', data: { user: { id: 'coord' } } }
  assert.equal((await call(getStudentImportJob, context)).statusCode, 404)
  assert.equal((await call(getStudentImportJob, { ...context, user: { role: 'ADMIN' } })).statusCode, 404)
  job = { ...job, name: 'bulk-student-import', getState: async () => 'completed', returnvalue: { summary: 'own' } }
  assert.equal((await call(getStudentImportJob, context)).body.result.summary, 'own')
  assert.equal((await call(getStudentImportJob, { ...context, user: { role: 'ADMIN' } })).statusCode, 200)
})

test('password change commits password cutoff and refresh revocation in one transaction', async () => {
  const calls = []
  const tx = { user: { updateMany: async (args) => { calls.push(args); return { count: 1 } }, findUnique: async () => ({ id: 'user' }) }, refreshToken: { updateMany: async args => { calls.push(args); return { count: 2 } } } }
  const svc = load('auth.account.service', {
    user: { findUnique: async () => ({ id: 'user', password: 'hash' }) },
    $transaction: async (fn, options) => { assert.equal(options.isolationLevel, 'Serializable'); return fn(tx) }
  }, {
    bcryptjs: { compare: async p => p === 'CurrentPass123!' },
    '../utils/security': { hashPassword: async () => 'new-hash', isKnownWeakPassword: () => false },
    '../utils/accessTokenRevocation': { revokeSessions: async () => 0, getRequestSessionId: () => null, revokeAccessTokenFromRequest: async () => true }
  })
  assert.equal((await call(svc.changePassword, { user: { id: 'user' }, body: { currentPassword: 'CurrentPass123!', newPassword: 'NewPassword123!' } })).statusCode, 200)
  assert.ok(calls[0].data.passwordChangedAt instanceof Date)
  assert.deepEqual(calls[0].where, { id: 'user', password: 'hash' })
  assert.deepEqual(calls[1].where, { userId: 'user', revokedAt: null })
})

test('password change refuses to overwrite a password reset that landed meanwhile', async () => {
  let refreshRevoked = false
  const tx = { user: { updateMany: async () => ({ count: 0 }), findUnique: async () => ({ id: 'user' }) }, refreshToken: { updateMany: async () => { refreshRevoked = true; return { count: 1 } } } }
  const svc = load('auth.account.service', {
    user: { findUnique: async () => ({ id: 'user', password: 'hash' }) },
    $transaction: async fn => fn(tx)
  }, {
    bcryptjs: { compare: async p => p === 'CurrentPass123!' },
    '../utils/security': { hashPassword: async () => 'new-hash', isKnownWeakPassword: () => false },
    '../utils/accessTokenRevocation': { revokeSessions: async () => 0, getRequestSessionId: () => null, revokeAccessTokenFromRequest: async () => true }
  })
  const result = await call(svc.changePassword, { user: { id: 'user' }, body: { currentPassword: 'CurrentPass123!', newPassword: 'NewPassword123!' } })
  assert.equal(result.statusCode, 409)
  assert.equal(refreshRevoked, false)
})

test('password change is refused while the server is at its password check limit', async () => {
  let compared = false
  const svc = load('auth.account.service', {
    user: { findUnique: async () => ({ id: 'user', password: 'hash' }) }
  }, {
    bcryptjs: { compare: async () => { compared = true; return true } },
    '../utils/passwordCheckBudget': { runPasswordCheck: async () => ({ busy: true }) }
  })
  const result = await call(svc.changePassword, { user: { id: 'user' }, body: { currentPassword: 'CurrentPass123!', newPassword: 'NewPassword123!' } })
  assert.equal(result.statusCode, 503)
  assert.equal(result.body.code, 'PASSWORD_CHECK_BUSY')
  assert.equal(compared, false)
})

test('change-password route is rate limited per account', () => {
  const fs = require('node:fs')
  const routes = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'auth.routes.js'), 'utf8')
  assert.match(routes, /'\/change-password', protect, changePasswordLimiter,/)
  const limits = fs.readFileSync(path.join(__dirname, '..', 'src', 'middleware', 'rateLimit.middleware.js'), 'utf8')
  assert.match(limits, /prefixSuffix: 'change-password'[\s\S]*?keyGenerator: actorRateLimitKey/)
})

test('refresh rotation rejects concurrent consumption and password cutoffs, but accepts a live session', async () => {
  let count = 0
  let passwordChangedAt = null
  let created = 0
  const tx = {
    user: { findUnique: async () => ({ isActive: true, passwordChangedAt }) },
    refreshToken: { updateMany: async () => ({ count }), findUnique: async () => ({ id: 'old-id', familyId: null }), create: async () => { created++ } }
  }
  const { issueAuthSession } = load('session.service', { $transaction: async (fn, options) => { assert.equal(options.isolationLevel, 'Serializable'); return fn(tx) } }, {
    '../utils/token': { signAccessToken: () => 'access', signRefreshToken: () => 'refresh', verifyRefreshToken: () => ({ iat: 100 }), hashToken: v => v, getRefreshTokenExpiry: () => new Date(Date.now() + 1000) },
    '../utils/accessTokenRevocation': { revokeSessions: async () => 0, getRequestSessionId: () => null, trackAccessToken: async () => {} }
  })
  const issue = () => issueAuthSession({ id: 'user' }, {}, { get: () => '' }, 'old', { setRefreshCookie: false })
  await assert.rejects(issue, /no longer valid/)
  count = 1
  passwordChangedAt = new Date(100_000)
  await assert.rejects(issue, /no longer valid/)
  assert.equal(created, 0)
  passwordChangedAt = null
  assert.equal((await issue()).refreshToken, 'refresh')
  assert.equal(created, 1)
})

test('a refresh rotation that overlaps a reuse cutoff is refused even without Redis', async () => {
  // The outer refresh check ran before the cutoff; the reuse cutoff commits
  // while the rotation waits, and Redis could not revoke the family.
  let sessionsRevokedAt = null
  let created = 0
  const tx = {
    user: { findUnique: async () => ({ isActive: true, passwordChangedAt: null, sessionsRevokedAt }) },
    refreshToken: { updateMany: async () => ({ count: 1 }), findUnique: async () => ({ id: 'old-id', familyId: 'family' }), create: async () => { created++ } }
  }
  const { issueAuthSession } = load('session.service', { $transaction: async fn => { sessionsRevokedAt = new Date(100_000); return fn(tx) } }, {
    '../utils/token': { signAccessToken: () => 'access', signRefreshToken: () => 'refresh', verifyRefreshToken: () => ({ iat: 100 }), hashToken: v => v, getRefreshTokenExpiry: () => new Date(Date.now() + 1000) },
    '../utils/accessTokenRevocation': { revokeSessions: async () => { throw new Error('redis down') }, getRequestSessionId: () => null, trackAccessToken: async () => {} }
  })
  await assert.rejects(issueAuthSession({ id: 'user' }, {}, { get: () => '' }, 'old', { setRefreshCookie: false }), /no longer valid/)
  assert.equal(created, 0)
})

test('native logout revokes supplied refresh token, and web logout still uses its cookie', async () => {
  const tokens = []
  const svc = load('auth.session.service', { refreshToken: { findFirst: async () => null, updateMany: async ({ where }) => tokens.push(where.tokenHash) } }, {
    '../utils/token': { hashToken: v => v, getRefreshCookieOptions: () => ({}), getAccessCookieOptions: () => ({}), ACCESS_TOKEN_COOKIE_NAME: 'accessToken' },
    '../utils/accessTokenRevocation': { revokeSessions: async () => 0, getRequestSessionId: () => null, revokeAccessTokenFromRequest: async () => true },
    '../middleware/csrf.middleware': { clearCsrfCookie: () => {} }
  })
  await call(svc.logout, { get: () => 'mobile', body: { refreshToken: 'native-refresh' }, cookies: {} })
  await call(svc.logout, { get: () => '', body: { refreshToken: 'ignored-body' }, cookies: { refreshToken: 'web-refresh' } })
  assert.deepEqual(tokens, ['native-refresh', 'web-refresh'])
})

test('native logout removes the push token of the refresh token owner only', async () => {
  const deletions = []
  const svc = load('auth.session.service', {
    refreshToken: {
      findFirst: async ({ where }) => (where.tokenHash === 'native-refresh' ? { id: 'refresh-row', userId: 'owner', familyId: 'sign-in-1' } : null),
      updateMany: async () => ({ count: 1 })
    },
    deviceToken: { deleteMany: async ({ where }) => { deletions.push(where); return { count: 1 } } }
  }, {
    '../utils/token': { hashToken: v => v, getRefreshCookieOptions: () => ({}), getAccessCookieOptions: () => ({}), ACCESS_TOKEN_COOKIE_NAME: 'accessToken' },
    '../utils/accessTokenRevocation': { revokeSessions: async () => 0, getRequestSessionId: () => null, revokeAccessTokenFromRequest: async () => true },
    '../middleware/csrf.middleware': { clearCsrfCookie: () => {} }
  })

  await call(svc.logout, { get: () => 'mobile', body: { refreshToken: 'native-refresh', pushToken: 'push-1' }, cookies: {} })
  await call(svc.logout, { get: () => 'mobile', body: { refreshToken: 'unknown-refresh', pushToken: 'someone-elses-push' }, cookies: {} })

  // Only the registration this sign-in made (or one older than sessions on
  // registrations): a newer sign-in on the phone keeps its own.
  assert.deepEqual(deletions, [{ token: 'push-1', userId: 'owner', OR: [{ sessionId: 'sign-in-1' }, { sessionId: null }] }])
})

test('a push registration records the sign-in that made it, and unregistering leaves a newer one alone', async () => {
  const writes = []
  const svc = load('notification.service', {
    deviceToken: {
      upsert: async (args) => { writes.push(['upsert', args]); return {} },
      deleteMany: async (args) => { writes.push(['delete', args]); return { count: 0 } }
    }
  }, {
    '../utils/accessTokenRevocation': { getRequestSessionId: () => 'sign-in-2' },
    '../utils/realtime': { emitNotificationsReadAll: () => {}, emitNotificationRead: () => {} }
  })
  await call(svc.registerDeviceToken, { user: { id: 'owner' }, body: { token: 'push-1', platform: 'ANDROID' } })
  await call(svc.unregisterDeviceToken, { user: { id: 'owner' }, body: { token: 'push-1' } })
  assert.equal(writes[0][1].create.sessionId, 'sign-in-2')
  assert.equal(writes[0][1].update.sessionId, 'sign-in-2')
  assert.deepEqual(writes[1][1].where.OR, [{ sessionId: 'sign-in-2' }, { sessionId: null }])
})

test('login authenticated against an old password cannot issue after a concurrent password change', async () => {
  let storedPassword = 'new-hash'
  let created = 0
  const tx = {
    user: { findUnique: async () => ({ id: 'user', isActive: true, password: storedPassword }) },
    refreshToken: { create: async () => { created++ } }
  }
  const { issueAuthSession } = load('session.service', { $transaction: async fn => fn(tx) }, {
    '../utils/token': { signAccessToken: () => 'access', signRefreshToken: () => 'refresh', hashToken: v => v, getRefreshTokenExpiry: () => new Date(Date.now() + 1000) },
    '../utils/accessTokenRevocation': { revokeSessions: async () => 0, getRequestSessionId: () => null, trackAccessToken: async () => {} }
  })
  const login = () => issueAuthSession({ id: 'user', password: 'old-hash' }, {}, { get: () => '' }, null, { setRefreshCookie: false })
  await assert.rejects(login, /no longer valid/)
  assert.equal(created, 0)
  storedPassword = 'old-hash'
  await login()
  assert.equal(created, 1)
})

test('coordinator subjects default to their department and department-less subjects are out of scope', async () => {
  const created = []
  const coordinatorContext = { user: { id: 'coord-user', role: 'COORDINATOR' }, coordinator: { department: 'CS' } }
  const { createSubject, getSubjectEnrollments } = load('subject.service', {
    subject: {
      findUnique: async ({ where }) => (where.code ? null : { id: 'global', department: null, semester: 1, enrollments: [] }),
      create: async ({ data }) => { created.push(data); return { id: 'new', ...data } }
    },
    department: { findFirst: async () => ({ name: 'CS' }) },
    student: { findMany: async () => [] },
    subjectEnrollment: { createMany: async () => ({ count: 0 }), deleteMany: async () => ({ count: 0 }) },
    $transaction: async (ops) => ops
  })

  await call(createSubject, { ...coordinatorContext, body: { name: 'Algorithms', code: 'CS101', semester: 1 } })
  assert.equal(created[0]?.department, 'CS')

  const roster = await call(getSubjectEnrollments, { ...coordinatorContext, params: { id: 'global' } })
  assert.equal(roster.statusCode, 403)
})

test('a roster is checked inside the enrollment lock, against transfers and scope changes made meanwhile', async () => {
  const coordinatorContext = { user: { id: 'coord-user', role: 'COORDINATOR' }, coordinator: { department: 'CS' } }
  let coordinatorDepartment = 'CS'
  let studentDepartment = 'CS'
  const writes = []
  const order = []
  const { updateSubjectEnrollments } = load('subject.service', {
    subject: { findUnique: async () => ({ id: 'sub', department: 'CS', semester: 1 }) },
    student: {
      findMany: async ({ where }) => {
        order.push('students')
        return where.id && where.department === studentDepartment ? [{ id: 'stu-1' }] : []
      }
    },
    subjectEnrollment: {
      findMany: async () => [],
      createMany: async (args) => { writes.push(args) },
      deleteMany: async (args) => { writes.push(args) },
      count: async () => 1
    },
    subjectEnrollmentExclusion: { deleteMany: async () => ({}), createMany: async () => ({}) },
    $executeRaw: async () => { order.push('lock') },
    $queryRaw: async (strings) => (strings.join('').includes('"Coordinator"')
      ? [{ department: coordinatorDepartment }]
      : [{ instructorId: null, department: 'CS' }]),
    $transaction: async (work) => work
  })
  const send = () => call(updateSubjectEnrollments, { ...coordinatorContext, params: { id: 'sub' }, body: { studentIds: ['stu-1'] } })

  // The student moved department before the roster's lock was taken.
  studentDepartment = 'EEE'
  assert.equal((await send()).statusCode, 400)
  assert.deepEqual(order.slice(0, 2), ['lock', 'students'])
  assert.deepEqual(writes, [])

  // The coordinator moved department.
  studentDepartment = 'CS'
  coordinatorDepartment = 'EEE'
  assert.equal((await send()).statusCode, 403)
  assert.deepEqual(writes, [])

  coordinatorDepartment = 'CS'
  assert.equal((await send()).statusCode, 200)
  assert.ok(writes.length > 0)
})

test('coordinators cannot enroll students from another department and the roster omits private student fields', async () => {
  const studentQueries = []
  const coordinatorContext = { user: { id: 'coord-user', role: 'COORDINATOR' }, coordinator: { department: 'CS' } }
  const privateStudent = {
    id: 'stu-1', rollNumber: 'CS-1', semester: 1, section: 'A', department: 'CS', bloodGroup: 'O+',
    permanentAddress: 'Home', fatherPhone: '000', localGuardianPhone: '111', user: { name: 'Student', email: 's@example.com' }
  }
  const { updateSubjectEnrollments, getSubjectEnrollments } = load('subject.service', {
    subject: {
      findUnique: async () => ({
        id: 'sub', department: 'CS', semester: 1,
        instructor: null,
        enrollments: [{ id: 'enr-1', studentId: 'stu-1', student: privateStudent }]
      })
    },
    student: {
      findMany: async ({ where }) => {
        studentQueries.push(where)
        return where.id ? (where.department === 'CS' ? [{ id: 'stu-1' }] : [{ id: 'stu-1' }, { id: 'eee-1' }]) : []
      }
    },
    subjectEnrollment: { createMany: async () => ({ count: 1 }), deleteMany: async () => ({ count: 0 }), count: async () => 1 },
    $queryRaw: async () => [{ instructorId: null, department: 'CS' }],
    $transaction: async (ops) => ops
  })

  const response = await call(updateSubjectEnrollments, { ...coordinatorContext, params: { id: 'sub' }, body: { studentIds: ['stu-1', 'eee-1'] } })
  assert.equal(response.statusCode, 400)
  assert.equal(studentQueries[0].department, 'CS')

  const roster = await call(getSubjectEnrollments, { ...coordinatorContext, params: { id: 'sub' } })
  assert.equal(roster.statusCode, 200)
  const serialized = JSON.stringify(roster.body ?? roster.data ?? roster)
  assert.doesNotMatch(serialized, /bloodGroup|permanentAddress|fatherPhone|localGuardianPhone/)
  assert.match(serialized, /CS-1/)
})

test('instructors only see department-targeted notices for their own departments', async () => {
  const queries = []
  const { getAllNotices } = load('notice.service', {
    notice: {
      findMany: async ({ where }) => { queries.push(where); return [] },
      count: async () => 0
    }
  })
  await call(getAllNotices, {
    user: { id: 'teacher-user', role: 'INSTRUCTOR' },
    instructor: { id: 'teacher', department: 'CS', departments: ['CS'] },
    query: {}
  })

  assert.deepEqual(queries[0].OR, [{ targetDepartment: null }, { targetDepartment: { in: ['CS'] } }])
})

test('student ID updates reject a sparse sheet with one stray far-away row', async () => {
  const fs = require('node:fs')
  const os = require('node:os')
  const ExcelJS = require('exceljs')
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('Updates')
  sheet.addRow(['currentStudentId', 'newStudentId'])
  sheet.addRow(['CS-001', 'CS-101'])
  sheet.getCell(300000, 1).value = 'x'
  const filePath = path.join(os.tmpdir(), `sparse-ids-${Date.now()}.xlsx`)
  await workbook.xlsx.writeFile(filePath)

  try {
    const { bulkUpdateStudentIds } = load('users.service', { student: { findMany: async () => [] } }, {
      '../utils/fileStorage': { getFileBuffer: async () => null }
    })
    const response = await call(bulkUpdateStudentIds, {
      user: { id: 'admin', role: 'ADMIN' },
      file: { path: filePath, originalname: 'ids.xlsx', filename: path.basename(filePath) }
    })
    assert.equal(response.statusCode, 400)
    assert.match(response.body.message, /too many rows/)
  } finally {
    await fs.promises.unlink(filePath).catch(() => {})
  }
})

test('student ID updates read the sheet from object storage when the upload path is a URL', async () => {
  const fetched = []
  const { bulkUpdateStudentIds } = load('users.service', { student: { findMany: async () => [] } }, {
    '../utils/fileStorage': {
      getFileBuffer: async (name) => { fetched.push(name); return Buffer.from('currentStudentId,newStudentId\nCS-001,CS-101\n') }
    },
    '../utils/temporaryUploads': { disposeTemporaryUpload: async () => {} }
  })
  const response = await call(bulkUpdateStudentIds, {
    user: { id: 'admin', role: 'ADMIN' },
    file: { path: '/api/v1/uploads/ids-1.csv', originalname: 'ids.csv', filename: 'ids-1.csv' }
  })

  assert.deepEqual(fetched, ['ids-1.csv'])
  // The sheet was read: the row is checked against the students (none exist here).
  assert.doesNotMatch(JSON.stringify(response.body), /ENOENT|no such file/)
  assert.match(JSON.stringify(response.body), /CS-001/)
})

test('student ID updates dispose of the uploaded sheet after processing', async () => {
  const disposed = []
  const { bulkUpdateStudentIds } = load('users.service', { student: { findMany: async () => [] } }, {
    '../utils/temporaryUploads': { disposeTemporaryUpload: async (file) => { disposed.push(file) } }
  })
  const file = { path: path.join(__dirname, 'does-not-exist.csv'), originalname: 'ids.csv', filename: 'ids-1.csv' }
  const response = await call(bulkUpdateStudentIds, { user: { id: 'admin', role: 'ADMIN' }, file })

  assert.equal(response.statusCode, 400)
  assert.deepEqual(disposed, [file])
})

test('logout revokes the whole sign-in family, including a successor from a concurrent refresh', async () => {
  const revocations = []
  const svc = load('auth.session.service', {
    refreshToken: {
      findFirst: async () => ({ id: 'token-a', userId: 'user', familyId: 'family-1' }),
      updateMany: async ({ where }) => { revocations.push(where); return { count: 1 } }
    }
  }, {
    '../utils/token': { hashToken: v => v, getRefreshCookieOptions: () => ({}), getAccessCookieOptions: () => ({}), ACCESS_TOKEN_COOKIE_NAME: 'accessToken' },
    '../utils/accessTokenRevocation': { revokeSessions: async () => 0, getRequestSessionId: () => null, revokeAccessTokenFromRequest: async () => true },
    '../middleware/csrf.middleware': { clearCsrfCookie: () => {} }
  })

  const response = await call(svc.logout, { get: () => '', body: {}, cookies: { refreshToken: 'token-a-value' } })

  assert.equal(response.statusCode, 200)
  const familyRevocations = revocations.filter((where) => where.OR)
  assert.equal(familyRevocations.length, 2, 'a second pass catches a successor committed during the first')
  assert.deepEqual(familyRevocations[0], { userId: 'user', revokedAt: null, OR: [{ familyId: 'family-1' }, { id: 'family-1' }] })
})

test('access tokens carry their sign-in family as the session id', async () => {
  const signed = []
  const tx = {
    user: { findUnique: async () => ({ isActive: true, passwordChangedAt: null }) },
    refreshToken: {
      updateMany: async () => ({ count: 1 }),
      findUnique: async () => ({ id: 'token-a', familyId: 'family-1' }),
      create: async () => {}
    }
  }
  const { issueAuthSession } = load('session.service', { $transaction: async (fn) => fn(tx) }, {
    '../utils/token': {
      signAccessToken: (_user, options) => { signed.push(options); return 'access' },
      signRefreshToken: () => 'refresh',
      verifyRefreshToken: () => ({ iat: 100 }),
      hashToken: v => v,
      getRefreshTokenExpiry: () => new Date(Date.now() + 1000)
    },
    '../utils/accessTokenRevocation': { trackAccessToken: async () => {} }
  })

  await issueAuthSession({ id: 'user' }, {}, { get: () => '' }, 'old', { setRefreshCookie: false })
  assert.deepEqual(signed[0], { sessionId: 'family-1' }, 'a rotated token keeps the family as its session')

  await issueAuthSession({ id: 'user', password: 'x' }, {}, { get: () => '' }, null, { setRefreshCookie: false }).catch(() => {})
})

test('logout revokes the sign-in session so a raced access token is refused', async () => {
  const revokedSessions = []
  const svc = load('auth.session.service', {
    refreshToken: {
      findFirst: async () => ({ id: 'token-a', userId: 'user', familyId: 'family-1' }),
      updateMany: async () => ({ count: 1 })
    }
  }, {
    '../utils/token': { hashToken: v => v, getRefreshCookieOptions: () => ({}), getAccessCookieOptions: () => ({}), ACCESS_TOKEN_COOKIE_NAME: 'accessToken' },
    '../utils/accessTokenRevocation': {
      revokeAccessTokenFromRequest: async () => true,
      getRequestSessionId: () => 'family-1',
      revokeSessions: async (ids) => { revokedSessions.push(ids); return ids.length }
    },
    '../middleware/csrf.middleware': { clearCsrfCookie: () => {} }
  })

  const response = await call(svc.logout, { get: () => '', body: {}, cookies: { refreshToken: 'token-a-value' } })

  assert.equal(response.statusCode, 200)
  assert.deepEqual(revokedSessions, [['family-1', 'family-1']])
})

test('logout reports a partial sign-out when the session cannot be revoked', async () => {
  const svc = load('auth.session.service', {
    refreshToken: {
      findFirst: async () => ({ id: 'token-a', userId: 'user', familyId: 'family-1' }),
      updateMany: async () => ({ count: 1 })
    }
  }, {
    '../utils/token': { hashToken: v => v, getRefreshCookieOptions: () => ({}), getAccessCookieOptions: () => ({}), ACCESS_TOKEN_COOKIE_NAME: 'accessToken' },
    '../utils/accessTokenRevocation': {
      revokeAccessTokenFromRequest: async () => true,
      getRequestSessionId: () => null,
      revokeSessions: async () => { throw new Error('redis down') }
    },
    '../middleware/csrf.middleware': { clearCsrfCookie: () => {} }
  })

  const response = await call(svc.logout, { get: () => '', body: {}, cookies: { refreshToken: 'token-a-value' } })
  assert.equal(response.statusCode, 503)
  assert.equal(response.body.sessionCleared, true)
})

test('device tokens record their push provider, and older iOS registrations count as APNs', async () => {
  const upserts = []
  const { registerDeviceToken } = load('notification.service', {
    deviceToken: { upsert: async (payload) => { upserts.push(payload); return {} } }
  })
  const user = { id: 'user-1', role: 'STUDENT' }

  await call(registerDeviceToken, { user, body: { token: 'fcm-token-ios-0001', platform: 'IOS', provider: 'FCM' } })
  await call(registerDeviceToken, { user, body: { token: 'apns-token-old-0001', platform: 'IOS' } })
  await call(registerDeviceToken, { user, body: { token: 'fcm-token-android-1', platform: 'ANDROID' } })

  assert.deepEqual(upserts.map((entry) => entry.create.provider), ['FCM', 'APNS', 'FCM'])
  assert.deepEqual(upserts.map((entry) => entry.update.provider), ['FCM', 'APNS', 'FCM'])
})

test('subject detail gives staff only teaching fields of enrolled students', async () => {
  const queries = []
  const { getSubjectById } = load('subject.service', {
    subject: { findFirst: async (args) => { queries.push(args); return { id: 'sub', enrollments: [] } } }
  })

  const response = await call(getSubjectById, { ...coordinator, params: { id: 'sub' } })
  assert.equal(response.statusCode, 200)
  const studentShape = queries[0].include.enrollments.include.student
  assert.ok(studentShape.select, 'student fields are selected explicitly')
  for (const privateField of ['bloodGroup', 'permanentAddress', 'temporaryAddress', 'fatherPhone', 'motherPhone', 'localGuardianPhone', 'dateOfBirth']) {
    assert.equal(studentShape.select[privateField], undefined, `${privateField} is not returned`)
  }
  assert.equal(studentShape.select.rollNumber, true)
})

test('instructors see only their enrolled students, not every enrollment candidate', async () => {
  let candidateQueries = 0
  const { getSubjectEnrollments } = load('subject.service', {
    subject: {
      findFirst: async () => ({ id: 'sub' }),
      findUnique: async () => ({
        id: 'sub', department: 'CS', semester: 1, instructor: null,
        enrollments: [{ id: 'e1', studentId: 'stu-1', student: { id: 'stu-1', rollNumber: 'CS-1', semester: 1, section: 'A', department: 'CS', user: { name: 'In Class', email: 'in@example.com' } } }]
      })
    },
    student: { findMany: async () => { candidateQueries += 1; return [{ id: 'stu-2', rollNumber: 'CS-2', user: { name: 'Other', email: 'other@example.com' } }] } }
  })

  const response = await call(getSubjectEnrollments, { user: { id: 'teacher-user', role: 'INSTRUCTOR' }, params: { id: 'sub' } })
  assert.equal(response.statusCode, 200)
  assert.equal(candidateQueries, 0)
  assert.deepEqual(response.body.students.map((student) => student.id), ['stu-1'])
  assert.doesNotMatch(JSON.stringify(response.body), /other@example.com/)
})

test('coordinators cannot change or delete a shared timetable entry with no department', async () => {
  const writes = []
  const shared = { id: 'r1', department: null, semester: 1, subject: {}, instructor: {} }
  const { updateRoutine, deleteRoutine } = load('routine.service', {
    routine: {
      findUnique: async () => shared,
      update: async (args) => { writes.push(args) },
      delete: async (args) => { writes.push(args) }
    }
  })

  const update = await call(updateRoutine, { ...coordinator, params: { id: 'r1' }, body: { subjectId: 's', instructorId: 'i', semester: 1, dayOfWeek: 'MONDAY', startTime: '09:00', endTime: '10:00' } })
  const remove = await call(deleteRoutine, { ...coordinator, params: { id: 'r1' } })
  assert.equal(update.statusCode, 403)
  assert.equal(remove.statusCode, 403)
  assert.equal(writes.length, 0)
})

test('reading one timetable entry applies the same scope as the timetable list', async () => {
  const queries = []
  const { getRoutineById } = load('routine.service', {
    student: { findUnique: async () => ({ id: 'stu', semester: 3, department: 'CS', section: 'A' }) },
    routine: { findFirst: async (args) => { queries.push(args.where); return null } }
  })

  const response = await call(getRoutineById, { user: { id: 'student-user', role: 'STUDENT' }, params: { id: 'other-semester-routine' }, query: {} })
  assert.equal(response.statusCode, 404)
  const [idFilter, scope] = queries[0].AND
  assert.deepEqual(idFilter, { id: 'other-semester-routine' })
  assert.ok(JSON.stringify(scope).includes('"semester":3'))
})

test('disabling an account revokes its refresh tokens and sets a session cutoff', async () => {
  const userWrites = []
  const refreshRevocations = []
  const locks = []
  const db = {
    user: {
      findFirst: async () => ({ id: 'student-user', role: 'STUDENT', isActive: userWrites.length ? userWrites[0].data.isActive : true, student: { department: 'CS' } }),
      updateMany: async (args) => { userWrites.push({ ...args, afterLock: locks.length > 0 }); return { count: 1 } }
    },
    refreshToken: { updateMany: async (args) => { refreshRevocations.push(args); return { count: 2 } } },
    $executeRaw: async (/** @type {string[]} */ strings) => { locks.push(strings.join('')); return 1 }
  }
  db.$transaction = async (/** @type {(tx: any) => any} */ work) => work(db)
  const { toggleUserStatus } = load('users.service', db, {
    '../utils/accessTokenRevocation': { revokeAllAccessTokensForUser: async () => 0 }
  })

  await call(toggleUserStatus, { user: { id: 'admin', role: 'ADMIN' }, params: { id: 'student-user' } })

  assert.equal(userWrites[0].data.isActive, false)
  assert.ok(userWrites[0].data.sessionsRevokedAt instanceof Date)
  // Disabling a student is a roster change: it waits for teaching writes
  // already past their enrollment check.
  assert.match(locks[0], /pg_advisory_xact_lock\(hashtext\('trilearn:enrollment'\)\)/)
  assert.equal(userWrites[0].afterLock, true)
  assert.deepEqual(refreshRevocations[0].where, { userId: 'student-user', revokedAt: null })
})

test('signing out everywhere removes the account push tokens', async () => {
  const deleted = []
  const svc = load('auth.session.service', {
    refreshToken: { findMany: async () => [], updateMany: async () => ({ count: 1 }) },
    deviceToken: { deleteMany: async (args) => { deleted.push(args); return { count: 2 } } }
  }, {
    '../utils/accessTokenRevocation': {
      revokeAccessTokenFromRequest: async () => true,
      revokeAllAccessTokensForUser: async () => true,
      revokeSessions: async () => 0,
      getRequestSessionId: () => null
    }
  })
  const result = await call(svc.logoutAll, { user: { id: 'user', role: 'STUDENT' }, headers: {}, cookies: {}, body: {}, get: () => undefined })
  assert.equal(result.statusCode, 200)
  assert.deepEqual(deleted, [{ where: { userId: 'user' } }])
})

test('forgot password answers the same when the reset email cannot be sent', async () => {
  const previousFlag = process.env.ENABLE_PASSWORD_RESET
  process.env.ENABLE_PASSWORD_RESET = 'true'
  try {
    const svc = load('auth.email.service', {
      user: { findUnique: async () => ({ id: 'user', name: 'Student', email: 'student@example.com' }), update: async () => ({}) }
    }, {
      '../utils/mailer': { sendMail: async () => { throw new Error('smtp down') } },
      '../jobs/notificationQueue': { PASSWORD_RESET_EMAIL_JOB: 'password-reset-email', authEmailQueue: null },
      './auth.shared.service': { waitForMinimumDuration: async () => {} }
    })
    const known = await call(svc.forgotPassword, { body: { email: 'student@example.com' } })
    assert.equal(known.statusCode, 200)
    assert.equal(known.body.message, 'If an account with that email exists, a reset link has been sent.')
  } finally {
    if (previousFlag === undefined) delete process.env.ENABLE_PASSWORD_RESET
    else process.env.ENABLE_PASSWORD_RESET = previousFlag
  }
})

test('only admins rename or delete departments, and assigned staff block deletion', async () => {
  const changes = []
  const prisma = {
    department: {
      findUnique: async () => ({ id: 'other', name: 'Business' }),
      update: async (args) => { changes.push(args); return args.data },
      delete: async (args) => { changes.push(args); return {} }
    },
    student: { count: async () => 0 },
    instructor: { count: async () => 0 },
    subject: { count: async () => 0 },
    coordinator: { count: async () => 1 },
    gatekeeper: { count: async () => 0 },
    notice: { count: async () => 0 },
    routine: { count: async () => 0 }
  }
  const svc = load('department.service', prisma)
  const asCoordinator = { ...coordinator, params: { id: 'other' }, body: { name: 'Renamed', code: 'RN' } }
  assert.equal((await call(svc.updateDepartment, asCoordinator)).statusCode, 403)
  assert.equal((await call(svc.deleteDepartment, asCoordinator)).statusCode, 403)
  assert.equal(changes.length, 0)
  const asAdmin = { ...asCoordinator, user: { id: 'admin', role: 'ADMIN' }, coordinator: null }
  assert.equal((await call(svc.deleteDepartment, asAdmin)).statusCode, 400)
  assert.equal(changes.length, 0)
  const fs = require('node:fs')
  const routes = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'department.routes.js'), 'utf8')
  assert.match(routes, /router\.put\('\/:id', allowRoles\('ADMIN'\),/)
  assert.match(routes, /router\.delete\('\/:id', allowRoles\('ADMIN'\),/)
})

test('coursework follows the subject current instructor after reassignment', async () => {
  const graded = []
  const submission = { id: 'sub', assignment: { instructorId: 'former', subjectId: 's', totalMarks: 10, subject: { department: 'CS', instructorId: 'current' } } }
  const gradingPrisma = {
    submission: { findUnique: async () => submission, update: async (args) => { graded.push(args); return {} } },
    $queryRaw: async () => [{ instructorId: 'current', department: 'CS' }]
  }
  gradingPrisma.$transaction = async (fn) => fn(gradingPrisma)
  const svc = load('assignment.service', gradingPrisma)
  const grade = (instructorId) => call(svc.gradeSubmission, { user: { id: 'u', role: 'INSTRUCTOR' }, instructor: { id: instructorId }, params: { submissionId: 'sub' }, body: { obtainedMarks: 5, feedback: 'ok' } })
  assert.equal((await grade('former')).statusCode, 403)
  assert.equal(graded.length, 0)
  assert.equal((await grade('current')).statusCode, 200)
  assert.equal(graded.length, 1)

  const listed = []
  const tasks = load('task.service', { task: { findMany: async ({ where }) => { listed.push(where); return [] }, count: async () => 0 } })
  await call(tasks.getAllTasks, { user: { role: 'INSTRUCTOR' }, instructor: { id: 'current' }, query: {} })
  assert.deepEqual(listed[0], { subject: { instructorId: 'current' } })

  const files = load('upload.service', { subject: { findUnique: async () => ({ instructorId: 'current' }) }, task: { findUnique: async () => ({ id: 't', subjectId: 's', instructorId: 'former' }) } })
  const record = { entityType: 'TASK', entityId: 't', uploadedById: 'someone' }
  assert.equal(await files.canAccessUploadedFileEntity({ id: 'u1', role: 'INSTRUCTOR', instructor: { id: 'former' } }, record), false)
  assert.equal(await files.canAccessUploadedFileEntity({ id: 'u2', role: 'INSTRUCTOR', instructor: { id: 'current' } }, record), true)
})

test('task detail returns teaching fields only, not guardian contacts or addresses', async () => {
  let include
  const svc = load('task.service', { task: { findUnique: async (args) => { include = args.include; return null } } })
  await call(svc.getTaskById, { user: { role: 'INSTRUCTOR' }, instructor: { id: 'i' }, params: { id: 't' } })
  const studentSelect = include.submissions.include.student.select
  assert.ok(studentSelect, 'student fields must be selected explicitly')
  for (const field of ['fatherPhone', 'localGuardianPhone', 'permanentAddress', 'temporaryAddress', 'dateOfBirth']) {
    assert.equal(studentSelect[field], undefined)
  }
})

test('department names that differ only by case are refused and never share rights', async () => {
  let created = 0
  const svc = load('department.service', {
    department: {
      findFirst: async ({ where }) => (where.OR[0].name.mode === 'insensitive' && where.OR[0].name.equals.toLowerCase() === 'computer science' ? { id: 'cs' } : null),
      create: async () => { created++; return {} }
    }
  })
  const admin = { user: { id: 'a', role: 'ADMIN' }, params: {}, query: {} }
  assert.equal((await call(svc.createDepartment, { ...admin, body: { name: 'COMPUTER SCIENCE', code: 'CS2' } })).statusCode, 409)
  assert.equal(created, 0)
  assert.equal((await call(svc.createDepartment, { ...admin, body: { name: 'Physics', code: 'PHY' } })).statusCode, 201)

  const { departmentsMatch } = require('../src/utils/departments')
  assert.equal(departmentsMatch('Computer Science', 'computer science'), false)
  assert.equal(departmentsMatch(' Computer Science ', 'Computer Science'), true)
})

test('notices and timetables follow department renames in the database', () => {
  const fs = require('node:fs')
  const schema = fs.readFileSync(path.join(__dirname, '..', 'prisma', 'schema.prisma'), 'utf8')
  assert.match(schema, /targetDepartmentDetails Department\? @relation\("NoticeDepartment", fields: \[targetDepartment\], references: \[name\], onDelete: Restrict, onUpdate: Cascade\)/)
  assert.match(schema, /departmentDetails Department\? @relation\("RoutineDepartment", fields: \[department\], references: \[name\], onDelete: Restrict, onUpdate: Cascade\)/)
})

test('the attendance QR request keeps the countdown the instructor chose', () => {
  const { schemas } = require('../src/validators/schemas')
  const body = schemas.attendance.generateQr.body.parse({ subjectId: '3df9f708-8c1a-4e29-ae8e-bf3d47e1870f', validMinutes: 5, date: '2026-12-04' })
  assert.equal(body.validMinutes, 5)
  assert.throws(() => schemas.attendance.generateQr.body.parse({ subjectId: '3df9f708-8c1a-4e29-ae8e-bf3d47e1870f', validMinutes: 60 }))
})

test('verification resend replies without waiting for the mail server', async () => {
  let releaseMail
  let mailStarted = false
  const svc = load('auth.email.service', {
    user: { findUnique: async () => ({ id: 'user', name: 'Student', email: 'student@example.com', emailVerified: false, deletedAt: null }), update: async () => ({}) }
  }, {
    '../utils/emailVerification': {
      createEmailVerificationToken: () => ({ token: 't', tokenHash: 'h', expiresAt: new Date() }),
      sendEmailVerificationEmail: () => { mailStarted = true; return new Promise((resolve) => { releaseMail = resolve }) }
    },
    './auth.shared.service': { waitForMinimumDuration: async () => {} }
  })
  const result = await call(svc.resendVerification, { body: { email: 'student@example.com' } })
  assert.equal(result.statusCode, 200)
  assert.equal(mailStarted, true)
  releaseMail(true)
})

test('a second overlapping assignment submission is refused by the unique index', async () => {
  const submissionPrisma = {
    assignment: { findUnique: async () => ({ id: 'a', subjectId: 's', dueDate: new Date(Date.now() + 86400000), extendedDueDate: null }) },
    subjectEnrollment: { findUnique: async () => ({ id: 'e' }) },
    submission: {
      findFirst: async () => null,
      create: async () => { throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }) }
    }
  }
  submissionPrisma.$transaction = async (fn) => fn(submissionPrisma)
  const svc = load('assignment.service', submissionPrisma)
  const result = await call(svc.submitAssignment, { user: { role: 'STUDENT' }, student: { id: 'st' }, params: { id: 'a' }, body: {}, file: { path: 'x.pdf', filename: 'x.pdf' } })
  assert.equal(result.statusCode, 400)
  assert.equal(result.body.message, 'You have already submitted this assignment')
})

test('the subject marks summary covers every record, not just the current page', async () => {
  const svc = load('marks.service', {
    subject: { findUnique: async () => ({ id: 's', name: 'Maths', code: 'M1', department: 'CS', instructorId: 'i' }) },
    mark: {
      findMany: async () => [{ id: 'm1', examType: 'FINAL', obtainedMarks: 10, totalMarks: 100, isPublished: false, grade: 'F', gradePoint: 0, student: {}, subject: {} }],
      count: async () => 3,
      aggregate: async () => ({ _sum: { obtainedMarks: 190, totalMarks: 300 } }),
      groupBy: async ({ by }) => (by[0] === 'isPublished'
        ? [{ isPublished: true, _count: { _all: 2 } }, { isPublished: false, _count: { _all: 1 } }]
        : [{ examType: 'FINAL' }, { examType: 'MIDTERM' }])
    }
  })
  const result = await call(svc.getMarksBySubject, { user: { role: 'ADMIN' }, params: { subjectId: 's' }, query: { page: '2', limit: '1' } })
  assert.equal(result.statusCode, 200)
  assert.deepEqual(result.body.stats, { records: 3, published: 2, unpublished: 1, overallPercentage: 63.33, overallGrade: result.body.stats.overallGrade })
  assert.deepEqual(result.body.availableExamTypes, ['FINAL', 'MIDTERM'])
})

test('timetable conflicts treat a class with no section as covering every section', () => {
  const { getOverlapFilter } = load('routine.service', {})
  const base = { dayOfWeek: 'MONDAY', startTime: '09:00', endTime: '10:00', department: 'CS', semester: 3, instructorId: 'i', room: null }
  const cohort = (filter) => filter.OR.find((entry) => entry.semester === 3)
  const sectionA = cohort(getOverlapFilter({ ...base, section: 'A' }))
  assert.deepEqual(sectionA.AND[1], { OR: [{ section: 'A' }, { section: null }] })
  assert.equal(sectionA.section, undefined)
  const allSections = cohort(getOverlapFilter({ ...base, section: null }))
  assert.equal(allSections.AND.length, 1)
  assert.equal(allSections.section, undefined)
})

test('every routine change gets its own notification job and recipient keys, stable across retries', async () => {
  const added = []
  const keys = []
  const routine = { id: 'r1', subjectId: 's2', department: 'CS', semester: 3, section: 'A', dayOfWeek: 'MONDAY', startTime: '09:00', endTime: '10:00', instructorId: 'i1', subject: { name: 'Maths', code: 'M1' } }
  const { enqueueRoutineNotification, processRoutineNotificationJob } = load('../utils/routineNotifications', {
    student: { findMany: async () => [{ userId: 'student-1' }] },
    routine: { findUnique: async () => routine }
  }, {
    '../jobs/notificationQueue': { ROUTINE_NOTIFICATION_JOB: 'routine', notificationQueue: { add: async (name, data, options) => { added.push({ data, options }); return { id: String(added.length) } } } },
    './notifications': { createNotifications: async ({ userIds, dedupeKeyFactory }) => { keys.push(...userIds.map(dedupeKeyFactory)); return { count: userIds.length } } }
  })
  // The same routine moved twice: each move is a separate change.
  await enqueueRoutineNotification({ event: 'created', routineId: 'r1' })
  await enqueueRoutineNotification({ event: 'created', routineId: 'r1' })
  await enqueueRoutineNotification({ event: 'deleted', routineId: 'r1' })
  await enqueueRoutineNotification({ event: 'deleted', routineId: 'r1' })
  const jobIds = added.map((entry) => entry.options.jobId)
  assert.equal(new Set(jobIds).size, 4)
  assert.ok(jobIds.every((id, index) => id === `routine-${added[index].data.event}-r1-${added[index].data.revision}`))

  await processRoutineNotificationJob({ event: 'created', routineId: 'r1', routine, revision: added[0].data.revision })
  await processRoutineNotificationJob({ event: 'created', routineId: 'r1', routine, revision: added[0].data.revision })
  await processRoutineNotificationJob({ event: 'created', routineId: 'r1', routine, revision: added[1].data.revision })
  const studentKeys = keys.filter((key) => key.endsWith(':student-1'))
  // A retry repeats its key (and is deduplicated); the next move gets a new one.
  assert.equal(studentKeys[0], studentKeys[1])
  assert.notEqual(studentKeys[0], studentKeys[2])
})

test('a delayed timetable notice is dropped once the class has moved on, and a removal goes to its cohort of then', async () => {
  const sent = []
  const queuedJobs = []
  let cohort = [{ userId: 'student-old' }]
  let current = null
  const { enqueueRoutineNotification, processRoutineNotificationJob } = load('../utils/routineNotifications', {
    student: { findMany: async () => cohort },
    routine: { findUnique: async () => current }
  }, {
    '../jobs/notificationQueue': { ROUTINE_NOTIFICATION_JOB: 'routine', notificationQueue: { add: async (_name, data) => { queuedJobs.push(data); return { id: 'queued' } } } },
    './notifications': { createNotifications: async ({ userIds, message, metadata }) => { sent.push({ userIds, message, note: metadata.note }); return { count: userIds.length } } }
  })
  const snapshot = { id: 'r1', subjectId: 's1', department: 'CS', semester: 3, section: 'A', dayOfWeek: 'MONDAY', startTime: '09:00', endTime: '10:00', instructorId: 'i1', classType: 'LECTURE', note: 'Bring the lab sheet', subject: { name: 'Maths', code: 'M1' } }

  // Deleted before the job ran: nothing about it reaches today's cohort.
  await processRoutineNotificationJob({ event: 'created', routineId: 'r1', routine: snapshot, revision: 'a' })
  // Moved to section B since: this older notice is superseded.
  current = { ...snapshot, section: 'B' }
  await processRoutineNotificationJob({ event: 'updated', routineId: 'r1', routine: snapshot, revision: 'b' })
  assert.deepEqual(sent, [])
  // Still as announced: delivered.
  current = { ...snapshot }
  await processRoutineNotificationJob({ event: 'updated', routineId: 'r1', routine: snapshot, revision: 'c' })
  assert.equal(sent.length, 1)

  // A removal is addressed to those who had the class when it was removed.
  sent.length = 0
  await enqueueRoutineNotification({ event: 'deleted', routineId: 'r1', routine: snapshot, revision: 'd' })
  cohort = [{ userId: 'student-new' }]
  await processRoutineNotificationJob(queuedJobs[0])
  assert.deepEqual(sent.map((entry) => entry.userIds), [['student-old']])
  assert.equal(sent[0].note, null)
})

test('a subject transferred meanwhile is neither edited, reassigned nor deleted by the earlier request', async () => {
  const coordinatorContext = { user: { id: 'coord-user', role: 'COORDINATOR' }, coordinator: { department: 'CS' } }
  let lockedDepartment = 'CS'
  const writes = []
  const record = (name) => async (args) => { writes.push(name); return { id: 'sub', ...args?.data } }
  const db = {
    subject: { findUnique: async () => ({ id: 'sub', department: 'CS', semester: 1, instructorId: 'inst-1' }), update: record('update'), delete: record('delete') },
    department: { findFirst: async () => ({ id: 'd', name: 'CS', code: 'CS' }), findMany: async () => [{ name: 'CS', code: 'CS' }] },
    instructor: { findUnique: async () => ({ id: 'inst-2', department: 'CS' }), findFirst: async () => ({ id: 'inst-2', department: 'CS' }) },
    assignment: { findMany: async () => [], deleteMany: record('assignments') },
    submission: { deleteMany: record('submissions') },
    attendance: { deleteMany: record('attendance') },
    mark: { deleteMany: record('marks') },
    studyMaterial: { deleteMany: record('materials') },
    routine: { deleteMany: record('routines') },
    subjectEnrollment: { deleteMany: record('enrollments') },
    $queryRaw: async (strings) => (strings.join('').includes('"Coordinator"')
      ? [{ department: 'CS' }]
      : [{ department: lockedDepartment, semester: 1, instructorId: 'inst-1' }])
  }
  db.$transaction = async (work) => work(db)
  const service = load('subject.service', db)

  // An administrator moved the subject to EEE after the request was checked.
  lockedDepartment = 'EEE'
  assert.equal((await call(service.deleteSubject, { ...coordinatorContext, params: { id: 'sub' } })).statusCode, 409)
  assert.equal((await call(service.assignInstructor, { ...coordinatorContext, params: { id: 'sub' }, body: { instructorId: 'inst-2' } })).statusCode, 409)
  assert.equal((await call(service.updateSubject, { ...coordinatorContext, params: { id: 'sub' }, body: { name: 'Renamed' } })).statusCode, 409)
  assert.deepEqual(writes, [])

  lockedDepartment = 'CS'
  assert.equal((await call(service.deleteSubject, { ...coordinatorContext, params: { id: 'sub' } })).statusCode, 200)
  assert.ok(writes.includes('delete') && writes.includes('marks'))
})

test('a teaching write is refused after a handover or withdrawal that committed before it', async () => {
  const { withTeachingWrite } = require('../src/utils/subjectLock')
  let instructorId = 'inst-1'
  let enrolled = ['stu-1', 'stu-2']
  const order = []
  const db = {
    $executeRaw: async (strings) => { order.push(strings.join('').includes('lock_shared') ? 'roster-lock' : 'raw') },
    $queryRaw: async () => { order.push('subject-lock'); return [{ instructorId, department: 'CS' }] },
    subjectEnrollment: { findMany: async ({ where }) => where.studentId.in.filter((id) => enrolled.includes(id)).map((studentId) => ({ studentId })) }
  }
  db.$transaction = async (work) => work(db)
  const instructor = { user: { id: 'u', role: 'INSTRUCTOR' }, instructor: { id: 'inst-1' } }
  const write = () => withTeachingWrite(db, { context: instructor, subjectId: 'sub', instructorId: 'inst-1', studentIds: ['stu-1', 'stu-2'] }, async () => 'written')

  assert.deepEqual(await write(), { value: 'written' })
  assert.deepEqual(order.slice(0, 2), ['roster-lock', 'subject-lock'])

  enrolled = ['stu-1']
  assert.equal((await write()).refusal?.reason, 'NOT_ENROLLED')

  enrolled = ['stu-1', 'stu-2']
  instructorId = 'inst-2'
  // The former instructor no longer manages the subject at all.
  assert.equal((await write()).refusal?.reason, 'NOT_MANAGER')
  // A student's QR from the former instructor is refused as handed over.
  const redeem = await withTeachingWrite(db, { subjectId: 'sub', instructorId: 'inst-1', studentIds: ['stu-1'] }, async () => 'written')
  assert.equal(redeem.refusal?.reason, 'HANDED_OVER')
})

test('a coordinator cannot decide an absence appeal once the student or coordinator has changed department', async () => {
  let studentDepartment = 'CS'
  let coordinatorDepartment = 'CS'
  const claims = []
  const db = {
    absenceTicket: {
      findMany: async () => [],
      findUnique: async () => ({
        id: 't', status: 'PENDING', updatedAt: new Date(),
        attendance: { studentId: 'stu', subjectId: 'sub', student: { department: 'CS', userId: 'su' }, subject: { instructorId: 'i' } }
      }),
      updateMany: async (args) => { claims.push(args); return { count: 1 } }
    },
    $queryRaw: async (strings) => (strings.join('').includes('"Coordinator"') ? [{ department: coordinatorDepartment }] : [{ department: studentDepartment }])
  }
  db.$transaction = async (work) => work(db)
  const { reviewAbsenceTicket } = load('attendance/tickets.service', db, {
    './shared.service': { prisma: db, hasAbsenceTicketDelegate: () => true, respondAttendanceTicketUnavailable: () => {} },
    '../../utils/notifications': { createNotification: async () => {} }
  })
  const review = () => call(reviewAbsenceTicket, { user: { id: 'coord', role: 'COORDINATOR' }, coordinator: { department: 'CS' }, params: { id: 't' }, body: { status: 'REJECTED' } })

  studentDepartment = 'EEE'
  assert.equal((await review()).statusCode, 403)
  studentDepartment = 'CS'
  coordinatorDepartment = 'EEE'
  assert.equal((await review()).statusCode, 403)
  assert.deepEqual(claims, [])
})

test('a timetable notice queued for storage is dropped if the class or its audience changed before it is stored', async () => {
  const { keepCurrentRoutineRecords } = require('../src/utils/routineNotificationRecords')
  const announced = { event: 'ROUTINE_UPDATED', routineId: 'r1', subjectId: 's1', instructorId: 'inst-1', department: 'BCA', semester: 1, section: 'A', dayOfWeek: 'MONDAY', startTime: '09:00', endTime: '10:00', classType: 'LECTURE', note: 'Bring the lab manual' }
  const record = (/** @type {string} */ userId, metadata = announced) => ({ userId, type: 'ROUTINE_UPDATED', title: 'Routine updated', message: 'm', metadata })
  const asNow = { id: 'r1', subjectId: 's1', instructorId: 'inst-1', department: 'BCA', semester: 1, section: 'A', dayOfWeek: 'MONDAY', startTime: '09:00', endTime: '10:00', classType: 'LECTURE', note: 'Bring the lab manual' }
  const other = { userId: 'u9', type: 'MARKS_PUBLISHED', title: 't', message: 'm', metadata: { subjectId: 's1' } }
  /** @type {string[]} */
  let queries = []
  const client = (/** @type {Record<string, any>[]} */ rows, { students = ['student-1'], instructors = { 'inst-1': 'teacher-1', 'inst-2': 'teacher-2' } } = {}) => {
    queries = []
    return {
      $queryRaw: async (/** @type {string[]} */ sql) => {
        const text = sql.join('?')
        queries.push(text)
        return text.includes('FROM "Routine"') ? rows : []
      },
      student: { findMany: async () => students.map((userId) => ({ userId })) },
      instructor: { findUnique: async ({ where }) => (instructors[where.id] ? { userId: instructors[where.id] } : null) },
      coordinator: { findMany: async () => [] }
    }
  }

  // Still as announced, to the class's audience: stored, with the class and
  // the recipients' records locked for the insert.
  assert.equal((await keepCurrentRoutineRecords([record('student-1'), record('teacher-1'), other], { client: client([asNow]) })).length, 3)
  assert.ok(queries.every((text) => text.includes('FOR SHARE')))
  assert.ok(queries.some((text) => text.includes('FROM "User"')))
  // Staff withdrew the note in between: not stored, other records unaffected.
  assert.deepEqual(await keepCurrentRoutineRecords([record('student-1'), other], { client: client([{ ...asNow, note: null }]) }), [other])
  // The class was removed: not stored.
  assert.deepEqual(await keepCurrentRoutineRecords([record('student-1')], { client: client([]) }), [])
  // The class was handed to another instructor: the former one is not told.
  assert.deepEqual(await keepCurrentRoutineRecords([record('teacher-1')], { client: client([{ ...asNow, instructorId: 'inst-2' }]) }), [])
  // A student who left the cohort (or was disabled) is not told.
  assert.deepEqual(await keepCurrentRoutineRecords([record('student-1')], { client: client([asNow], { students: [] }) }), [])
  // A removal notice describes a class that is gone and is kept.
  const removal = record('student-1', { ...announced, event: 'ROUTINE_DELETED', note: null })
  assert.deepEqual(await keepCurrentRoutineRecords([removal], { client: client([]) }), [removal])
})

test('deleting a student takes the enrollment lock before removing their enrollments', async () => {
  const steps = []
  const db = {
    user: {
      findFirst: async () => ({ id: 'student-user', role: 'STUDENT', email: 'student@example.com', student: { id: 'student-1', department: 'CS' }, instructor: null, coordinator: null, gatekeeper: null }),
      update: async () => { steps.push('user'); return {} }
    },
    subjectEnrollment: { deleteMany: async () => { steps.push('enrollments'); return { count: 3 } } },
    refreshToken: { updateMany: async () => ({ count: 0 }) },
    $executeRaw: async (/** @type {string[]} */ strings) => { steps.push(strings.join('')); return 1 }
  }
  db.$transaction = async (/** @type {(tx: any) => any} */ work) => work(db)
  const { deleteUser } = load('users.service', db, {
    '../utils/accessTokenRevocation': { revokeAllAccessTokensForUser: async () => 0 },
    '../utils/audit': { recordAuditLog: async () => {} }
  })

  await call(deleteUser, { user: { id: 'admin', role: 'ADMIN' }, params: { id: 'student-user' } })

  // An attendance or grade write already past its enrollment check holds the
  // lock in shared mode, so it commits before the student is removed.
  assert.match(steps[0], /pg_advisory_xact_lock\(hashtext\('trilearn:enrollment'\)\)/)
  assert.deepEqual(steps.slice(1), ['user', 'enrollments'])
})
