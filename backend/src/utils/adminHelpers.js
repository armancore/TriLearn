const { sanitizePlainText } = require('./sanitize')

const normalizeEmail = (/** @type {unknown} */ value) => String(value || '').trim().toLowerCase()

const sanitizeOptionalPlainText = (/** @type {string | null | undefined} */ value) => (value == null ? value : sanitizePlainText(value))

const buildArchivedEmail = (/** @type {string} */ userId) => `archived+${userId}@archived.trilearn.invalid`

const buildArchivedRollNumber = (/** @type {string} */ rollNumber, /** @type {string} */ userId) => (
  `${rollNumber}-ARCHIVED-${String(userId).replace(/-/g, '').slice(0, 12).toUpperCase()}`
)

/**
 * Frees the email and roll number held by archived (soft-deleted) student
 * accounts so they can be reused, without deleting the archived records.
 *
 * `allowedDepartments` limits which archived accounts may be released: `null`
 * means any (admins); otherwise only archived students in those departments.
 * Accounts outside it keep their identifiers, so the caller's normal
 * "already exists" checks reject the reuse.
 *
 * @param {import("@prisma/client").Prisma.TransactionClient} client
 * @param {{emails?: string[], studentIds?: string[], allowedDepartments?: string[] | null}} [options]
 */
const releaseArchivedStudentIdentifiers = async (client, { emails = [], studentIds = [], allowedDepartments = null } = {}) => {
  if (
    !client?.user ||
    typeof client.user.findMany !== 'function' ||
    typeof client.user.update !== 'function'
  ) {
    return 0
  }

  const normalizedEmails = [...new Set(emails.map(normalizeEmail).filter(Boolean))]
  const normalizedStudentIds = [...new Set(
    studentIds
      .map((studentId) => String(studentId || '').trim().toUpperCase())
      .filter(Boolean)
  )]

  if (normalizedEmails.length === 0 && normalizedStudentIds.length === 0) {
    return 0
  }

  const orFilters = []
  if (normalizedEmails.length > 0) {
    orFilters.push({ email: { in: normalizedEmails } })
  }
  if (normalizedStudentIds.length > 0) {
    orFilters.push({
      student: {
        is: {
          rollNumber: { in: normalizedStudentIds }
        }
      }
    })
  }

  const archivedUsers = await client.user.findMany({
    where: {
      deletedAt: { not: null },
      OR: orFilters
    },
    select: {
      id: true,
      student: { select: { rollNumber: true, department: true } }
    }
  })

  const releasable = archivedUsers.filter((user) => (
    allowedDepartments === null ||
    Boolean(user.student?.department && allowedDepartments.includes(user.student.department))
  ))

  for (const user of releasable) {
    await client.user.update({
      where: { id: user.id },
      data: {
        email: buildArchivedEmail(user.id),
        ...(user.student?.rollNumber
          ? { student: { update: { rollNumber: buildArchivedRollNumber(user.student.rollNumber, user.id) } } }
          : {})
      }
    })
  }

  return releasable.length
}

module.exports = {
  normalizeEmail,
  sanitizeOptionalPlainText,
  releaseArchivedStudentIdentifiers
}
