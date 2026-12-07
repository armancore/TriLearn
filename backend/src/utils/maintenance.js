const { errorInfo } = require('./errorInfo')
const logger = require('./logger')
const { captureException } = require('./monitoring')
const { startTokenCleanupJob } = require('../jobs/cleanupTokens')
const { createNotifications } = require('./notifications')
const { syncClosedRoutineAbsences } = require('../controllers/attendance/shared')
const { sweepStaleTemporaryUploads } = require('./temporaryUploads')
const { getDayRange } = require('../services/attendance/time.helpers')

const DEFAULT_AUDIT_LOG_RETENTION_DAYS = 180
const DEFAULT_AUDIT_LOG_CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000
const DEFAULT_ATTENDANCE_SYNC_INTERVAL_MS = 5 * 60 * 1000

const parsePositiveInteger = (/** @type {string | undefined} */ value, /** @type {number} */ fallback) => {
  const parsed = Number.parseInt(value || "", 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

const getAuditLogCutoff = () => {
  const retentionDays = parsePositiveInteger(process.env.AUDIT_LOG_RETENTION_DAYS, DEFAULT_AUDIT_LOG_RETENTION_DAYS)
  return new Date(Date.now() - (retentionDays * 24 * 60 * 60 * 1000))
}

const runAuditLogCleanup = async (/** @type {import('@prisma/client').Prisma.TransactionClient} */ prisma) => {
  const cutoff = getAuditLogCutoff()
  const result = await prisma.auditLog.deleteMany({
    where: {
      createdAt: { lt: cutoff }
    }
  })

  if (result.count > 0) {
    logger.info('Expired audit logs cleaned up', {
      deletedCount: result.count,
      retentionDays: parsePositiveInteger(process.env.AUDIT_LOG_RETENTION_DAYS, DEFAULT_AUDIT_LOG_RETENTION_DAYS)
    })
  }
}

const runAssignmentDueNotifications = async (/** @type {import('@prisma/client').Prisma.TransactionClient} */ prisma) => {
  const now = new Date()
  const nextDay = new Date(now.getTime() + (24 * 60 * 60 * 1000))

  const assignments = await prisma.assignment.findMany({
    where: {
      dueDate: {
        gt: now,
        lte: nextDay
      }
    },
    include: {
      subject: {
        select: {
          id: true,
          name: true,
          code: true,
          enrollments: {
            select: {
              student: {
                select: {
                  userId: true
                }
              }
            }
          }
        }
      }
    }
  })

  for (const assignment of assignments) {
    const dueLabel = assignment.dueDate.toISOString().slice(0, 10)

    await createNotifications({
      userIds: assignment.subject.enrollments.map((enrollment) => enrollment.student.userId),
      type: 'ASSIGNMENT_DUE',
      title: `Assignment due soon: ${assignment.title}`,
      message: `${assignment.subject.name} (${assignment.subject.code}) is due by ${assignment.dueDate.toLocaleString()}.`,
      link: '/student/assignments',
      metadata: {
        assignmentId: assignment.id,
        subjectId: assignment.subject.id,
        dueDate: assignment.dueDate.toISOString()
      },
      dedupeKeyFactory: (userId) => `assignment-due:${assignment.id}:${userId}:${dueLabel}`
    })
  }
}

// How many earlier campus days one run settles. A day is settled once every
// absence after its final cutoff is recorded; a longer backlog is worked
// through, oldest first, over the following runs.
const MAX_ABSENCE_CATCH_UP_DAYS = 7
// Without a saved checkpoint (a first deployment) the job settles yesterday
// again (recording is idempotent) but goes no further back, so it does not
// invent absences for days it never ran. With one it resumes from there.
const getStartupCatchUpDays = () => Math.min(
  parsePositiveInteger(process.env.ATTENDANCE_CATCH_UP_DAYS, 1),
  MAX_ABSENCE_CATCH_UP_DAYS
)

/**
 * Records absences for today's closed windows, after first settling any
 * earlier campus day this process has not settled. A final cutoff missed
 * while the job could not run, such as an outage over midnight, is then still
 * recorded once the job runs again.
 * The checkpoint is loaded once through `state.load` and saved through
 * `state.save` after each settled day, so a restart resumes where the last
 * process stopped.
 * @param {{ settledThrough: Date | null, loaded?: boolean, load?: () => Promise<Date | null>, save?: (day: Date) => Promise<void> }} state - Start of the latest settled campus day.
 * @param {Date} [now]
 */
const runClosedRoutineAbsenceSync = async (state, now = new Date()) => {
  const today = getDayRange(now)
  if (!today) throw new Error('Invalid attendance date')

  if (!state.loaded && state.load) {
    try {
      state.settledThrough = state.settledThrough || await state.load()
    } catch (error) {
      // Without the checkpoint this run cannot tell which days are still to
      // settle. Going on as if there were none would settle only yesterday,
      // save it over the older checkpoint and prune the history the skipped
      // days need. So the run stops here, and the next one reads it again.
      logger.warn('Could not read the absence checkpoint; trying again on the next run', { message: errorInfo(error).message })
      throw error
    }
  }
  state.loaded = true

  const pendingDays = []
  if (state.settledThrough) {
    // Resume from the day after the checkpoint, oldest first, a bounded
    // number per run. A longer gap is worked through over the next runs
    // instead of jumping ahead and leaving the older days unsettled.
    let day = getDayRange(new Date(state.settledThrough.getTime()))
    day = day && getDayRange(day.end)
    while (day && day.start < today.start && pendingDays.length < MAX_ABSENCE_CATCH_UP_DAYS) {
      pendingDays.push(day)
      day = getDayRange(day.end)
    }
  } else {
    let day = getDayRange(new Date(today.start.getTime() - 1))
    while (day && pendingDays.length < getStartupCatchUpDays()) {
      pendingDays.unshift(day)
      day = getDayRange(new Date(day.start.getTime() - 1))
    }
  }

  // Oldest first, so a failure leaves the checkpoint on the last day done.
  for (const pending of pendingDays) {
    await syncClosedRoutineAbsences(new Date(pending.end.getTime() - 1))
    state.settledThrough = pending.start
    if (state.save) {
      await state.save(pending.start).catch((error) => {
        logger.warn('Could not save the absence checkpoint', { message: errorInfo(error).message })
      })
    }
  }

  await syncClosedRoutineAbsences(now)
}

/**
 * Removes earlier values of students, classes, enrollments, gate windows and
 * holidays that were replaced before `before`: no day still to be settled can need them.
 * @param {any} client
 * @param {Date} before
 */
const pruneAbsenceHistory = async (client, before) => {
  await Promise.all([
    client.studentCohortVersion?.deleteMany({ where: { replacedAt: { lt: before } } }),
    client.userStatusVersion?.deleteMany({ where: { replacedAt: { lt: before } } }),
    client.routineVersion?.deleteMany({ where: { replacedAt: { lt: before } } }),
    client.subjectEnrollmentRemoval?.deleteMany({ where: { removedAt: { lt: before } } }),
    client.gateScanWindowVersion?.deleteMany({ where: { replacedAt: { lt: before } } }),
    client.attendanceHolidayVersion?.deleteMany({ where: { replacedAt: { lt: before } } })
  ])
}

const scheduleMaintenance = (/** @type {import('@prisma/client').Prisma.TransactionClient} */ prisma) => {
  const auditLogCleanupInterval = parsePositiveInteger(
    process.env.AUDIT_LOG_CLEANUP_INTERVAL_MS,
    DEFAULT_AUDIT_LOG_CLEANUP_INTERVAL_MS
  )
  const attendanceSyncInterval = parsePositiveInteger(
    process.env.ATTENDANCE_SYNC_INTERVAL_MS,
    DEFAULT_ATTENDANCE_SYNC_INTERVAL_MS
  )

  const createScheduledTask = (/** @type {string} */ taskName, /** @type {(client: import("@prisma/client").Prisma.TransactionClient) => Promise<unknown>} */ task) => {
    let running = false

    return async () => {
      if (running) {
        logger.warn(`Skipping overlapping maintenance task: ${taskName}`)
        return
      }

      running = true

      try {
        await task(prisma)
      } catch (error) {
        logger.error(`Maintenance task failed: ${taskName}`, { message: errorInfo(error).message, stack: errorInfo(error).stack })
        captureException(error, { tags: { taskName } })
      } finally {
        running = false
      }
    }
  }

  const runScheduledTask = (/** @type {string} */ taskName, /** @type {() => Promise<void>} */ task) => {
    task().catch((error) => {
      logger.error(`Maintenance scheduler failed to start task: ${taskName}`, {
        message: error.message,
        stack: error.stack
      })
      captureException(error, { tags: { taskName, scheduler: 'maintenance' } })
    })
  }

  const auditLogTask = createScheduledTask('audit-log-cleanup', runAuditLogCleanup)
  const assignmentDueNotificationTask = createScheduledTask('assignment-due-notifications', runAssignmentDueNotifications)
  const ABSENCE_CHECKPOINT_KEY = 'closed-routine-absences'
  /** @type {any} */
  const checkpoints = prisma
  const absenceSyncState = {
    settledThrough: /** @type {Date | null} */ (null),
    load: async () => {
      const saved = await checkpoints.maintenanceCheckpoint?.findUnique({ where: { key: ABSENCE_CHECKPOINT_KEY } })
      return saved?.value ?? null
    },
    save: async (/** @type {Date} */ day) => {
      await checkpoints.maintenanceCheckpoint?.upsert({
        where: { key: ABSENCE_CHECKPOINT_KEY },
        create: { key: ABSENCE_CHECKPOINT_KEY, value: day },
        update: { value: day }
      })
      // Every day still to settle ends after this one, so earlier values
      // replaced before it can no longer be needed.
      await pruneAbsenceHistory(checkpoints, day).catch((/** @type {unknown} */ error) => {
        logger.warn('Could not prune absence history', { message: errorInfo(error).message })
      })
    }
  }
  const closedRoutineAbsenceSyncTask = createScheduledTask('closed-routine-absence-sync', () => runClosedRoutineAbsenceSync(absenceSyncState))
  const temporaryUploadSweepTask = createScheduledTask('temporary-upload-sweep', () => sweepStaleTemporaryUploads())
  runScheduledTask('audit-log-cleanup', auditLogTask)
  runScheduledTask('temporary-upload-sweep', temporaryUploadSweepTask)
  runScheduledTask('assignment-due-notifications', assignmentDueNotificationTask)
  runScheduledTask('closed-routine-absence-sync', closedRoutineAbsenceSyncTask)

  const tokenCleanupJob = startTokenCleanupJob(prisma)

  const auditLogTimer = setInterval(() => {
    runScheduledTask('audit-log-cleanup', auditLogTask)
    runScheduledTask('assignment-due-notifications', assignmentDueNotificationTask)
    runScheduledTask('temporary-upload-sweep', temporaryUploadSweepTask)
  }, auditLogCleanupInterval)
  auditLogTimer.unref?.()

  const attendanceSyncTimer = setInterval(() => {
    runScheduledTask('closed-routine-absence-sync', closedRoutineAbsenceSyncTask)
  }, attendanceSyncInterval)
  attendanceSyncTimer.unref?.()

  return {
    stop: () => {
      tokenCleanupJob.stop()
      clearInterval(auditLogTimer)
      clearInterval(attendanceSyncTimer)
    }
  }
}

module.exports = {
  scheduleMaintenance,
  runClosedRoutineAbsenceSync,
  pruneAbsenceHistory
}
