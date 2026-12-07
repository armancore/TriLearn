const prisma = require('./prisma')

/** @typedef {import('@prisma/client').Prisma.TransactionClient} TransactionClient */

/**
 * Runs an enrollment reconciliation under one lock shared by every cohort
 * change. Pass the transaction that changed the student or subject: the
 * reconciliation then commits with that change, and whichever of two
 * overlapping changes takes the lock second reads the first one's committed
 * cohort, so no stale enrollment survives the pair. Without a transaction
 * one is opened here.
 * @template T
 * @param {TransactionClient | typeof prisma} client
 * @param {(tx: TransactionClient) => Promise<T>} work
 * @returns {Promise<T>}
 */
const withEnrollmentLock = (client, work) => {
  const run = async (/** @type {TransactionClient} */ tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('trilearn:enrollment'))`
    return work(tx)
  }
  return client === prisma ? prisma.$transaction(run) : run(/** @type {TransactionClient} */ (client))
}

const getMatchingSubjectFilter = (/** @type {number} */ semester, /** @type {string | null | undefined} */ department) => ({
  semester,
  OR: [
    { department: null },
    { department: '' },
    ...(department ? [{ department }] : [])
  ]
})

/**
 * Subjects staff deliberately removed this student from.
 * @param {TransactionClient} tx
 * @param {string} studentId
 */
const getExcludedSubjectIds = async (tx, studentId) => {
  if (!tx.subjectEnrollmentExclusion?.findMany) return new Set()
  const rows = await tx.subjectEnrollmentExclusion.findMany({ where: { studentId }, select: { subjectId: true } })
  return new Set(rows.map((row) => row.subjectId))
}

/**
 * Students staff deliberately removed from this subject.
 * @param {TransactionClient} tx
 * @param {string} subjectId
 */
const getExcludedStudentIds = async (tx, subjectId) => {
  if (!tx.subjectEnrollmentExclusion?.findMany) return new Set()
  const rows = await tx.subjectEnrollmentExclusion.findMany({ where: { subjectId }, select: { studentId: true } })
  return new Set(rows.map((row) => row.studentId))
}

const enrollStudentInMatchingSubjects = (/** @type {{studentId: string, semester: number, department?: string | null}} */ { studentId, semester, department }, /** @type {TransactionClient | typeof prisma} */ client = prisma) => withEnrollmentLock(client, async (tx) => {
  const [matchingSubjects, excluded] = await Promise.all([
    tx.subject.findMany({
      where: getMatchingSubjectFilter(/** @type {number} */ semester, /** @type {string | null | undefined} */ department),
      select: { id: true }
    }),
    getExcludedSubjectIds(tx, studentId)
  ])
  const subjectIds = matchingSubjects.map((subject) => subject.id).filter((id) => !excluded.has(id))

  if (subjectIds.length === 0) {
    return { enrolledCount: 0, subjectIds: [] }
  }

  await tx.subjectEnrollment.createMany({
    data: subjectIds.map((subjectId) => ({ subjectId, studentId })),
    skipDuplicates: true
  })

  return { enrolledCount: subjectIds.length, subjectIds }
})

const syncStudentEnrollmentForSemester = (/** @type {{studentId: string, semester: number, department?: string | null}} */ { studentId, semester, department }, /** @type {TransactionClient | typeof prisma} */ client = prisma) => withEnrollmentLock(client, async (tx) => {
  const [matchingSubjects, existingEnrollments, excluded] = await Promise.all([
    tx.subject.findMany({
      where: getMatchingSubjectFilter(/** @type {number} */ semester, /** @type {string | null | undefined} */ department),
      select: { id: true }
    }),
    tx.subjectEnrollment.findMany({
      where: { studentId },
      select: {
        subjectId: true,
        subject: {
          select: {
            semester: true,
            department: true
          }
        }
      }
    }),
    getExcludedSubjectIds(tx, studentId)
  ])

  const matchingSubjectIds = matchingSubjects.map((subject) => subject.id).filter((id) => !excluded.has(id))
  const matchingSubjectIdSet = new Set(matchingSubjectIds)
  const obsoleteSubjectIds = existingEnrollments
    .filter((enrollment) => !matchingSubjectIdSet.has(enrollment.subjectId))
    .map((enrollment) => enrollment.subjectId)

  await tx.subjectEnrollment.deleteMany({
    where: {
      studentId,
      ...(obsoleteSubjectIds.length > 0 ? { subjectId: { in: obsoleteSubjectIds } } : { subjectId: { in: [] } })
    }
  })
  await tx.subjectEnrollment.createMany({
    data: matchingSubjectIds.map((subjectId) => ({
      subjectId,
      studentId
    })),
    skipDuplicates: true
  })

  return {
    enrolledCount: matchingSubjectIds.length,
    subjectIds: matchingSubjectIds,
    removedCount: obsoleteSubjectIds.length,
    removedSubjectIds: obsoleteSubjectIds
  }
})

// Graduates keep the enrollments they had, but join no new subjects.
const getMatchingStudentFilter = (/** @type {number} */ semester, /** @type {string | null | undefined} */ department) => ({
  semester,
  isGraduated: false,
  user: { isActive: true, deletedAt: null },
  ...(department ? { department } : {})
})

// The cohort is read under the enrollment lock, so a transfer committed just
// before cannot be undone by enrolling from an older read.
const enrollMatchingStudentsInSubject = (/** @type {{subjectId: string, semester: number, department?: string | null}} */ { subjectId, semester, department }, /** @type {TransactionClient | typeof prisma} */ client = prisma) => withEnrollmentLock(client, async (tx) => {
  const [matchingStudents, excluded] = await Promise.all([
    tx.student.findMany({
      where: getMatchingStudentFilter(/** @type {number} */ semester, /** @type {string | null | undefined} */ department),
      select: { id: true }
    }),
    getExcludedStudentIds(tx, subjectId)
  ])
  const studentIds = matchingStudents.map((student) => student.id).filter((id) => !excluded.has(id))

  if (studentIds.length === 0) {
    return { enrolledCount: 0, studentIds: [] }
  }

  await tx.subjectEnrollment.createMany({
    data: studentIds.map((studentId) => ({ subjectId, studentId })),
    skipDuplicates: true
  })

  return { enrolledCount: studentIds.length, studentIds }
})

const syncMatchingStudentsForSubject = (/** @type {{subjectId: string, semester: number, department?: string | null}} */ { subjectId, semester, department }, /** @type {TransactionClient | typeof prisma} */ client = prisma) => withEnrollmentLock(client, async (tx) => {
  const [matchingStudents, excluded] = await Promise.all([
    tx.student.findMany({
      where: getMatchingStudentFilter(/** @type {number} */ semester, /** @type {string | null | undefined} */ department),
      select: { id: true }
    }),
    getExcludedStudentIds(tx, subjectId)
  ])

  const matchingStudentIds = matchingStudents.map((student) => student.id).filter((id) => !excluded.has(id))

  if (matchingStudentIds.length === 0) {
    // No student matches the subject's cohort any more, so every existing
    // enrollment is obsolete and must not keep granting access. Graduates
    // keep the record of what they took.
    await tx.subjectEnrollment.deleteMany({ where: { subjectId, student: { isGraduated: false } } })

    return {
      enrolledCount: 0,
      studentIds: []
    }
  }

  await tx.subjectEnrollment.deleteMany({
    where: {
      subjectId,
      studentId: { notIn: matchingStudentIds },
      student: { isGraduated: false }
    }
  })
  await tx.subjectEnrollment.createMany({
    data: matchingStudentIds.map((studentId) => ({
      subjectId,
      studentId
    })),
    skipDuplicates: true
  })

  return {
    enrolledCount: matchingStudentIds.length,
    studentIds: matchingStudentIds
  }
})

/**
 * Reconciles a student's subjects after their cohort may have changed. Only a
 * real change (semester, department or graduation) touches the roster, so an
 * edit to a name or phone number keeps staff's roster choices; a change clears
 * the student's exclusions, which were decisions about the old cohort.
 * Pass `before: null` when the cohort is known to have changed.
 * @param {{ studentId: string, before: { semester: number, department?: string | null, isGraduated?: boolean } | null, after: { semester: number, department?: string | null, isGraduated?: boolean } }} change
 * @param {TransactionClient | typeof prisma} [client]
 */
const reconcileStudentCohort = ({ studentId, before, after }, client = prisma) => {
  const changed = !before ||
    before.semester !== after.semester ||
    (before.department || null) !== (after.department || null) ||
    Boolean(before.isGraduated) !== Boolean(after.isGraduated)
  if (!changed) return Promise.resolve(null)
  return withEnrollmentLock(client, async (tx) => {
    await tx.subjectEnrollmentExclusion.deleteMany({ where: { studentId } })
    return syncStudentEnrollmentForSemester({ studentId, semester: after.semester, department: after.department }, tx)
  })
}

module.exports = {
  reconcileStudentCohort,
  withEnrollmentLock,
  enrollStudentInMatchingSubjects,
  syncStudentEnrollmentForSemester,
  enrollMatchingStudentsInSubject,
  syncMatchingStudentsForSubject
}
