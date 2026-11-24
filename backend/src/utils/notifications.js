const prisma = require('./prisma')
const { emitNotificationCreated } = require('./realtime')
const logger = require('./logger')
const { errorInfo } = require('./errorInfo')
const {
  CREATE_NOTIFICATIONS_JOB,
  notificationQueue
} = require('../jobs/notificationQueue')

/** @param {string[]} userIds */
const uniqueUserIds = (userIds = []) => [...new Set(userIds.filter(Boolean))]

/**
 * Sends the device push for notifications created outside the queue worker,
 * through the same delivery path the worker uses. A push failure never fails
 * the notification itself.
 * @param {import('@prisma/client').Notification[]} notifications
 */
const dispatchPushNotifications = async (notifications) => {
  if (!notifications.length) return
  try {
    // Required lazily: the worker module requires this one.
    const { deliverPushNotifications } = require('../jobs/notificationWorker')
    await deliverPushNotifications(notifications)
  } catch (error) {
    logger.warn('Push delivery failed for a directly created notification', { message: errorInfo(error).message })
  }
}

/**
 * @typedef {object} NotificationInput
 * @property {string} userId
 * @property {import('@prisma/client').NotificationType} type
 * @property {string} title
 * @property {string} message
 * @property {string | null} [link]
 * @property {import('@prisma/client').Prisma.InputJsonObject | null} [metadata]
 * @property {string | null} [dedupeKey]
 */
/** @param {NotificationInput} options */
const insertNotificationRecord = async ({
  userId,
  type,
  title,
  message,
  link = null,
  metadata = null,
  dedupeKey = null
}) => {
  const safeLink = link && String(link).startsWith('/') ? String(link) : null

  return prisma.notification.create({
    data: {
      userId,
      type,
      title,
      message,
      link: safeLink,
      metadata: metadata ?? undefined,
      dedupeKey
    }
  }).catch((error) => {
    if (error?.code === 'P2002' && dedupeKey) {
      return null
    }

    throw error
  })
}

/** @param {NotificationInput} options */
const createNotification = async ({
  userId,
  type,
  title,
  message,
  link = null,
  metadata = null,
  dedupeKey = null
}) => {
  if (!userId) {
    return null
  }

  const safeLink = link && String(link).startsWith('/') ? String(link) : null

  return insertNotificationRecord({
    userId,
    type,
    title,
    message,
    link: safeLink,
    metadata,
    dedupeKey
  }).then(async (notification) => {
    if (notification) {
      emitNotificationCreated(userId, notification)
      await dispatchPushNotifications([notification])
    }

    return notification
  })
}

/** @param {Omit<NotificationInput, 'userId' | 'dedupeKey'> & { userIds: string[], dedupeKeyFactory?: ((userId: string) => string) | null, requestId?: string | null }} options */
const createNotifications = async ({
  userIds,
  type,
  title,
  message,
  link = null,
  metadata = null,
  dedupeKeyFactory = null,
  requestId = null
}) => {
  const recipients = uniqueUserIds(userIds)

  if (!recipients.length) {
    return { count: 0 }
  }

  const safeLink = link && String(link).startsWith('/') ? String(link) : null

  const notifications = recipients.map((userId) => ({
    userId,
    type,
    title,
    message,
    link: safeLink,
    metadata,
    dedupeKey: typeof dedupeKeyFactory === 'function' ? dedupeKeyFactory(userId) : null
  }))

  const job = await notificationQueue.add(CREATE_NOTIFICATIONS_JOB, {
    notifications,
    requestId
  })

  if (!job) {
    const createdNotifications = (await Promise.all(
      notifications.map((notification) => insertNotificationRecord(notification))
    )).filter(notification => notification !== null)

    createdNotifications.forEach((notification) => {
      emitNotificationCreated(notification.userId, notification)
    })
    await dispatchPushNotifications(createdNotifications)

    return {
      count: createdNotifications.length,
      queued: false,
      jobId: null
    }
  }

  return {
    count: recipients.length,
    queued: Boolean(job),
    jobId: job?.id || null
  }
}

module.exports = {
  createNotification,
  createNotifications
}
