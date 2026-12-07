const { Prisma } = require('@prisma/client')
const prisma = require('./prisma')

/**
 * Who a class's timetable notices go to: its cohort's active students, its
 * department's active coordinators and its instructor.
 * @param {{department: string | null, semester: number, section: string | null, instructorId: string | null}} options
 * @param {any} [client] the Prisma client or a transaction
 * @returns {Promise<{ userId: string, role: string }[]>}
 */
const getRoutineNotificationRecipients = async ({ department, semester, section, instructorId }, client = prisma) => {
  const [students, instructor, coordinators] = await Promise.all([
    client.student?.findMany
      ? client.student.findMany({
          where: {
            semester,
            ...(department ? { department } : {}),
            ...(section ? { section } : {}),
            user: {
              isActive: true
            }
          },
          select: {
            userId: true
          }
        })
      : Promise.resolve([]),
    instructorId && client.instructor?.findUnique
      ? client.instructor.findUnique({
          where: { id: instructorId },
          select: { userId: true }
        })
      : Promise.resolve(null),
    department && client.coordinator?.findMany
      ? client.coordinator.findMany({
          where: {
            department,
            user: {
              isActive: true
            }
          },
          select: { userId: true }
        })
      : Promise.resolve([])
  ])

  return [
    ...students.map((/** @type {{ userId: string }} */ student) => ({ userId: student.userId, role: 'STUDENT' })),
    ...coordinators.map((/** @type {{ userId: string }} */ coordinator) => ({ userId: coordinator.userId, role: 'COORDINATOR' })),
    instructor?.userId ? { userId: instructor.userId, role: 'INSTRUCTOR' } : null
  ].filter((recipient) => recipient !== null)
}

// The announcements that describe a class as it is: an addition or a change.
// A removal describes a class that is gone, so there is nothing to compare.
const CURRENT_CLASS_EVENTS = new Set(['ROUTINE_CREATED', 'ROUTINE_UPDATED'])

/** @param {{ type?: unknown, metadata?: unknown }} record */
const getRoutineMeta = (record) => {
  const meta = /** @type {Record<string, any> | null} */ (record?.metadata && typeof record.metadata === 'object' ? record.metadata : null)
  return record?.type === 'ROUTINE_UPDATED' && meta && typeof meta.routineId === 'string' && CURRENT_CLASS_EVENTS.has(meta.event)
    ? meta
    : null
}

/**
 * What the announcement says about the class, as stored in its metadata, and
 * the same for the class as it is now. Notices queued before the instructor
 * was recorded in them are compared without it.
 * @param {Record<string, any>} source
 * @param {boolean} withInstructor
 */
const describeClass = (source, withInstructor) => JSON.stringify([
  source.subjectId,
  source.department || null,
  source.semester,
  source.section || null,
  source.dayOfWeek,
  source.startTime,
  source.endTime,
  source.classType || 'LECTURE',
  source.note || null,
  withInstructor ? source.instructorId || null : null
])

/**
 * Keeps only the timetable announcements whose class is still as they
 * describe it, going to someone who is still among its recipients. The
 * worker that queued them checked this, but they are stored by a later job:
 * a class moved, removed, handed to another instructor or given a different
 * note in between, or a recipient who left its cohort or was disabled, would
 * otherwise still be told. The classes and the recipients' records are
 * locked until the caller's transaction ends, so a change waits for the
 * insert or is seen by this check. Other records pass through.
 * @template {{ userId: string, type?: unknown, metadata?: unknown }} T
 * @param {T[]} records
 * @param {{ client: any }} options a transaction
 * @returns {Promise<T[]>}
 */
const keepCurrentRoutineRecords = async (records, { client }) => {
  const routineRecords = records.filter((record) => getRoutineMeta(record))
  const routineIds = [...new Set(routineRecords.map((record) => /** @type {Record<string, any>} */ (getRoutineMeta(record)).routineId))]
  if (!routineIds.length) return records

  const rows = /** @type {Record<string, any>[]} */ (await client.$queryRaw`
    SELECT "id", "subjectId", "instructorId", "department", "semester", "section", "dayOfWeek", "startTime", "endTime", "classType", "note"
    FROM "Routine" WHERE "id" IN (${Prisma.join(routineIds)}) FOR SHARE`)

  const userIds = [...new Set(routineRecords.map((record) => record.userId))]
  if (userIds.length) {
    // A change to a recipient's account, cohort or role waits for the insert.
    const ids = Prisma.join(userIds)
    await client.$queryRaw`SELECT "id" FROM "User" WHERE "id" IN (${ids}) FOR SHARE`
    await client.$queryRaw`SELECT "id" FROM "Student" WHERE "userId" IN (${ids}) FOR SHARE`
    await client.$queryRaw`SELECT "id" FROM "Coordinator" WHERE "userId" IN (${ids}) FOR SHARE`
    await client.$queryRaw`SELECT "id" FROM "Instructor" WHERE "userId" IN (${ids}) FOR SHARE`
  }

  /** @type {Map<string, { row: Record<string, any>, recipients: Set<string> }>} */
  const current = new Map()
  for (const row of rows) {
    const recipients = await getRoutineNotificationRecipients(/** @type {any} */ (row), client)
    current.set(row.id, { row, recipients: new Set(recipients.map((recipient) => recipient.userId)) })
  }

  return records.filter((record) => {
    const meta = getRoutineMeta(record)
    if (!meta) return true
    const state = current.get(meta.routineId)
    const withInstructor = 'instructorId' in meta
    return Boolean(state) &&
      describeClass(/** @type {any} */ (state).row, withInstructor) === describeClass(meta, withInstructor) &&
      /** @type {any} */ (state).recipients.has(record.userId)
  })
}

module.exports = { keepCurrentRoutineRecords, getRoutineMeta, getRoutineNotificationRecipients }
