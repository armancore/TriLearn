/**
 * Adds to a Prisma mock what a locked teaching write (withTeachingWrite)
 * needs: a transaction run on the mock itself, the lock queries, which find
 * the subject taught by `instructorId`, and a roster lookup that finds every
 * student enrolled unless the mock has its own.
 * @param {Record<string, any>} prisma
 * @param {{ instructorId?: string | null, department?: string | null }} [subject]
 */
const withTeachingLocks = (prisma, { instructorId = 'instructor-1', department = null } = {}) => {
  const client = { ...prisma }
  client.$transaction = async (work) => (typeof work === 'function' ? work(client) : Promise.all(work))
  client.$executeRaw = prisma.$executeRaw || (async () => 1)
  client.$queryRaw = prisma.$queryRaw || (async () => [{ instructorId, department }])
  client.subjectEnrollment = {
    ...prisma.subjectEnrollment,
    findMany: prisma.subjectEnrollment?.findMany || (async ({ where }) => where.studentId.in.map((/** @type {string} */ studentId) => ({ studentId })))
  }
  return client
}

module.exports = { withTeachingLocks }
