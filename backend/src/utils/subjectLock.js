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

module.exports = { lockSubjectAuthority }
