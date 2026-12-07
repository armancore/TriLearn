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

const enrollStudentInMatchingSubjects = async (/** @type {{studentId: string, semester: number, department?: string | null}} */ { studentId, semester, department }, /** @type {import('@prisma/client').Prisma.TransactionClient} */ client = prisma) => {
  const matchingSubjects = await client.subject.findMany({
    where: getMatchingSubjectFilter(/** @type {number} */ semester, /** @type {string | null | undefined} */ department),
    select: { id: true }
  })

  if (matchingSubjects.length === 0) {
    return { enrolledCount: 0, subjectIds: [] }
  }

  await client.subjectEnrollment.createMany({
    data: matchingSubjects.map((subject) => ({
      subjectId: subject.id,
      studentId
    })),
    skipDuplicates: true
  })

  return {
    enrolledCount: matchingSubjects.length,
    subjectIds: matchingSubjects.map((subject) => subject.id)
  }
}

const syncStudentEnrollmentForSemester = (/** @type {{studentId: string, semester: number, department?: string | null}} */ { studentId, semester, department }, /** @type {TransactionClient | typeof prisma} */ client = prisma) => withEnrollmentLock(client, async (tx) => {
  const [matchingSubjects, existingEnrollments] = await Promise.all([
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
    })
  ])

  const matchingSubjectIds = matchingSubjects.map((subject) => subject.id)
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

const enrollMatchingStudentsInSubject = async (/** @type {{subjectId: string, semester: number, department?: string | null}} */ { subjectId, semester, department }) => {
  const matchingStudents = await prisma.student.findMany({
    where: getMatchingStudentFilter(/** @type {number} */ semester, /** @type {string | null | undefined} */ department),
    select: { id: true }
  })

  if (matchingStudents.length === 0) {
    return { enrolledCount: 0, studentIds: [] }
  }

  await prisma.subjectEnrollment.createMany({
    data: matchingStudents.map((student) => ({
      subjectId,
      studentId: student.id
    })),
    skipDuplicates: true
  })

  return {
    enrolledCount: matchingStudents.length,
    studentIds: matchingStudents.map((student) => student.id)
  }
}

const syncMatchingStudentsForSubject = (/** @type {{subjectId: string, semester: number, department?: string | null}} */ { subjectId, semester, department }, /** @type {TransactionClient | typeof prisma} */ client = prisma) => withEnrollmentLock(client, async (tx) => {
  const matchingStudents = await tx.student.findMany({
    where: getMatchingStudentFilter(/** @type {number} */ semester, /** @type {string | null | undefined} */ department),
    select: { id: true }
  })

  const matchingStudentIds = matchingStudents.map((student) => student.id)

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

module.exports = {
  enrollStudentInMatchingSubjects,
  syncStudentEnrollmentForSemester,
  enrollMatchingStudentsInSubject,
  syncMatchingStudentsForSubject
}
