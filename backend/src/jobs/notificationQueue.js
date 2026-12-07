const { Queue } = require('bullmq')
const { isRedisConfigured } = require('../utils/redis')
const logger = require('../utils/logger')

const NOTIFICATION_QUEUE_NAME = 'notifications'
// Password-reset emails have a queue and worker of their own: an import job
// holds a notification worker while it paces its welcome emails, and a reset
// link must not wait behind it.
const AUTH_EMAIL_QUEUE_NAME = 'auth-emails'
const CREATE_NOTIFICATIONS_JOB = 'create-notifications'
const NOTICE_POSTED_JOB = 'notice-posted'
const PASSWORD_RESET_EMAIL_JOB = 'password-reset-email'
const BULK_STUDENT_IMPORT_JOB = 'bulk-student-import'
const ROUTINE_NOTIFICATION_JOB = 'routine-notification'

/** @type {Map<string, Queue>} */
const queues = new Map()
let redisWarningShown = false

const getRedisUrl = () => String(process.env.REDIS_URL || '').trim()

const normalizeQueueOptions = (/** @type {import("bullmq").JobsOptions} */ options = {}) => {
  if (typeof options.jobId !== 'string' || !options.jobId.includes(':')) {
    return options
  }

  return {
    ...options,
    jobId: options.jobId.replaceAll(':', '-')
  }
}

const getNotificationQueueConnection = () => {
  if (!isRedisConfigured()) {
    if (!redisWarningShown) {
      redisWarningShown = true
      logger.warn('REDIS_URL not set - notification jobs are not queued')
    }

    return null
  }

  return {
    url: getRedisUrl()
  }
}

const getQueue = (/** @type {string} */ name) => {
  const connection = getNotificationQueueConnection()
  if (!connection) {
    return null
  }

  let queue = queues.get(name)
  if (!queue) {
    queue = new Queue(name, {
      connection,
      defaultJobOptions: {
        attempts: 3,
        backoff: {
          type: 'exponential',
          delay: 5_000
        },
        removeOnComplete: 1_000,
        removeOnFail: 5_000
      }
    })
    queues.set(name, queue)
  }

  return queue
}

const createQueueClient = (/** @type {string} */ name) => ({
  add: async (/** @type {string} */ jobName, /** @type {unknown} */ payload, /** @type {import("bullmq").JobsOptions} */ options = {}) => {
    const activeQueue = getQueue(name)
    if (!activeQueue) {
      return null
    }

    return activeQueue.add(jobName, payload, normalizeQueueOptions(options))
  },
  getJob: async (/** @type {string} */ jobId) => {
    const activeQueue = getQueue(name)
    if (!activeQueue) {
      return null
    }

    return activeQueue.getJob(jobId)
  },
  close: async () => {
    const queue = queues.get(name)
    if (!queue) {
      return
    }

    queues.delete(name)
    await queue.close()
  }
})

const notificationQueue = createQueueClient(NOTIFICATION_QUEUE_NAME)
const authEmailQueue = createQueueClient(AUTH_EMAIL_QUEUE_NAME)

module.exports = {
  NOTIFICATION_QUEUE_NAME,
  AUTH_EMAIL_QUEUE_NAME,
  CREATE_NOTIFICATIONS_JOB,
  NOTICE_POSTED_JOB,
  PASSWORD_RESET_EMAIL_JOB,
  BULK_STUDENT_IMPORT_JOB,
  ROUTINE_NOTIFICATION_JOB,
  getNotificationQueueConnection,
  normalizeQueueOptions,
  notificationQueue,
  authEmailQueue
}
