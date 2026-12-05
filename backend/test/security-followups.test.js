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

const PRIVATE_STUDENT_FIELDS = [
  'dateOfBirth', 'bloodGroup', 'permanentAddress', 'temporaryAddress',
  'fatherName', 'motherName', 'fatherPhone', 'motherPhone',
  'localGuardianName', 'localGuardianAddress', 'localGuardianPhone'
]

test('teaching lists select no private student profile fields', () => {
  const { teachingStudentSelect } = require(src('utils', 'studentSelect.js'))
  for (const field of PRIVATE_STUDENT_FIELDS) {
    assert.equal(field in teachingStudentSelect, false, `${field} must not be selected`)
  }
  assert.equal(teachingStudentSelect.rollNumber, true)
  assert.deepEqual(teachingStudentSelect.user, { select: { name: true, email: true } })
})

test('absence tickets are listed for the subject\'s current instructor', async () => {
  const queries = []
  const prisma = {
    absenceTicket: {
      findMany: async (query) => { queries.push(query); return [] },
      count: async () => 0
    }
  }
  const { getAbsenceTicketsForStaff } = loadWithMocks(src('services', 'attendance', 'tickets.service.js'), {
    './shared.service': { prisma, hasAbsenceTicketDelegate: () => true, respondAttendanceTicketUnavailable: () => null },
    '../../utils/notifications': { createNotification: async () => {} }
  })

  await getAbsenceTicketsForStaff({ user: { role: 'INSTRUCTOR' }, instructor: { id: 'current' }, query: {} }, createResponder())

  assert.deepEqual(queries[0].where, { attendance: { subject: { instructorId: 'current' } } })
  assert.deepEqual(queries[0].include.student, { select: require(src('utils', 'studentSelect.js')).teachingStudentSelect })
})

const loadTicketReviewService = ({ readInstructorId, lockedInstructorId }) => {
  const updates = []
  const prisma = {
    absenceTicket: {
      findUnique: async () => ({
        id: 'ticket-1',
        status: 'PENDING',
        attendance: {
          instructorId: 'former',
          subjectId: 'subject-1',
          student: { userId: 'student-user', department: 'BCA' },
          subject: { instructorId: readInstructorId }
        }
      }),
      updateMany: async (payload) => { updates.push(payload); return { count: 1 } }
    },
    // The subject row as seen under the lock taken right before the write.
    $queryRaw: async (strings) => {
      assert.match(strings.join('?'), /FOR SHARE/)
      return [{ instructorId: lockedInstructorId }]
    }
  }
  prisma.$transaction = async (fn) => fn(prisma)
  const { reviewAbsenceTicket } = loadWithMocks(src('services', 'attendance', 'tickets.service.js'), {
    './shared.service': { prisma, hasAbsenceTicketDelegate: () => true, respondAttendanceTicketUnavailable: () => null },
    '../../utils/notifications': { createNotification: async () => {} }
  })
  return { reviewAbsenceTicket, updates }
}

const ticketReviewContext = (instructorId) => ({
  user: { id: 'u', role: 'INSTRUCTOR' },
  instructor: { id: instructorId },
  params: { id: 'ticket-1' },
  body: { status: 'APPROVED', response: 'ok' }
})

test('a review is refused when the subject is reassigned between the check and the write', async () => {
  const { reviewAbsenceTicket, updates } = loadTicketReviewService({ readInstructorId: 'former', lockedInstructorId: 'current' })
  const responder = createResponder()

  await reviewAbsenceTicket(ticketReviewContext('former'), responder)

  assert.equal(responder.result.statusCode, 403)
  assert.equal(updates.length, 0)
})

test('a former instructor cannot review an absence ticket after the subject is reassigned', async () => {
  const { reviewAbsenceTicket, updates } = loadTicketReviewService({ readInstructorId: 'current', lockedInstructorId: 'current' })
  const context = ticketReviewContext

  const former = createResponder()
  await reviewAbsenceTicket(context('former'), former)
  assert.equal(former.result.statusCode, 403)
  assert.equal(updates.length, 0)

  const current = createResponder()
  await reviewAbsenceTicket(context('current'), current)
  assert.notEqual(current.result.statusCode, 403)
  assert.equal(updates.length, 1)
})

test('attaching a new file to a record retires the file it held before', async () => {
  const calls = []
  const { attachUploadedFileToEntity, RETIRED_ENTITY_TYPE } = loadWithMocks(src('utils', 'uploadRecords.js'), {
    './prisma': { uploadedFile: { updateMany: async (payload) => { calls.push(payload); return { count: 1 } } } }
  })

  await attachUploadedFileToEntity({ filename: 'new-question.pdf' }, 'TASK', 'task-1')

  assert.deepEqual(calls[0], {
    where: { entityType: 'TASK', entityId: 'task-1', fileName: { not: 'new-question.pdf' } },
    data: { entityType: RETIRED_ENTITY_TYPE }
  })
  assert.deepEqual(calls[1], { where: { fileName: 'new-question.pdf' }, data: { entityType: 'TASK', entityId: 'task-1' } })
})

test('an uploader keeps no shortcut to a file once it belongs to a record', async () => {
  const subjects = { 'subject-1': { instructorId: 'replacement' } }
  const prisma = {
    task: { findUnique: async () => ({ id: 'task-1', subjectId: 'subject-1', instructorId: 'former' }) },
    subject: { findUnique: async ({ where }) => subjects[where.id] || null }
  }
  const { canAccessUploadedFileEntity } = loadWithMocks(src('services', 'upload.service.js'), {
    '../utils/prisma': prisma
  })
  const formerInstructor = { id: 'former-user', role: 'INSTRUCTOR', instructor: { id: 'former' } }

  assert.equal(await canAccessUploadedFileEntity(formerInstructor, { uploadedById: 'former-user', entityType: 'TASK', entityId: 'task-1' }), false)
  assert.equal(await canAccessUploadedFileEntity(formerInstructor, { uploadedById: 'former-user', entityType: 'RETIRED', entityId: 'task-1' }), false)
  // A file not attached to anything yet is still the uploader's.
  assert.equal(await canAccessUploadedFileEntity(formerInstructor, { uploadedById: 'former-user', entityType: null, entityId: null }), true)
})

test('the spreadsheet sweep reports only the uploads it actually removed', async () => {
  const errors = []
  const { sweepStaleTemporaryUploads } = loadWithMocks(src('utils', 'temporaryUploads.js'), {
    './fileStorage': { deleteFile: async (name) => { if (name === 'locked.csv') throw new Error('storage unavailable') } },
    './logger': { info: () => {}, warn: () => {}, error: (...args) => errors.push(args) },
    './prisma': {
      uploadedFile: {
        findMany: async () => [{ fileName: 'old.csv' }, { fileName: 'locked.csv' }],
        deleteMany: async () => ({ count: 1 })
      }
    }
  })

  assert.equal(await sweepStaleTemporaryUploads({ staleAfterMs: 1000 }), 1)
  assert.equal(errors.length, 1)
  assert.equal(errors[0][1].failed, 1)
})

test('token cleanup keeps revoked refresh tokens until they expire', async () => {
  const deletions = []
  const { cleanupExpiredTokens } = loadWithMocks(src('jobs', 'cleanupTokens.js'), {
    '../utils/logger': { info: () => {}, error: () => {} }
  })

  await cleanupExpiredTokens({ refreshToken: { deleteMany: async (query) => { deletions.push(query); return { count: 0 } } } })

  assert.deepEqual(Object.keys(deletions[0].where), ['expiresAt'])
})

const intakeBody = {
  fullName: 'Applicant',
  email: 'applicant@example.com',
  phone: '9800000000',
  fatherName: 'Father',
  motherName: 'Mother',
  fatherPhone: '9800000001',
  motherPhone: '9800000002',
  bloodGroup: 'A+',
  localGuardianName: 'Guardian',
  localGuardianAddress: 'Kathmandu',
  localGuardianPhone: '9800000003',
  permanentAddress: 'Bhaktapur',
  temporaryAddress: 'Lalitpur',
  dateOfBirth: '2005-01-01',
  preferredDepartment: 'BCA'
}

const loadAccountService = (prisma) => loadWithMocks(src('services', 'auth.account.service.js'), {
  '../utils/prisma': prisma,
  './department.service': {
    ensureDepartmentExists: async (name) => (name === 'BCA' ? { id: 'dept-bca', name: 'BCA' } : null)
  },
  '../utils/mailer': { sendMail: async () => {} }
})

test('student intake rejects a department that does not exist', async () => {
  const { submitStudentIntake } = loadAccountService({
    studentApplication: { findUnique: async () => { throw new Error('must not be reached') } }
  })
  const responder = createResponder()

  await submitStudentIntake({ body: { ...intakeBody, preferredDepartment: 'Unknown' } }, responder)

  assert.equal(responder.result.statusCode, 400)
})

test('a confirmed resubmission replaces the reviewed application and sends it back for review', async () => {
  const updates = []
  const application = {
    id: 'application-1',
    email: 'applicant@example.com',
    status: 'REVIEWED',
    pendingRevision: { ...intakeBody, departmentId: 'dept-bca', fullName: 'New Name', dateOfBirth: '2005-01-01T00:00:00.000Z' },
    pendingRevisionExpiresAt: new Date(Date.now() + 60_000)
  }
  const departmentQueries = []
  const tx = {
    studentApplication: {
      findUnique: async () => application,
      update: async () => ({}),
      updateMany: async (payload) => { updates.push(payload); return { count: 1 } }
    },
    user: { findUnique: async () => null },
    // The department was renamed after the resubmission: it is found by id.
    department: { findUnique: async (query) => { departmentQueries.push(query); return { name: 'BCA Renamed' } } }
  }
  const { confirmStudentIntake } = loadAccountService({ $transaction: async (fn) => fn(tx) })
  const responder = createResponder()

  await confirmStudentIntake({ body: { token: 'a'.repeat(64) } }, responder)

  assert.equal(responder.result.statusCode, 200)
  assert.deepEqual(departmentQueries[0].where, { id: 'dept-bca' })
  assert.equal(updates[0].data.preferredDepartment, 'BCA Renamed')
  assert.equal(updates.length, 1)
  assert.equal(updates[0].data.fullName, 'New Name')
  assert.equal(updates[0].data.status, 'PENDING')
  assert.equal(updates[0].data.reviewedBy, null)
  assert.equal(updates[0].data.pendingRevisionTokenHash, null)
})

test('an expired confirmation link changes nothing', async () => {
  const updates = []
  const tx = {
    studentApplication: {
      findUnique: async () => ({
        id: 'application-1',
        status: 'REVIEWED',
        pendingRevision: { ...intakeBody },
        pendingRevisionExpiresAt: new Date(Date.now() - 1000)
      }),
      update: async (payload) => { updates.push(payload); return {} },
      updateMany: async (payload) => { updates.push(payload); return { count: 1 } }
    }
  }
  const { confirmStudentIntake } = loadAccountService({ $transaction: async (fn) => fn(tx) })
  const responder = createResponder()

  await confirmStudentIntake({ body: { token: 'b'.repeat(64) } }, responder)

  assert.equal(responder.result.statusCode, 400)
  assert.equal(updates.length, 0)
})
