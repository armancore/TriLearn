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
  const departmentLocks = []
  const tx = {
    studentApplication: {
      findUnique: async () => application,
      update: async () => ({}),
      updateMany: async (payload) => { updates.push(payload); return { count: 1 } }
    },
    user: { findUnique: async () => null },
    // The department was renamed after the resubmission: it is found by id,
    // and its row stays locked until the application is written.
    $queryRaw: async (strings, ...values) => {
      departmentLocks.push({ sql: strings.join('?'), values })
      return [{ name: 'BCA Renamed' }]
    }
  }
  const { confirmStudentIntake } = loadAccountService({ $transaction: async (fn) => fn(tx) })
  const responder = createResponder()

  await confirmStudentIntake({ body: { token: 'a'.repeat(64) } }, responder)

  assert.equal(responder.result.statusCode, 200)
  assert.match(departmentLocks[0].sql, /FROM "Department" WHERE "id" = \? FOR SHARE/)
  assert.deepEqual(departmentLocks[0].values, ['dept-bca'])
  assert.equal(updates[0].data.preferredDepartment, 'BCA Renamed')
  assert.equal(updates.length, 1)
  assert.equal(updates[0].data.fullName, 'New Name')
  assert.equal(updates[0].data.status, 'PENDING')
  assert.equal(updates[0].data.reviewedBy, null)
  assert.equal(updates[0].data.pendingRevisionTokenHash, null)
  // A conversion committed in the meantime changes these, so it is not undone.
  assert.equal(updates[0].where.status, 'REVIEWED')
  assert.equal(updates[0].where.linkedUserId, null)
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

const loadResendService = ({ user }) => {
  const userUpdates = []
  const sentMail = []
  const prisma = {
    studentApplication: {
      findUnique: async () => ({ id: 'application-1', preferredDepartment: 'BCA', linkedUserId: 'student-user' })
    },
    user: {
      findFirst: async () => user,
      updateMany: async (payload) => { userUpdates.push(payload); return { count: 1 } }
    },
    refreshToken: { updateMany: async () => ({ count: 0 }) }
  }
  prisma.$transaction = async (fn) => fn(prisma)
  const service = loadWithMocks(src('services', 'studentApplications.service.js'), {
    '../utils/prisma': prisma,
    '../utils/audit': { recordAuditLog: async () => {} },
    '../utils/mailer': { sendMail: async (mail) => { sentMail.push(mail) } }
  })
  return { ...service, userUpdates, sentMail }
}

const resendContext = { user: { id: 'admin', role: 'ADMIN' }, params: { id: 'application-1' } }

test('staff can resend sign-in details until the student sets a password', async () => {
  const { resendStudentApplicationCredentials, userUpdates, sentMail } = loadResendService({
    user: { id: 'student-user', name: 'Student', email: 'student@example.com', mustChangePassword: true }
  })
  const responder = createResponder()

  await resendStudentApplicationCredentials(resendContext, responder)

  assert.equal(responder.result.statusCode, 200)
  assert.equal(responder.result.body.credentialsReissued, true)
  assert.deepEqual(userUpdates[0].where, { id: 'student-user', mustChangePassword: true, deletedAt: null })
  assert.equal(sentMail.length, 1)
})

test('sign-in details are not resent once the student has set a password', async () => {
  const { resendStudentApplicationCredentials, userUpdates, sentMail } = loadResendService({
    user: { id: 'student-user', name: 'Student', email: 'student@example.com', mustChangePassword: false }
  })
  const responder = createResponder()

  await resendStudentApplicationCredentials(resendContext, responder)

  assert.equal(responder.result.statusCode, 400)
  assert.equal(userUpdates.length, 0)
  assert.equal(sentMail.length, 0)
})

test('a grade is refused when the subject is reassigned before the grade is written', async () => {
  const graded = []
  const prisma = {
    submission: {
      findUnique: async () => ({ id: 'sub', assignment: { subjectId: 'subject-1', totalMarks: 10, subject: { department: 'CS', instructorId: 'former' } } }),
      update: async (args) => { graded.push(args); return {} }
    },
    $queryRaw: async (strings) => {
      assert.match(strings.join('?'), /FOR SHARE/)
      return [{ instructorId: 'current', department: 'CS' }]
    }
  }
  prisma.$transaction = async (fn) => fn(prisma)
  const { gradeSubmission } = loadWithMocks(src('services', 'assignment.service.js'), { '../utils/prisma': prisma })
  const responder = createResponder()

  await gradeSubmission({ user: { id: 'u', role: 'INSTRUCTOR' }, instructor: { id: 'former' }, params: { submissionId: 'sub' }, body: { obtainedMarks: 5, feedback: 'ok' } }, responder)

  assert.equal(responder.result.statusCode, 403)
  assert.equal(graded.length, 0)
})

test('a submission is not kept when its file cannot be linked to it', async () => {
  let committed = false
  const prisma = {
    assignment: { findUnique: async () => ({ id: 'a', subjectId: 's', dueDate: new Date(Date.now() + 86400000), extendedDueDate: null }) },
    subjectEnrollment: { findUnique: async () => ({ id: 'e' }) },
    submission: { findFirst: async () => null, create: async () => ({ id: 'sub' }) },
    uploadedFile: { updateMany: async () => { throw new Error('link failed') } }
  }
  prisma.$transaction = async (fn) => { const value = await fn(prisma); committed = true; return value }
  const { submitAssignment } = loadWithMocks(src('services', 'assignment.service.js'), { '../utils/prisma': prisma })

  await assert.rejects(
    submitAssignment({ user: { role: 'STUDENT' }, student: { id: 'st' }, params: { id: 'a' }, body: {}, file: { path: 'x.pdf', filename: 'x.pdf' } }, createResponder()),
    /link failed/
  )
  assert.equal(committed, false)
})

test('admissions lists leave out unconfirmed revisions', async () => {
  const queries = []
  const { getStudentApplications } = loadWithMocks(src('services', 'studentApplications.service.js'), {
    '../utils/prisma': {
      studentApplication: { findMany: async (query) => { queries.push(query); return [] }, count: async () => 0 }
    }
  })

  await getStudentApplications({ user: { role: 'ADMIN' }, query: {} }, createResponder())

  assert.deepEqual(queries[0].omit, { pendingRevision: true, pendingRevisionTokenHash: true, pendingRevisionExpiresAt: true })
})

test('a converted application cannot be moved back to review', async () => {
  const writes = []
  const { updateStudentApplicationStatus } = loadWithMocks(src('services', 'studentApplications.service.js'), {
    '../utils/prisma': {
      studentApplication: {
        findUnique: async () => ({ id: 'application-1', status: 'CONVERTED', preferredDepartment: 'BCA' }),
        update: async (payload) => { writes.push(payload); return {} }
      }
    }
  })
  const responder = createResponder()

  await updateStudentApplicationStatus({ user: { id: 'admin', role: 'ADMIN' }, params: { id: 'application-1' }, body: { status: 'REVIEWED' } }, responder)

  assert.equal(responder.result.statusCode, 409)
  assert.equal(writes.length, 0)
})

test('a coordinator cannot update an application that moved out of their department', async () => {
  const writes = []
  const { updateStudentApplicationStatus } = loadWithMocks(src('services', 'studentApplications.service.js'), {
    '../utils/prisma': {
      studentApplication: {
        findUnique: async () => ({ id: 'application-1', status: 'PENDING', preferredDepartment: 'BCA' }),
        // The write sees the application after it moved to another department.
        update: async (payload) => {
          writes.push(payload)
          throw Object.assign(new Error('No record was found for an update.'), { code: 'P2025' })
        }
      }
    }
  })
  const responder = createResponder()

  await updateStudentApplicationStatus({
    user: { id: 'coordinator', role: 'COORDINATOR' },
    coordinator: { department: 'BCA' },
    params: { id: 'application-1' },
    body: { status: 'REVIEWED' }
  }, responder)

  assert.equal(responder.result.statusCode, 409)
  assert.deepEqual(writes[0].where, { id: 'application-1', status: { not: 'CONVERTED' }, preferredDepartment: { in: ['BCA'] } })
})

test('a coordinator can only resend sign-in details to a student still in their department', async () => {
  const { resendStudentApplicationCredentials, userUpdates } = loadResendService({
    user: { id: 'student-user', name: 'Student', email: 'student@example.com', mustChangePassword: true }
  })

  await resendStudentApplicationCredentials({
    user: { id: 'coordinator', role: 'COORDINATOR' },
    coordinator: { department: 'BCA' },
    params: { id: 'application-1' }
  }, createResponder())

  assert.deepEqual(userUpdates[0].where.student, { is: { department: { in: ['BCA'] } } })
})

const loadConversionService = ({ applicationWrites = 1, failFirstCreateWithDuplicateRollNumber = false, confirmed = true } = {}) => {
  const applicationWhere = []
  const createdRollNumbers = []
  const sentMail = []
  const takenRollNumbers = []
  const locks = []
  const prisma = {
    studentApplication: {
      findUnique: async () => ({
        id: 'application-1',
        email: 'applicant@example.com',
        fullName: 'Applicant',
        status: 'REVIEWED',
        preferredDepartment: 'BCA',
        linkedUserId: null,
        emailConfirmedAt: confirmed ? new Date('2026-11-30T00:00:00Z') : null,
        updatedAt: new Date('2026-12-01T00:00:00Z'),
        dateOfBirth: new Date('2005-01-01T00:00:00Z')
      }),
      updateMany: async ({ where }) => {
        applicationWhere.push(where)
        return { count: applicationWrites }
      }
    },
    user: {
      findUnique: async () => null,
      create: async ({ data }) => {
        const rollNumber = data.student.create.rollNumber
        createdRollNumbers.push(rollNumber)
        if (failFirstCreateWithDuplicateRollNumber && createdRollNumbers.length === 1) {
          // Another conversion took this number first.
          takenRollNumbers.push(rollNumber)
          throw Object.assign(new Error('Unique constraint failed on rollNumber'), { code: 'P2002' })
        }
        return { id: 'student-user', name: 'Applicant', email: data.email, role: 'STUDENT', student: { id: 'student-1', rollNumber, semester: 1, department: 'BCA' } }
      }
    },
    student: { findMany: async () => takenRollNumbers.map((rollNumber) => ({ rollNumber })) },
    $executeRaw: async (strings, ...values) => { locks.push({ sql: strings.join('?'), values }); return 1 }
  }
  prisma.$transaction = async (fn) => fn(prisma)
  const service = loadWithMocks(src('services', 'studentApplications.service.js'), {
    '../utils/prisma': prisma,
    './department.service': { ensureDepartmentExists: async () => ({ id: 'dept-bca', name: 'BCA', code: 'BCA' }) },
    '../utils/adminHelpers': {
      normalizeEmail: (email) => email,
      sanitizeOptionalPlainText: (value) => value ?? null,
      releaseArchivedStudentIdentifiers: async () => {}
    },
    '../utils/enrollment': { enrollStudentInMatchingSubjects: async () => {} },
    '../utils/audit': { recordAuditLog: async () => {} },
    '../utils/mailer': { sendMail: async (mail) => { sentMail.push(mail) } }
  })
  return { ...service, createdRollNumbers, sentMail, locks, applicationWhere }
}

const conversionContext = {
  user: { id: 'admin', role: 'ADMIN' },
  params: { id: 'application-1' },
  body: { department: 'BCA', semester: 1, section: 'A' }
}

test('an application its email owner has not confirmed cannot be made into an account', async () => {
  const { createStudentFromApplication, createdRollNumbers, sentMail } = loadConversionService({ confirmed: false })
  const responder = createResponder()

  await createStudentFromApplication(conversionContext, responder)

  assert.equal(responder.result.statusCode, 409)
  assert.match(responder.result.body.message, /not confirmed/)
  assert.deepEqual(createdRollNumbers, [])
  assert.deepEqual(sentMail, [])
})

test('a conversion is written only while the application is still confirmed', async () => {
  const { createStudentFromApplication, applicationWhere } = loadConversionService()
  await createStudentFromApplication(conversionContext, createResponder())
  assert.deepEqual(applicationWhere[0].emailConfirmedAt, { not: null })
})

test('conversions into one department take a lock before reading the next roll number', async () => {
  const { createStudentFromApplication, locks } = loadConversionService()
  const responder = createResponder()

  await createStudentFromApplication(conversionContext, responder)

  assert.equal(responder.result.statusCode, 201)
  assert.match(locks[0].sql, /pg_advisory_xact_lock\(hashtext\(\?\)\)/)
  assert.match(locks[0].values[0], /^BCA-\d{4}$/)
})

test('a conversion numbers within the year whose lock it holds', async (t) => {
  // The lock is taken one millisecond before New Year; the roll number is
  // read after the clock has moved on.
  const realDate = Date
  let calls = 0
  t.mock.method(global, 'Date', function (...args) {
    if (args.length) return new realDate(...args)
    calls += 1
    return new realDate(calls === 1 ? '2026-12-31T23:59:59.999' : '2027-01-01T00:00:00.500')
  })
  const { createStudentFromApplication, locks, createdRollNumbers } = loadConversionService()

  await createStudentFromApplication(conversionContext, createResponder())

  const lockedPrefix = locks[0].values[0]
  assert.equal(lockedPrefix, 'BCA-2026')
  assert.ok(createdRollNumbers[0].startsWith(`${lockedPrefix}-`), `${createdRollNumbers[0]} should use ${lockedPrefix}`)
})

test('attaching a file that is not registered undoes the record it was for', async () => {
  const { attachUploadedFileToEntity } = loadWithMocks(src('utils', 'uploadRecords.js'), {
    './prisma': { uploadedFile: { updateMany: async ({ where }) => ({ count: where.entityType ? 1 : 0 }) } }
  })

  await assert.rejects(attachUploadedFileToEntity({ filename: 'missing.pdf' }, 'TASK', 'task-1'), /not registered/)
})

test('a conversion that loses a roll number to another conversion takes the next one', async () => {
  const { createStudentFromApplication, createdRollNumbers } = loadConversionService({ failFirstCreateWithDuplicateRollNumber: true })
  const responder = createResponder()

  await createStudentFromApplication(conversionContext, responder)

  assert.equal(responder.result.statusCode, 201)
  assert.equal(createdRollNumbers.length, 2)
  assert.notEqual(createdRollNumbers[0], createdRollNumbers[1])
})

test('a conversion is abandoned when the application changed after it was read', async () => {
  const { createStudentFromApplication, sentMail } = loadConversionService({ applicationWrites: 0 })
  const responder = createResponder()

  await createStudentFromApplication(conversionContext, responder)

  assert.equal(responder.result.statusCode, 409)
  assert.equal(sentMail.length, 0)
})

test('a status change returns the application as written, without its pending revision', async () => {
  const { updateStudentApplicationStatus } = loadWithMocks(src('services', 'studentApplications.service.js'), {
    '../utils/prisma': {
      studentApplication: {
        findUnique: async () => ({ id: 'application-1', status: 'PENDING', preferredDepartment: 'BCA' }),
        update: async ({ omit }) => ({ id: 'application-1', status: 'REVIEWED', omitted: omit }),
        findFirst: async () => { throw new Error('the response must not come from a second read') }
      }
    }
  })
  const responder = createResponder()

  await updateStudentApplicationStatus({ user: { id: 'admin', role: 'ADMIN' }, params: { id: 'application-1' }, body: { status: 'REVIEWED' } }, responder)

  assert.equal(responder.result.statusCode, 200)
  assert.equal(responder.result.body.application.status, 'REVIEWED')
  assert.deepEqual(responder.result.body.application.omitted, { pendingRevision: true, pendingRevisionTokenHash: true, pendingRevisionExpiresAt: true })
})

test('the CSRF check compares the cookie the server sets', async (t) => {
  process.env.CSRF_SECRET = process.env.CSRF_SECRET || 'test-csrf-secret-with-at-least-32-characters'
  const { csrfProtection, attachCsrfCookie } = require(src('middleware', 'csrf.middleware.js'))
  const set = {}
  const token = attachCsrfCookie({ cookie: (name, value) => { set[name] = value } }, { headers: {}, secure: false, get: () => undefined })
  const origin = 'http://localhost:5173'
  const previousFrontendUrl = process.env.FRONTEND_URL
  process.env.FRONTEND_URL = origin
  t.after(() => {
    if (previousFrontendUrl === undefined) delete process.env.FRONTEND_URL
    else process.env.FRONTEND_URL = previousFrontendUrl
  })
  const send = (submitted) => {
    let status = 200
    let passed = false
    csrfProtection(
      { method: 'POST', headers: { origin, cookie: 'x=1' }, cookies: { ...set }, originalUrl: '/api/v1/tasks', get: (name) => (name.toLowerCase() === 'x-csrf-token' ? submitted : undefined) },
      { status: (code) => { status = code; return { json: () => {} } } },
      () => { passed = true }
    )
    return { status, passed }
  }

  // The cookie name the middleware reads is the one attachCsrfCookie writes.
  assert.deepEqual(Object.keys(set), ['csrfToken'])
  assert.equal(send(token).passed, true)
  assert.equal(send('forged.token').status, 403)
})

test('a former instructor cannot delete a task once the subject is reassigned', async () => {
  const deleted = []
  const prisma = {
    task: {
      findUnique: async () => ({ id: 'task-1', subjectId: 'subject-1' }),
      delete: async (args) => { deleted.push(args); return {} }
    },
    subject: { findUnique: async () => ({ id: 'subject-1', instructorId: 'former' }) },
    $queryRaw: async (strings) => {
      assert.match(strings.join('?'), /FOR SHARE/)
      return [{ instructorId: 'current', department: 'CS' }]
    }
  }
  prisma.$transaction = async (fn) => fn(prisma)
  const { deleteTask } = loadWithMocks(src('services', 'task.service.js'), { '../utils/prisma': prisma })
  const responder = createResponder()

  await deleteTask({ user: { id: 'u', role: 'INSTRUCTOR' }, instructor: { id: 'former' }, params: { id: 'task-1' } }, responder)

  assert.equal(responder.result.statusCode, 403)
  assert.equal(deleted.length, 0)
})

test('an assignment total cannot drop below a grade already given', async () => {
  const prisma = {
    assignment: {
      findUnique: async () => ({ id: 'a-1', totalMarks: 50 }),
      update: async () => ({ id: 'a-1' })
    },
    submission: { aggregate: async () => ({ _max: { obtainedMarks: 42 } }) }
  }
  let committed = false
  prisma.$transaction = async (fn) => { const value = await fn(prisma); committed = true; return value }
  const { updateAssignment } = loadWithMocks(src('services', 'assignment.service.js'), { '../utils/prisma': prisma })
  const responder = createResponder()

  await updateAssignment({
    user: { id: 'u', role: 'INSTRUCTOR' },
    params: { id: 'a-1' },
    body: { title: 'Essay', description: 'Write', dueDate: '2030-01-01T00:00:00.000Z', totalMarks: '40' }
  }, responder)

  assert.equal(responder.result.statusCode, 400)
  assert.match(responder.result.body.message, /lower than a grade already given \(42\)/)
  assert.equal(committed, false)
})

test('an instructor with no department cannot post a notice to every department', async () => {
  const created = []
  const prisma = { notice: { create: async (args) => { created.push(args); return {} } } }
  const { createNotice } = loadWithMocks(src('services', 'notice.service.js'), { '../utils/prisma': prisma })
  const responder = createResponder()

  await createNotice({
    user: { id: 'u', role: 'INSTRUCTOR' },
    instructor: { id: 'i', department: null, departments: [] },
    body: { title: 'Lab closed', content: 'No lab today', audience: 'ALL' }
  }, responder)

  assert.equal(responder.result.statusCode, 403)
  assert.equal(created.length, 0)
})

test('a former instructor cannot change a mark once the subject is reassigned', async () => {
  const written = []
  const prisma = {
    mark: {
      findUnique: async () => ({ id: 'mark-1', subjectId: 'subject-1', totalMarks: 50, obtainedMarks: 30 }),
      update: async (args) => { written.push(args); return {} }
    },
    subject: { findUnique: async () => ({ id: 'subject-1', instructorId: 'former', department: 'CS' }) },
    $queryRaw: async () => [{ instructorId: 'current', department: 'CS' }]
  }
  prisma.$transaction = async (fn) => fn(prisma)
  const { updateMarks } = loadWithMocks(src('services', 'marks.service.js'), {
    '../utils/prisma': prisma,
    '../utils/audit': { recordAuditLog: async () => {} },
    pdfkit: class {}
  })
  const responder = createResponder()

  await updateMarks({ user: { id: 'u', role: 'INSTRUCTOR' }, instructor: { id: 'former' }, params: { id: 'mark-1' }, body: { obtainedMarks: 40 } }, responder)

  assert.equal(responder.result.statusCode, 403)
  assert.equal(written.length, 0)
})

test('a task or material is not created once the subject changed hands after the first check', async () => {
  const created = []
  // The first read still shows the uploader as the instructor; the locked
  // read inside the write transaction shows the handover.
  const prisma = {
    subject: { findUnique: async () => ({ id: 'subject-1', instructorId: 'former', department: 'CS' }) },
    task: { create: async (args) => { created.push(args); return { id: 'task-1' } } },
    studyMaterial: { create: async (args) => { created.push(args); return { id: 'material-1' } } },
    uploadedFile: { updateMany: async () => ({ count: 0 }) },
    $queryRaw: async () => [{ instructorId: 'replacement', department: 'CS' }]
  }
  prisma.$transaction = async (work) => work(prisma)
  const context = {
    user: { id: 'former-user', role: 'INSTRUCTOR' },
    instructor: { id: 'former' },
    body: { title: 'Week 1', description: 'Read', subjectId: 'subject-1', dueDate: '2027-01-01', fileUrl: 'https://example.com/a.pdf' }
  }

  const { createTask } = loadWithMocks(src('services', 'task.service.js'), { '../utils/prisma': prisma })
  const taskResponse = createResponder()
  await createTask(context, taskResponse)
  assert.equal(taskResponse.result.statusCode, 403)

  const { createMaterial } = loadWithMocks(src('services', 'studyMaterial.service.js'), { '../utils/prisma': prisma })
  const materialResponse = createResponder()
  await createMaterial(context, materialResponse)
  assert.equal(materialResponse.result.statusCode, 403)
  assert.deepEqual(created, [])

  // Without the handover both are created, so the refusal above came from
  // the locked read.
  prisma.$queryRaw = async () => [{ instructorId: 'former', department: 'CS' }]
  const allowedTask = createResponder()
  await createTask(context, allowedTask)
  const allowedMaterial = createResponder()
  await createMaterial(context, allowedMaterial)
  assert.equal(allowedTask.result.statusCode, 201)
  assert.equal(allowedMaterial.result.statusCode, 201)
  assert.equal(created.length, 2)
})
