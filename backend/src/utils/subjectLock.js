/**
 * Reads a subject's instructor and department under a share lock, inside the
 * caller's transaction. A write that depends on who teaches the subject is
 * then checked against the subject as it is when the write commits: a
 * reassignment waits for it, or is seen by it.
 * @param {import('@prisma/client').Prisma.TransactionClient} tx
 * @param {string} subjectId
 * @returns {Promise<{ instructorId: string | null, department: string | null } | null>}
 */
const lockSubjectAuthority = async (tx, subjectId) => {
  const rows = /** @type {{ instructorId: string | null, department: string | null }[]} */ (
    await tx.$queryRaw`SELECT "instructorId", "department" FROM "Subject" WHERE "id" = ${subjectId} FOR SHARE`
  )
  return rows[0] || null
}

/**
 * Whether the actor may still change the subject's records, read under the
 * share lock: an instructor must still teach it, a coordinator must still have
 * its department. Call inside the transaction that writes, so a handover that
 * commits first is seen and one that comes later waits.
 * @param {any} tx
 * @param {any} context
 * @param {string} subjectId
 */
const stillManagesSubject = async (tx, context, subjectId) => {
  const subject = await lockSubjectAuthority(tx, subjectId)
  if (!subject) return false
  const role = context?.user?.role
  if (role === 'ADMIN') return true
  if (role === 'INSTRUCTOR') return Boolean(context.instructor?.id) && subject.instructorId === context.instructor.id
  if (role === 'COORDINATOR') {
    if (!subject.department || !context.coordinator?.department || subject.department !== context.coordinator.department) return false
    // The department loaded with the request may have changed since: read
    // the coordinator's current one under the same lock.
    const rows = /** @type {{ department: string | null }[]} */ (
      await tx.$queryRaw`SELECT "department" FROM "Coordinator" WHERE "userId" = ${context.user.id} FOR SHARE`
    )
    return rows[0]?.department === subject.department
  }
  return false
}

/**
 * Runs a write that records teaching data (attendance, marks) for students
 * of a subject, in one transaction that first:
 * - takes the enrollment lock in shared mode, so a roster change waits for
 *   the write or is seen by it (roster changes take it exclusively);
 * - locks the subject and, when `context` is given, checks the actor still
 *   manages it;
 * - when `instructorId` is given, checks it is still the subject's
 *   instructor, so a handover that commits first is not written over;
 * - checks every student in `studentIds` is still enrolled and active.
 * Resolves to `{ refusal }` with a status, message and reason, or `{ value }`.
 * @template T
 * @param {any} client the Prisma client
 * @param {{ context?: any, subjectId: string, instructorId?: string | null, studentIds?: string[] }} scope
 * @param {(tx: any) => Promise<T>} work
 * @returns {Promise<{ refusal: { status: number, message: string, reason: 'MISSING' | 'NOT_MANAGER' | 'HANDED_OVER' | 'NOT_ENROLLED' }, value?: undefined } | { refusal?: undefined, value: T }>}
 */
const withTeachingWrite = (client, { context, subjectId, instructorId, studentIds = [] }, work) => client.$transaction(async (/** @type {any} */ tx) => {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('trilearn:enrollment'))`
  const subject = await lockSubjectAuthority(tx, subjectId)
  if (!subject) return { refusal: { status: 404, message: 'Subject not found', reason: /** @type {const} */ ('MISSING') } }
  if (context && !(await stillManagesSubject(tx, context, subjectId))) {
    return { refusal: { status: 403, message: 'You no longer manage this subject', reason: /** @type {const} */ ('NOT_MANAGER') } }
  }
  if (instructorId !== undefined && (subject.instructorId || null) !== (instructorId || null)) {
    return { refusal: { status: 409, message: 'This subject has been handed to another instructor. Reload and try again.', reason: /** @type {const} */ ('HANDED_OVER') } }
  }
  const uniqueStudentIds = [...new Set(studentIds)]
  if (uniqueStudentIds.length) {
    const enrolled = await tx.subjectEnrollment.findMany({
      where: { subjectId, studentId: { in: uniqueStudentIds }, student: { user: { isActive: true, deletedAt: null } } },
      select: { studentId: true }
    })
    if (enrolled.length !== uniqueStudentIds.length) {
      return { refusal: { status: 409, message: 'Some students are no longer enrolled in this subject. Reload and try again.', reason: /** @type {const} */ ('NOT_ENROLLED') } }
    }
  }
  return { value: await work(tx) }
})

module.exports = { lockSubjectAuthority, stillManagesSubject, withTeachingWrite }
