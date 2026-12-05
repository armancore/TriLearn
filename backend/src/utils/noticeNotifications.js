const crypto = require('crypto')
const { Prisma } = require('@prisma/client')
const prisma = require('./prisma')
const { createNotifications } = require('./notifications')
const { inferNoticeLink } = require('./notificationLinks')

const uniqueUserIds = (/** @type {string[]} */ userIds = []) => [...new Set(userIds.filter(Boolean))]

/** @returns {import("@prisma/client").Prisma.InstructorWhereInput} */
const getInstructorDepartmentMatch = (/** @type {string} */ department) => ({
  OR: [
    { department },
    {
      departmentMemberships: {
        some: {
          department: {
            is: {
              name: department
            }
          }
        }
      }
    }
  ]
})

// Identifies what a notice said and who it was for. A queued notification
// carries the revision it was built from, so it can be dropped if the notice
// changed before it was stored.
/** @param {{title: string, content: string, audience: string, targetDepartment?: string | null, targetSemester?: number | null}} notice */
const getNoticeRevision = (notice) => crypto.createHash('sha256')
  .update(JSON.stringify([notice.title, notice.content, notice.audience, notice.targetDepartment || null, notice.targetSemester || null]))
  .digest('hex')
  .slice(0, 16)

/** @param {import("@prisma/client").Notice} notice @returns {import("@prisma/client").Prisma.UserWhereInput} */
const getNoticeRecipientWhere = (notice) => {
  if (notice.audience === 'INSTRUCTORS_ONLY') {
    return {
      isActive: true,
      role: 'INSTRUCTOR',
      ...(notice.targetDepartment ? {
        instructor: {
          is: getInstructorDepartmentMatch(notice.targetDepartment)
        }
      } : {})
    }
  }

  if (notice.audience === 'STUDENTS') {
    return {
      isActive: true,
      role: 'STUDENT',
      student: {
        is: {
          ...(notice.targetDepartment ? { department: notice.targetDepartment } : {}),
          ...(notice.targetSemester ? { semester: notice.targetSemester } : {})
        }
      }
    }
  }

  // Gatekeepers have no notice feed, so they get no notice notifications,
  // even for notices addressed to everyone.
  if (!notice.targetDepartment && !notice.targetSemester) {
    return {
      isActive: true,
      role: { not: 'GATEKEEPER' }
    }
  }

  // A targeted ALL notice goes to the people who can see it in their feed:
  // matching students, instructors in the target department, and staff who
  // manage notices. Never to every active user.
  return {
    isActive: true,
    OR: [
      {
        role: 'STUDENT',
        student: {
          is: {
            ...(notice.targetDepartment ? { department: notice.targetDepartment } : {}),
            ...(notice.targetSemester ? { semester: notice.targetSemester } : {})
          }
        }
      },
      {
        role: 'INSTRUCTOR',
        ...(notice.targetDepartment ? { instructor: { is: getInstructorDepartmentMatch(notice.targetDepartment) } } : {})
      },
      { role: { in: ['ADMIN', 'COORDINATOR'] } }
    ]
  }
}

/** @param {{notice: import("@prisma/client").Notice, title?: string, message?: string, event?: string, excludeUserId?: string}} options */
const createNoticeNotifications = async ({
  notice,
  title = notice.title,
  message = notice.content,
  event = 'NOTICE_POSTED',
  excludeUserId = notice.postedBy
}) => {
  const users = await prisma.user.findMany({
    where: {
      ...getNoticeRecipientWhere(notice),
      ...(excludeUserId ? { id: { not: excludeUserId } } : {})
    },
    select: {
      id: true,
      role: true
    }
  })

  const usersByLink = users.reduce((acc, user) => {
    const link = inferNoticeLink(user.role)
    if (!acc.has(link)) {
      acc.set(link, [])
    }
    acc.get(link).push(user.id)
    return acc
  }, new Map())

  // Each edit gets its own key, derived from what it says, so a later edit is
  // delivered with its own text while a retry of the same edit stays a no-op.
  const revision = crypto.createHash('sha256').update(JSON.stringify([title, message])).digest('hex').slice(0, 16)

  const results = await Promise.all([...usersByLink.entries()].map(([link, userIds]) => (
    createNotifications({
      userIds: uniqueUserIds(userIds),
      type: 'NOTICE_POSTED',
      title,
      message,
      link,
      metadata: {
        noticeId: notice.id,
        noticeRevision: getNoticeRevision(notice),
        audience: notice.audience,
        type: notice.type,
        event
      },
      dedupeKeyFactory: (userId) => (
        event === 'NOTICE_POSTED'
          ? `notice:${notice.id}:${userId}`
          : `notice:${event.toLowerCase()}:${notice.id}:${revision}:${userId}`
      )
    })
  )))

  return {
    count: results.reduce((total, item) => total + (item?.count || 0), 0),
    results
  }
}

/** @param {{metadata?: unknown}} record */
const getNoticeMeta = (record) => {
  const metadata = /** @type {{noticeId?: unknown, noticeRevision?: unknown} | null} */ (record.metadata && typeof record.metadata === 'object' ? record.metadata : null)
  return typeof metadata?.noticeId === 'string' ? { noticeId: metadata.noticeId, revision: metadata.noticeRevision } : null
}

/** @param {{metadata?: unknown}[]} records @returns {string[]} */
const getNoticeIds = (records) => [...new Set(records.map(getNoticeMeta).filter(Boolean).map((meta) => /** @type {{noticeId: string}} */ (meta).noticeId))]

/**
 * Runs just before queued notifications are stored. A notice notification is
 * kept only if its notice still exists, still has the revision the
 * notification was built from, and the recipient is still in its audience.
 * Other notifications pass through unchanged.
 *
 * Pass the transaction that will insert the records as client, with lock set:
 * the notices are then held with a share lock until it commits, so an edit or
 * deletion cannot land between this check and the insert. It waits for the
 * insert instead, and the next check sees it.
 * @template {{userId: string, metadata?: unknown}} T
 * @param {T[]} records
 * @param {{client?: import("@prisma/client").Prisma.TransactionClient, lock?: boolean}} [options]
 * @returns {Promise<T[]>}
 */
const keepCurrentNoticeRecords = async (records, { client = prisma, lock = false } = {}) => {
  const noticeMeta = getNoticeMeta
  const noticeIds = getNoticeIds(records)
  if (!noticeIds.length) return records

  if (lock) {
    await client.$queryRaw`SELECT "id" FROM "Notice" WHERE "id" IN (${Prisma.join(noticeIds)}) FOR SHARE`
    // Hold the recipients too: a change of role, status, department or
    // semester waits for the insert, and the next check sees it.
    const recipientIds = uniqueUserIds(records.filter((record) => noticeMeta(record)).map((record) => record.userId))
    if (recipientIds.length) {
      const ids = Prisma.join(recipientIds)
      await client.$queryRaw`SELECT "id" FROM "User" WHERE "id" IN (${ids}) FOR SHARE`
      await client.$queryRaw`SELECT "id" FROM "Student" WHERE "userId" IN (${ids}) FOR SHARE`
      await client.$queryRaw`SELECT "id" FROM "Coordinator" WHERE "userId" IN (${ids}) FOR SHARE`
      await client.$queryRaw`SELECT "id" FROM "Instructor" WHERE "userId" IN (${ids}) FOR SHARE`
      await client.$queryRaw`SELECT "id" FROM "InstructorDepartmentMembership" WHERE "instructorId" IN (SELECT "id" FROM "Instructor" WHERE "userId" IN (${ids})) FOR SHARE`
    }
  }

  /** @type {Map<string, {revision: string, eligible: Set<string>}>} */
  const current = new Map()
  for (const noticeId of noticeIds) {
    const notice = await client.notice.findUnique({ where: { id: noticeId } })
    if (!notice) continue
    const userIds = records.filter((record) => noticeMeta(record)?.noticeId === noticeId).map((record) => record.userId)
    const eligible = await client.user.findMany({
      where: { AND: [getNoticeRecipientWhere(notice), { id: { in: uniqueUserIds(userIds) } }] },
      select: { id: true }
    })
    current.set(noticeId, { revision: getNoticeRevision(notice), eligible: new Set(eligible.map((user) => user.id)) })
  }

  return records.filter((record) => {
    const meta = noticeMeta(record)
    if (!meta) return true
    const state = current.get(meta.noticeId)
    return Boolean(state && meta.revision === state.revision && state.eligible.has(record.userId))
  })
}

module.exports = {
  getNoticeIds,
  getNoticeRevision,
  keepCurrentNoticeRecords,
  createNoticeNotifications,
  getNoticeRecipientWhere
}
