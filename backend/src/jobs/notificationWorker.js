const { errorInfo } = require('../utils/errorInfo')
const { Worker, UnrecoverableError } = require('bullmq')
const prisma = require('../utils/prisma')
const logger = require('../utils/logger')
const { captureException } = require('../utils/monitoring')
const { sendMail } = require('../utils/mailer')
const { sendPushNotification } = require('../utils/fcm')
const { deleteFile } = require('../utils/fileStorage')
const { emitNotificationCreated } = require('../utils/realtime')
const { createNoticeNotifications, getNoticeIds, keepCurrentNoticeRecords } = require('../utils/noticeNotifications')
const { keepCurrentRoutineRecords, getRoutineMeta } = require('../utils/routineNotificationRecords')
const {
  NOTIFICATION_QUEUE_NAME,
  AUTH_EMAIL_QUEUE_NAME,
  CREATE_NOTIFICATIONS_JOB,
  NOTICE_POSTED_JOB,
  PASSWORD_RESET_EMAIL_JOB,
  BULK_STUDENT_IMPORT_JOB,
  ROUTINE_NOTIFICATION_JOB,
  getNotificationQueueConnection
} = require('./notificationQueue')

/** @type {Worker | null} */
let notificationWorker = null
/** @type {Worker | null} */
let authEmailWorker = null

const parsePositiveInteger = (/** @type {string | undefined} */ value, /** @type {number} */ fallback) => {
  const parsed = Number.parseInt(String(value ?? ''), 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

const uniqueUserIds = (/** @type {string[]} */ userIds = []) => [...new Set(userIds.filter(Boolean))]

const normalizeNotificationRecords = (/** @type {import("@prisma/client").Prisma.NotificationCreateManyInput[]} */ notifications = []) => notifications
  .filter((notification) => notification?.userId)
  .map((notification) => {
    const safeLink = notification.link && String(notification.link).startsWith('/') ? String(notification.link) : null

    return {
      userId: notification.userId,
      type: notification.type,
      title: notification.title,
      message: notification.message,
      link: safeLink,
      metadata: notification.metadata || undefined,
      dedupeKey: notification.dedupeKey || null
    }
  })

// recipientId lets the app ignore a push that reaches the device after it has
// switched to another account.
// The phone can show a push before the app runs, so it may appear after
// another account has signed in on the device. The push therefore carries only
// generic wording and routing data; the app loads the details from the server
// for the signed-in account.
const GENERIC_PUSH_TITLE = 'TriLearn'
const GENERIC_PUSH_BODY = 'You have a new update. Open TriLearn to see it.'

const buildPushData = (/** @type {import("@prisma/client").Notification} */ notification) => ({
  notificationId: notification.id,
  recipientId: notification.userId,
  type: notification.type,
  link: notification.link || ''
})

const removeStaleDeviceTokens = async (/** @type {Awaited<ReturnType<typeof sendPushNotification>>} */ results = []) => {
  const staleTokens = results
    .filter((result) => result?.stale && result.token)
    .map((result) => result.token)

  if (!staleTokens.length || !prisma.deviceToken?.deleteMany) {
    return 0
  }

  const deleteResult = await prisma.deviceToken.deleteMany({
    where: {
      token: {
        in: [...new Set(staleTokens)]
      }
    }
  })

  return deleteResult.count || 0
}

const deliverPushNotifications = async (/** @type {import("@prisma/client").Notification[]} */ notifications = []) => {
  if (!notifications.length || !prisma.deviceToken?.findMany) {
    return { attempted: 0, staleRemoved: 0 }
  }

  const userIds = uniqueUserIds(notifications.map((notification) => notification.userId))
  if (!userIds.length) {
    return { attempted: 0, staleRemoved: 0 }
  }

  const deviceTokens = await prisma.deviceToken.findMany({
    where: {
      userId: {
        in: userIds
      }
    },
    select: {
      userId: true,
      token: true,
      platform: true,
      provider: true
    }
  })

  if (!deviceTokens.length) {
    return { attempted: 0, staleRemoved: 0 }
  }

  // Delivery goes through FCM, which only accepts FCM registration tokens.
  // APNs tokens registered by older iOS app versions are skipped; those
  // devices get an FCM token once the app is updated.
  const fcmTokens = deviceTokens.filter((deviceToken) => (deviceToken.provider || 'FCM') === 'FCM')
  if (fcmTokens.length < deviceTokens.length) {
    logger.debug?.('Skipping APNs device tokens for FCM delivery', { count: deviceTokens.length - fcmTokens.length })
  }

  const tokensByUserId = fcmTokens.reduce((acc, deviceToken) => {
    if (!acc.has(deviceToken.userId)) {
      acc.set(deviceToken.userId, [])
    }
    acc.get(deviceToken.userId).push(deviceToken.token)
    return acc
  }, new Map())

  const pushResults = []

  for (const notification of notifications) {
    const tokens = tokensByUserId.get(notification.userId) || []
    if (!tokens.length) {
      continue
    }

    const results = await sendPushNotification(
      tokens,
      GENERIC_PUSH_TITLE,
      GENERIC_PUSH_BODY,
      buildPushData(notification)
    )
    pushResults.push(...results)
  }

  const staleRemoved = await removeStaleDeviceTokens(pushResults)
  if (staleRemoved > 0) {
    logger.info('Removed stale FCM device tokens', { count: staleRemoved })
  }

  return {
    attempted: pushResults.length,
    staleRemoved
  }
}

const deliverPushNotificationsSafely = async (/** @type {import("@prisma/client").Notification[]} */ notifications, /** @type {string | null} */ requestId = null) => {
  try {
    return await deliverPushNotifications(notifications)
  } catch (error) {
    logger.error('FCM push delivery failed without failing notification job', {
      message: errorInfo(error).message,
      stack: errorInfo(error).stack,
      requestId
    })
    captureException(error, { tags: { job: 'deliverPushNotifications', requestId } })

    return { attempted: 0, staleRemoved: 0, failed: true }
  }
}

const createNotificationRecords = async (/** @type {import("@prisma/client").Prisma.NotificationCreateManyInput[]} */ notifications = [], /** @type {string | null} */ requestId = null) => {
  const normalized = normalizeNotificationRecords(notifications)
  if (!normalized.length) {
    return { count: 0 }
  }

  // Only rows inserted by this call are announced. A retried job skips the
  // rows it already created, so they are not pushed twice, and rows without a
  // dedupe key are announced like any other.
  /** @returns {Promise<import("@prisma/client").Notification[]>} */
  const insert = async (/** @type {import("@prisma/client").Prisma.TransactionClient} */ client, /** @type {typeof normalized} */ records) => (records.length
    ? client.notification.createManyAndReturn({ data: records, skipDuplicates: true })
    : [])

  // A notice may have been edited, narrowed or deleted after this job was
  // queued, and a class moved, removed or given a different note: store only
  // what still matches the notice or class as it is now. The check and the
  // insert share one transaction that holds them, so a change cannot commit
  // between them.
  const createdNotifications = getNoticeIds(normalized).length || normalized.some(getRoutineMeta)
    ? await prisma.$transaction(async (tx) => {
      const current = await keepCurrentRoutineRecords(await keepCurrentNoticeRecords(normalized, { client: tx, lock: true }), { client: tx })
      return insert(tx, current)
    })
    : await insert(prisma, normalized)
  if (!createdNotifications.length) {
    return { count: 0 }
  }

  createdNotifications.forEach((notification) => {
    emitNotificationCreated(notification.userId, notification)
  })
  await deliverPushNotificationsSafely(createdNotifications, requestId)
  return { count: createdNotifications.length }
}

// The job may run after the author edited or deleted the notice. Load it
// again so recipients only ever get its current text and audience.
const createPostedNoticeNotifications = async (/** @type {{id?: string} | null | undefined} */ queuedNotice) => {
  const notice = queuedNotice?.id
    ? await prisma.notice.findUnique({ where: { id: queuedNotice.id } })
    : null
  if (!notice) {
    return { count: 0, skipped: 'NOTICE_DELETED' }
  }
  return createNoticeNotifications({ notice })
}

const processNotificationJob = async (/** @type {import("bullmq").Job} */ job) => {
  if (job.name === NOTICE_POSTED_JOB) {
    return createPostedNoticeNotifications(job.data.notice)
  }

  if (job.name === CREATE_NOTIFICATIONS_JOB) {
    return createNotificationRecords(job.data.notifications, job.data.requestId)
  }

  if (job.name === ROUTINE_NOTIFICATION_JOB) {
    const { processRoutineNotificationJob } = require('../utils/routineNotifications')
    return processRoutineNotificationJob(job.data)
  }

  if (job.name === PASSWORD_RESET_EMAIL_JOB) {
    const { to, subject, html, text } = job.data
    await sendMail({ to, subject, html, text })
    logger.info('Password reset email sent', {
      jobId: job.id,
      userId: job.data.userId,
      requestId: job.data.requestId || null
    })
    return { sent: true }
  }

  if (job.name === BULK_STUDENT_IMPORT_JOB) {
    const { processStudentImportJob } = require('../services/bulkImport.service')
    return processStudentImportJob(job.data)
  }

  throw new Error(`Unknown notification job: ${job.name}`)
}

const cleanupFailedBulkStudentImportUpload = async (/** @type {import("bullmq").Job | undefined} */ job) => {
  if (job?.name !== BULK_STUDENT_IMPORT_JOB) {
    return
  }

  const filePath = job.data?.file?.path
  const fileName = job.data?.file?.filename

  try {
    await deleteFile(filePath || fileName)

    if (fileName && prisma.uploadedFile?.deleteMany) {
      await prisma.uploadedFile.deleteMany({
        where: { fileName }
      })
    }

    logger.info('Cleaned up failed student import upload', {
      jobId: job.id,
      fileName: fileName || null
    })
  } catch (cleanupError) {
    logger.warn('Failed to clean up student import upload after job failure', {
      jobId: job?.id,
      fileName: fileName || null,
      message: errorInfo(cleanupError).message
    })
  }
}

const startNotificationWorker = () => {
  if (notificationWorker) {
    return notificationWorker
  }

  const connection = getNotificationQueueConnection()
  if (!connection) {
    return null
  }

  notificationWorker = new Worker(NOTIFICATION_QUEUE_NAME, processNotificationJob, {
    connection,
    concurrency: parsePositiveInteger(process.env.NOTIFICATION_WORKER_CONCURRENCY, 2)
  })

  notificationWorker.on('failed', (job, error) => {
    if (job && (error instanceof UnrecoverableError || job.attemptsMade >= (job.opts.attempts || 1))) {
      void cleanupFailedBulkStudentImportUpload(job)
    }

    logger.error('Notification job failed', {
      jobId: job?.id,
      jobName: job?.name,
      requestId: job?.data?.requestId || null,
      message: error.message,
      stack: error.stack
    })
    captureException(error, {
      tags: {
        jobId: job?.id,
        jobName: job?.name,
        requestId: job?.data?.requestId || null
      }
    })
  })

  notificationWorker.on('completed', (job) => {
    if (job.name === BULK_STUDENT_IMPORT_JOB) {
      const { cleanupStudentImportUpload } = require('../services/bulkImport.service')
      void cleanupStudentImportUpload(job.data.file)
    }
  })

  notificationWorker.on('error', (error) => {
    logger.error('Notification worker error', {
      message: error.message,
      stack: error.stack
    })
    captureException(error, { tags: { worker: NOTIFICATION_QUEUE_NAME } })
  })

  startAuthEmailWorker(connection)

  return notificationWorker
}

/**
 * Sends password-reset emails on capacity no import job can take.
 * @param {NonNullable<ReturnType<typeof getNotificationQueueConnection>>} connection
 */
const startAuthEmailWorker = (connection) => {
  if (authEmailWorker) {
    return authEmailWorker
  }

  authEmailWorker = new Worker(AUTH_EMAIL_QUEUE_NAME, processNotificationJob, {
    connection,
    concurrency: parsePositiveInteger(process.env.AUTH_EMAIL_WORKER_CONCURRENCY, 2)
  })

  authEmailWorker.on('failed', (job, error) => {
    logger.error('Auth email job failed', {
      jobId: job?.id,
      jobName: job?.name,
      requestId: job?.data?.requestId || null,
      message: error.message
    })
    captureException(error, { tags: { jobId: job?.id, jobName: job?.name } })
  })

  authEmailWorker.on('error', (error) => {
    logger.error('Auth email worker error', { message: error.message, stack: error.stack })
    captureException(error, { tags: { worker: AUTH_EMAIL_QUEUE_NAME } })
  })

  return authEmailWorker
}

const closeNotificationWorker = async () => {
  const workers = [notificationWorker, authEmailWorker].filter((worker) => worker !== null)
  notificationWorker = null
  authEmailWorker = null
  await Promise.all(workers.map((worker) => worker.close()))
}

module.exports = {
  createNotificationRecords,
  processNotificationJob,
  deliverPushNotifications,
  cleanupFailedBulkStudentImportUpload,
  startNotificationWorker,
  closeNotificationWorker
}
