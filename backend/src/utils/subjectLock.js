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

module.exports = { lockSubjectAuthority, stillManagesSubject }
