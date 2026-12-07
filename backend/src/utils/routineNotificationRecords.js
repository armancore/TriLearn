const { Prisma } = require('@prisma/client')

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
 * the same for the class as it is now.
 * @param {Record<string, any>} source
 */
const describeClass = (source) => JSON.stringify([
  source.subjectId,
  source.department || null,
  source.semester,
  source.section || null,
  source.dayOfWeek,
  source.startTime,
  source.endTime,
  source.classType || 'LECTURE',
  source.note || null
])

/**
 * Keeps only the timetable announcements whose class is still as they
 * describe it. The worker that queued them checked this, but they are stored
 * by a later job: a class moved, removed or given a different note in
 * between would otherwise still be announced, note and all. The classes are
 * locked until the caller's transaction ends, so a change waits for the
 * insert or is seen by this check. Other records pass through.
 * @template {{ type?: unknown, metadata?: unknown }} T
 * @param {T[]} records
 * @param {{ client: any }} options a transaction
 * @returns {Promise<T[]>}
 */
const keepCurrentRoutineRecords = async (records, { client }) => {
  const routineIds = [...new Set(records.map(getRoutineMeta).filter(Boolean).map((meta) => /** @type {Record<string, any>} */ (meta).routineId))]
  if (!routineIds.length) return records

  const rows = /** @type {Record<string, any>[]} */ (await client.$queryRaw`
    SELECT "id", "subjectId", "department", "semester", "section", "dayOfWeek", "startTime", "endTime", "classType", "note"
    FROM "Routine" WHERE "id" IN (${Prisma.join(routineIds)}) FOR SHARE`)
  const current = new Map(rows.map((row) => [row.id, describeClass(row)]))

  return records.filter((record) => {
    const meta = getRoutineMeta(record)
    return !meta || current.get(meta.routineId) === describeClass(meta)
  })
}

module.exports = { keepCurrentRoutineRecords, getRoutineMeta }
