const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const request = require('supertest')
const { generateCsrfToken } = require('../src/middleware/csrf.middleware')

const testDatabaseUrl = process.env.TEST_DATABASE_URL

if (!testDatabaseUrl) {
  throw new Error('TEST_DATABASE_URL is required to run backend real-database tests')
}

process.env.DATABASE_URL = testDatabaseUrl
process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'test-access-secret'.repeat(3)
process.env.CSRF_SECRET = process.env.CSRF_SECRET || 'test-csrf-secret'.repeat(3)
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret'.repeat(3)
process.env.QR_SIGNING_SECRET = process.env.QR_SIGNING_SECRET || 'test-qr-secret'.repeat(3)
process.env.LOGIN_CAPTCHA_SECRET = process.env.LOGIN_CAPTCHA_SECRET || 'test-login-captcha-secret'.repeat(2)
process.env.FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:5173'
process.env.NODE_ENV = process.env.NODE_ENV || 'test'
process.env.DISABLE_RATE_LIMITS = 'true'

const trustedOrigin = process.env.FRONTEND_URL
const { app } = require('../src/index')
const prisma = require('../src/utils/prisma')
const { hashEmailVerificationToken } = require('../src/utils/emailVerification')

// Applications are linked to an existing department, so the departments these
// tests apply to must exist. Only the ones created here are removed after.
const createdDepartmentIds = []
const ensureTestDepartment = async (name) => {
  const existing = await prisma.department.findUnique({ where: { name } })
  if (existing) return existing
  const created = await prisma.department.create({
    data: { name, code: `DBT-${crypto.randomUUID().slice(0, 8)}` }
  })
  createdDepartmentIds.push(created.id)
  return created
}

const buildStudentIntakePayload = (email) => ({
  fullName: 'DB Test Student',
  email,
  phone: '9800000000',
  fatherName: 'Father Example',
  motherName: 'Mother Example',
  fatherPhone: '9800000001',
  motherPhone: '9800000002',
  bloodGroup: 'A+',
  localGuardianName: 'Guardian Example',
  localGuardianAddress: 'Kathmandu',
  localGuardianPhone: '9800000003',
  permanentAddress: 'Bhaktapur',
  temporaryAddress: 'Lalitpur',
  dateOfBirth: '2005-01-01',
  preferredDepartment: 'BCA'
})

const cleanupStudentIntakeRecords = async (email) => {
  await prisma.studentApplication.deleteMany({ where: { email } })
  await prisma.user.deleteMany({ where: { email } })
}

const createCsrfAgent = async () => {
  const agent = request.agent(app)
  const csrfToken = generateCsrfToken()
  assert.match(csrfToken, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)

  return {
    agent,
    csrfToken
  }
}

test.before(async () => {
  await ensureTestDepartment('BCA')
  await ensureTestDepartment('BIM')
})

test.after(async () => {
  if (createdDepartmentIds.length) {
    await prisma.department.deleteMany({ where: { id: { in: createdDepartmentIds } } })
  }
  await prisma.$disconnect()
})

test('POST /api/v1/auth/student-intake persists an application in the real database', async () => {
  const email = `db-intake-${crypto.randomUUID()}@example.com`

  await cleanupStudentIntakeRecords(email)

  try {
    const { agent, csrfToken } = await createCsrfAgent()
    const response = await agent
      .post('/api/v1/auth/student-intake')
      .set('Origin', trustedOrigin)
      .set('Cookie', [`csrfToken=${csrfToken}`])
      .set('X-CSRF-Token', csrfToken)
      .send(buildStudentIntakePayload(email))

    assert.equal(response.status, 200)
    assert.equal(response.body.message, 'If this email is eligible, you will receive further instructions.')

    const saved = await prisma.studentApplication.findUnique({
      where: { email }
    })

    assert.ok(saved)
    assert.equal(saved.email, email)
    assert.equal(saved.status, 'PENDING')
    assert.equal(saved.preferredDepartment, 'BCA')
    // Not yet confirmed by the owner of the email, so not yet convertible.
    assert.equal(saved.emailConfirmedAt, null)
    assert.ok(saved.pendingRevisionTokenHash)

    const token = crypto.randomBytes(32).toString('hex')
    await prisma.studentApplication.update({
      where: { email },
      data: { pendingRevisionTokenHash: hashEmailVerificationToken(token) }
    })
    const confirmation = await agent
      .post('/api/v1/auth/student-intake/confirm')
      .set('Origin', trustedOrigin)
      .set('Cookie', [`csrfToken=${csrfToken}`])
      .set('X-CSRF-Token', csrfToken)
      .send({ token })
    assert.equal(confirmation.status, 200)

    const confirmed = await prisma.studentApplication.findUnique({ where: { email } })
    assert.ok(confirmed?.emailConfirmedAt instanceof Date)
    assert.equal(confirmed?.fullName, 'DB Test Student')
    assert.equal(confirmed?.pendingRevisionTokenHash, null)
  } finally {
    await cleanupStudentIntakeRecords(email)
  }
})

test('staff can send an unconfirmed application a confirmation link, which confirms it without reopening it', async () => {
  const { requestStudentApplicationConfirmation } = require('../src/services/studentApplications.service')
  const email = `db-confirm-${crypto.randomUUID()}@example.com`
  await cleanupStudentIntakeRecords(email)
  const admin = await prisma.user.findFirst({ where: { role: 'ADMIN', deletedAt: null }, select: { id: true } })
  try {
    const application = await prisma.studentApplication.create({
      data: {
        fullName: 'Waiting Applicant', email, phone: '9800000000', fatherName: 'F', motherName: 'M', fatherPhone: '9800000001',
        motherPhone: '9800000002', localGuardianName: 'G', localGuardianAddress: 'A', localGuardianPhone: '9800000003',
        permanentAddress: 'P', temporaryAddress: 'T', dateOfBirth: new Date('2005-01-01'), preferredDepartment: 'BCA',
        preferredSemester: 1, status: 'REVIEWED', reviewedBy: 'reviewer-1', reviewedAt: new Date()
      }
    })

    /** @type {any} */
    let body
    await requestStudentApplicationConfirmation({ params: { id: application.id }, user: { id: admin?.id || 'admin', role: 'ADMIN' } }, {
      ok: (/** @type {any} */ value) => { body = value },
      withStatus: (/** @type {number} */ status, /** @type {any} */ value) => { throw new Error(`${status} ${value.message}`) }
    })
    assert.equal(typeof body.emailSent, 'boolean')
    const pending = await prisma.studentApplication.findUnique({ where: { id: application.id } })
    assert.deepEqual(pending?.pendingRevision, { confirmationOnly: true })
    assert.equal(pending?.emailConfirmedAt, null)

    const token = crypto.randomBytes(32).toString('hex')
    await prisma.studentApplication.update({ where: { id: application.id }, data: { pendingRevisionTokenHash: hashEmailVerificationToken(token) } })
    const { agent, csrfToken } = await createCsrfAgent()
    const confirmation = await agent
      .post('/api/v1/auth/student-intake/confirm')
      .set('Origin', trustedOrigin)
      .set('Cookie', [`csrfToken=${csrfToken}`])
      .set('X-CSRF-Token', csrfToken)
      .send({ token })
    assert.equal(confirmation.status, 200)

    const confirmed = await prisma.studentApplication.findUnique({ where: { id: application.id } })
    assert.ok(confirmed?.emailConfirmedAt instanceof Date)
    // Confirmed as it stood: still reviewed, by the same reviewer, same details.
    assert.equal(confirmed?.status, 'REVIEWED')
    assert.equal(confirmed?.reviewedBy, 'reviewer-1')
    assert.equal(confirmed?.fullName, 'Waiting Applicant')
    assert.equal(confirmed?.pendingRevision, null)
  } finally {
    await cleanupStudentIntakeRecords(email)
  }
})

test('paging through applications created at the same moment lists each exactly once', async () => {
  const { getStudentApplications } = require('../src/services/studentApplications.service')
  const createdAt = new Date('2020-01-01T00:00:00.000Z')
  const emails = Array.from({ length: 7 }, (_, index) => `db-tie-${index}-${crypto.randomUUID()}@example.com`)
  try {
    await prisma.studentApplication.createMany({
      data: emails.map((email) => ({
        fullName: 'Tie Applicant', email, phone: '9800000000', fatherName: 'F', motherName: 'M', fatherPhone: '9800000001',
        motherPhone: '9800000002', localGuardianName: 'G', localGuardianAddress: 'A', localGuardianPhone: '9800000003',
        permanentAddress: 'P', temporaryAddress: 'T', dateOfBirth: new Date('2005-01-01'), preferredDepartment: 'BCA',
        preferredSemester: 1, status: 'CONVERTED', emailConfirmedAt: createdAt, createdAt
      }))
    })
    /** @type {string[]} */
    const seen = []
    for (let page = 1; ; page += 1) {
      /** @type {any} */
      let body
      await getStudentApplications({ query: { status: 'CONVERTED', page: String(page), limit: '2' }, user: { role: 'ADMIN' } }, {
        ok: (/** @type {any} */ value) => { body = value },
        withStatus: () => { throw new Error('unexpected status') }
      })
      seen.push(...body.applications.map((/** @type {{ email: string }} */ application) => application.email))
      if (body.applications.length < 2) break
    }
    // Every one of the tied rows appears once, wherever it falls in the pages.
    assert.deepEqual(emails.map((email) => seen.filter((value) => value === email).length), emails.map(() => 1))
  } finally {
    await prisma.studentApplication.deleteMany({ where: { email: { in: emails } } })
  }
})

test('publishing reads the students to tell from the rows the update changed', async () => {
  // The query shape publishMarks relies on: an update that returns the rows
  // it changed, with the fields used to find their students.
  const changed = await prisma.mark.updateManyAndReturn({
    where: { id: crypto.randomUUID(), isPublished: false },
    data: { isPublished: true, publishedAt: new Date() },
    select: { studentId: true, subjectId: true }
  })
  assert.deepEqual(changed, [])
})

test('a resubmission over a reviewed application waits for email confirmation in the real database', async () => {
  const email = `db-reviewed-${crypto.randomUUID()}@example.com`

  await cleanupStudentIntakeRecords(email)

  try {
    await prisma.studentApplication.create({
      data: {
        fullName: 'Old Student',
        email,
        phone: '9800000099',
        fatherName: 'Old Father',
        motherName: 'Old Mother',
        fatherPhone: '9800000098',
        motherPhone: '9800000097',
        localGuardianName: 'Old Guardian',
        localGuardianAddress: 'Old Address',
        localGuardianPhone: '9800000096',
        permanentAddress: 'Old Permanent',
        temporaryAddress: 'Old Temporary',
        dateOfBirth: new Date('2004-02-02'),
        preferredDepartment: 'BIM',
        preferredSemester: 1,
        preferredSection: 'A',
        status: 'REVIEWED',
        reviewedAt: new Date(),
        reviewedBy: 'reviewer-1'
      }
    })

    const { agent, csrfToken } = await createCsrfAgent()
    const response = await agent
      .post('/api/v1/auth/student-intake')
      .set('Origin', trustedOrigin)
      .set('Cookie', [`csrfToken=${csrfToken}`])
      .set('X-CSRF-Token', csrfToken)
      .send(buildStudentIntakePayload(email))

    assert.equal(response.status, 200)
    assert.equal(response.body.message, 'If this email is eligible, you will receive further instructions.')

    // The reviewed record is untouched until the email owner confirms.
    const held = await prisma.studentApplication.findUnique({
      where: { email }
    })

    assert.ok(held)
    assert.equal(held.status, 'REVIEWED')
    assert.equal(held.reviewedBy, 'reviewer-1')
    assert.equal(held.fullName, 'Old Student')
    assert.equal(held.preferredDepartment, 'BIM')
    assert.equal(held.pendingRevision.fullName, 'DB Test Student')
    assert.ok(held.pendingRevisionTokenHash)

    // The emailed token is random; stand in a known one to confirm with.
    const token = crypto.randomBytes(32).toString('hex')
    await prisma.studentApplication.update({
      where: { email },
      data: { pendingRevisionTokenHash: hashEmailVerificationToken(token) }
    })

    const confirmation = await agent
      .post('/api/v1/auth/student-intake/confirm')
      .set('Origin', trustedOrigin)
      .set('Cookie', [`csrfToken=${csrfToken}`])
      .set('X-CSRF-Token', csrfToken)
      .send({ token })

    assert.equal(confirmation.status, 200)

    const updated = await prisma.studentApplication.findUnique({
      where: { email }
    })

    assert.ok(updated)
    assert.equal(updated.status, 'PENDING')
    assert.equal(updated.reviewedAt, null)
    assert.equal(updated.reviewedBy, null)
    assert.equal(updated.preferredDepartment, 'BCA')
    assert.equal(updated.fullName, 'DB Test Student')
    assert.equal(updated.pendingRevision, null)
    assert.equal(updated.pendingRevisionTokenHash, null)

    // The link works once.
    const reuse = await agent
      .post('/api/v1/auth/student-intake/confirm')
      .set('Origin', trustedOrigin)
      .set('Cookie', [`csrfToken=${csrfToken}`])
      .set('X-CSRF-Token', csrfToken)
      .send({ token })
    assert.equal(reuse.status, 400)
  } finally {
    await cleanupStudentIntakeRecords(email)
  }
})

test('the database keeps a student\'s earlier cohort and account status, but not profile edits', async () => {
  const email = `db-cohort-${crypto.randomUUID()}@example.com`
  const user = await prisma.user.create({
    data: {
      name: 'Cohort Student',
      email,
      password: 'not-a-real-hash',
      student: { create: { rollNumber: `COH-${crypto.randomUUID().slice(0, 8)}`, semester: 1, section: 'A' } }
    },
    include: { student: true }
  })
  const studentId = user.student.id

  try {
    await prisma.student.update({ where: { id: studentId }, data: { fatherName: 'Father' } })
    assert.equal(await prisma.studentCohortVersion.count({ where: { studentId } }), 0)

    const before = Date.now()
    await prisma.student.update({ where: { id: studentId }, data: { section: 'B' } })
    const [version] = await prisma.studentCohortVersion.findMany({ where: { studentId } })
    assert.equal(version.section, 'A')
    assert.equal(version.semester, 1)
    // Stored in UTC like every other timestamp, whatever the server's zone.
    assert.ok(Math.abs(version.replacedAt.getTime() - before) < 60_000)

    await prisma.user.update({ where: { id: user.id }, data: { isActive: false } })
    const [status] = await prisma.userStatusVersion.findMany({ where: { userId: user.id } })
    assert.equal(status.isActive, true)
  } finally {
    await prisma.user.delete({ where: { id: user.id } })
    await prisma.studentCohortVersion.deleteMany({ where: { studentId } })
    await prisma.userStatusVersion.deleteMany({ where: { userId: user.id } })
  }
})

test('the database keeps a gate window\'s and a holiday\'s earlier values, deletions included', async () => {
  const window = await prisma.gateScanWindow.create({
    data: { title: 'History check', dayOfWeek: 'FRIDAY', startTime: '06:00', endTime: '07:00', allowedSemesters: [1] }
  })
  const holiday = await prisma.attendanceHoliday.create({
    data: { date: new Date('2099-01-02T00:00:00.000Z'), title: 'History check' }
  })

  try {
    await prisma.gateScanWindow.update({ where: { id: window.id }, data: { title: 'Renamed' } })
    assert.equal(await prisma.gateScanWindowVersion.count({ where: { windowId: window.id } }), 0)

    await prisma.gateScanWindow.update({ where: { id: window.id }, data: { isActive: false } })
    await prisma.gateScanWindow.delete({ where: { id: window.id } })
    const windowVersions = await prisma.gateScanWindowVersion.findMany({ where: { windowId: window.id }, orderBy: { replacedAt: 'asc' } })
    assert.deepEqual(windowVersions.map((version) => [version.isActive, version.removed]), [[true, false], [false, true]])
    assert.deepEqual(windowVersions[0].allowedSemesters, [1])

    await prisma.attendanceHoliday.delete({ where: { id: holiday.id } })
    const [holidayVersion] = await prisma.attendanceHolidayVersion.findMany({ where: { holidayId: holiday.id } })
    assert.equal(holidayVersion.title, 'History check')
    assert.equal(holidayVersion.removed, true)
  } finally {
    await prisma.gateScanWindow.deleteMany({ where: { id: window.id } })
    await prisma.attendanceHoliday.deleteMany({ where: { id: holiday.id } })
    await prisma.gateScanWindowVersion.deleteMany({ where: { windowId: window.id } })
    await prisma.attendanceHolidayVersion.deleteMany({ where: { holidayId: holiday.id } })
  }
})

test('settling an earlier day reads the database in one repeatable-read snapshot', async () => {
  const { syncClosedRoutineAbsences } = require('../src/services/attendance/gate-window.service')
  // Long before any record here: nothing to settle, but every read runs
  // inside the snapshot transaction.
  await syncClosedRoutineAbsences(new Date('2000-01-07T10:00:00.000Z'))
  assert.equal(await prisma.attendance.count({ where: { date: { lt: new Date('2000-01-08T00:00:00.000Z') } } }), 0)
})

test('a history row records when the edit was made, not when its transaction began, in a stable order', async () => {
  const window = await prisma.gateScanWindow.create({
    data: { title: 'Timing check', dayOfWeek: 'MONDAY', startTime: '06:00', endTime: '07:00', allowedSemesters: [1] }
  })
  try {
    let cutoff
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1`
      // The transaction began before this cutoff; both edits come after it.
      await new Promise((resolve) => setTimeout(resolve, 250))
      cutoff = (await tx.$queryRaw`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS "at"`)[0].at
      await tx.gateScanWindow.update({ where: { id: window.id }, data: { isActive: false } })
      await tx.gateScanWindow.update({ where: { id: window.id }, data: { startTime: '06:30' } })
    })
    const versions = await prisma.gateScanWindowVersion.findMany({
      where: { windowId: window.id },
      orderBy: [{ replacedAt: 'asc' }, { seq: 'asc' }]
    })
    assert.equal(versions.length, 2)
    assert.ok(versions.every((version) => version.replacedAt >= cutoff), 'both edits are dated after the cutoff')
    // The first edit's version holds the values from before both edits.
    assert.deepEqual(versions.map((version) => [version.isActive, version.startTime]), [[true, '06:00'], [false, '06:00']])
  } finally {
    await prisma.gateScanWindow.deleteMany({ where: { id: window.id } })
    await prisma.gateScanWindowVersion.deleteMany({ where: { windowId: window.id } })
  }
})
