const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { createRequire } = require('node:module')

const resolveFromTest = (...segments) => path.resolve(__dirname, '..', ...segments)

const loadWithMocks = (targetPath, mocks) => {
  const modulePath = path.resolve(targetPath)
  const localRequire = createRequire(modulePath)
  const sourceRoot = resolveFromTest('src')
  const previousCacheKeys = new Set(Object.keys(require.cache))
  const touched = []

  for (const [request, mockExports] of Object.entries(mocks)) {
    const resolved = localRequire.resolve(request)
    touched.push({
      resolved,
      previous: require.cache[resolved]
    })
    require.cache[resolved] = {
      id: resolved,
      filename: resolved,
      loaded: true,
      exports: mockExports
    }
  }

  delete require.cache[modulePath]

  try {
    return require(modulePath)
  } finally {
    for (const cachedPath of Object.keys(require.cache)) {
      if (!previousCacheKeys.has(cachedPath) && cachedPath.startsWith(sourceRoot)) {
        delete require.cache[cachedPath]
      }
    }

    touched.forEach(({ resolved, previous }) => {
      if (previous) {
        require.cache[resolved] = previous
      } else {
        delete require.cache[resolved]
      }
    })
  }
}

test('notification worker sends FCM pushes and removes stale device tokens', async () => {
  const emitted = []
  const pushCalls = []
  const deleteCalls = []
  const notifications = [
    {
      id: 'notification-1',
      userId: 'user-1',
      type: 'NOTICE_POSTED',
      title: 'Exam Routine',
      message: 'The exam routine has been posted.',
      link: '/student/notices',
      metadata: { noticeId: 'notice-1', noticeRevision: 'rev-1' },
      dedupeKey: 'notice:notice-1:user-1'
    }
  ]

  const { createNotificationRecords } = loadWithMocks(resolveFromTest('src', 'jobs', 'notificationWorker.js'), {
    '../utils/noticeNotifications': {
      createNoticeNotifications: async () => ({ count: 0 }),
      getNoticeIds: () => [],
      keepCurrentNoticeRecords: async (records) => records
    },
    '../utils/prisma': {
      notification: {
        createManyAndReturn: async () => notifications
      },
      deviceToken: {
        findMany: async () => ([
          { userId: 'user-1', token: 'token-ok', platform: 'ANDROID', provider: 'FCM' },
          // An iOS device on the current app registers an FCM token.
          { userId: 'user-1', token: 'token-stale', platform: 'IOS', provider: 'FCM' },
          // An APNs token from an older iOS app: FCM cannot deliver to it.
          { userId: 'user-1', token: 'apns-token', platform: 'IOS', provider: 'APNS' }
        ]),
        deleteMany: async (payload) => {
          deleteCalls.push(payload)
          return { count: payload.where.token.in.length }
        }
      }
    },
    '../utils/logger': {
      info: () => {},
      error: () => {}
    },
    '../utils/mailer': {
      sendMail: async () => {}
    },
    '../utils/fcm': {
      sendPushNotification: async (tokens, title, body, data) => {
        pushCalls.push({ tokens, title, body, data })
        return [
          { token: 'token-ok', success: true, stale: false },
          { token: 'token-stale', success: false, stale: true, errorCode: 'NotRegistered' }
        ]
      }
    },
    '../utils/realtime': {
      emitNotificationCreated: (userId, notification) => {
        emitted.push({ userId, notification })
      }
    },
    './notificationQueue': {
      NOTIFICATION_QUEUE_NAME: 'notifications',
      CREATE_NOTIFICATIONS_JOB: 'create-notifications',
      NOTICE_POSTED_JOB: 'notice-posted',
      PASSWORD_RESET_EMAIL_JOB: 'password-reset-email',
      BULK_STUDENT_IMPORT_JOB: 'bulk-student-import',
      getNotificationQueueConnection: () => null
    },
    bullmq: {
      Worker: class MockWorker {}
    }
  })

  const result = await createNotificationRecords(notifications, 'request-123')

  assert.equal(result.count, 1)
  assert.equal(emitted.length, 1)
  assert.equal(emitted[0].userId, 'user-1')
  assert.equal(pushCalls.length, 1)
  assert.deepEqual(pushCalls[0].tokens, ['token-ok', 'token-stale'])
  // The phone may show the push to whoever is signed in, so it carries no content.
  assert.equal(pushCalls[0].title, 'TriLearn')
  assert.equal(pushCalls[0].body, 'You have a new update. Open TriLearn to see it.')
  assert.doesNotMatch(JSON.stringify(pushCalls[0]), /Exam Routine|exam routine has been posted|notice-1/)
  assert.deepEqual(pushCalls[0].data, {
    notificationId: 'notification-1',
    recipientId: 'user-1',
    type: 'NOTICE_POSTED',
    link: '/student/notices'
  })
  assert.equal(deleteCalls.length, 1)
  assert.deepEqual(deleteCalls[0].where.token.in, ['token-stale'])
})

test('notification worker keeps in-app delivery when FCM push fails', async () => {
  const emitted = []
  const loggedErrors = []
  const notifications = [
    {
      id: 'notification-2',
      userId: 'user-2',
      type: 'ANNOUNCEMENT',
      title: 'Class moved',
      message: 'Class moved to room 302.',
      link: '/student/notices',
      metadata: null,
      dedupeKey: 'announcement:user-2'
    }
  ]

  const { createNotificationRecords } = loadWithMocks(resolveFromTest('src', 'jobs', 'notificationWorker.js'), {
    '../utils/prisma': {
      notification: {
        createManyAndReturn: async () => notifications
      },
      deviceToken: {
        findMany: async () => ([
          { userId: 'user-2', token: 'token-fail', platform: 'ANDROID' }
        ]),
        deleteMany: async () => {
          throw new Error('deleteMany should not run')
        }
      }
    },
    '../utils/logger': {
      info: () => {},
      error: (message, meta) => {
        loggedErrors.push({ message, meta })
      }
    },
    '../utils/mailer': {
      sendMail: async () => {}
    },
    '../utils/fcm': {
      sendPushNotification: async () => {
        throw new Error('FCM unavailable')
      }
    },
    '../utils/realtime': {
      emitNotificationCreated: (userId, notification) => {
        emitted.push({ userId, notification })
      }
    },
    './notificationQueue': {
      NOTIFICATION_QUEUE_NAME: 'notifications',
      CREATE_NOTIFICATIONS_JOB: 'create-notifications',
      NOTICE_POSTED_JOB: 'notice-posted',
      PASSWORD_RESET_EMAIL_JOB: 'password-reset-email',
      BULK_STUDENT_IMPORT_JOB: 'bulk-student-import',
      getNotificationQueueConnection: () => null
    },
    bullmq: {
      Worker: class MockWorker {}
    }
  })

  const result = await createNotificationRecords(notifications, 'request-123')

  assert.equal(result.count, 1)
  assert.equal(emitted.length, 1)
  assert.equal(emitted[0].userId, 'user-2')
  assert.equal(loggedErrors.length, 1)
  assert.equal(loggedErrors[0].message, 'FCM push delivery failed without failing notification job')
  assert.equal(loggedErrors[0].meta.requestId, 'request-123')
})

test('notification worker announces only rows this call inserted', async () => {
  const emitted = []
  const pushCalls = []
  const inserted = []
  const { createNotificationRecords } = loadWithMocks(resolveFromTest('src', 'jobs', 'notificationWorker.js'), {
    '../utils/prisma': {
      notification: {
        createManyAndReturn: async ({ data, skipDuplicates }) => {
          assert.equal(skipDuplicates, true)
          // The keyed row already exists from an earlier attempt of this job.
          return data.filter((record) => !record.dedupeKey).map((record, index) => {
            const row = { id: `new-${index}`, ...record }
            inserted.push(row)
            return row
          })
        }
      },
      deviceToken: {
        findMany: async () => ([{ userId: 'user-3', token: 'token-3', platform: 'ANDROID', provider: 'FCM' }]),
        deleteMany: async () => ({ count: 0 })
      }
    },
    '../utils/logger': { info: () => {}, error: () => {} },
    '../utils/mailer': { sendMail: async () => {} },
    '../utils/fcm': {
      sendPushNotification: async (tokens, title, body, data) => {
        pushCalls.push(data)
        return [{ token: 'token-3', success: true, stale: false }]
      }
    },
    '../utils/realtime': {
      emitNotificationCreated: (userId, notification) => { emitted.push(notification.id) }
    },
    './notificationQueue': {
      NOTIFICATION_QUEUE_NAME: 'notifications',
      CREATE_NOTIFICATIONS_JOB: 'create-notifications',
      NOTICE_POSTED_JOB: 'notice-posted',
      PASSWORD_RESET_EMAIL_JOB: 'password-reset-email',
      BULK_STUDENT_IMPORT_JOB: 'bulk-student-import',
      getNotificationQueueConnection: () => null
    },
    bullmq: { Worker: class MockWorker {} }
  })

  const result = await createNotificationRecords([
    { userId: 'user-3', type: 'ANNOUNCEMENT', title: 'Already sent', message: 'x', dedupeKey: 'announcement:user-3' },
    { userId: 'user-3', type: 'ANNOUNCEMENT', title: 'No key', message: 'y' }
  ], 'request-456')

  assert.equal(result.count, 1)
  assert.equal(inserted.length, 1)
  assert.deepEqual(emitted, ['new-0'])
  assert.equal(pushCalls.length, 1)
  assert.equal(pushCalls[0].notificationId, 'new-0')
})

test('notification worker cleans up failed bulk import uploads', async () => {
  const deletedFiles = []
  const deletedRecords = []
  const { cleanupFailedBulkStudentImportUpload } = loadWithMocks(resolveFromTest('src', 'jobs', 'notificationWorker.js'), {
    '../utils/prisma': {
      uploadedFile: {
        deleteMany: async (payload) => {
          deletedRecords.push(payload)
          return { count: 1 }
        }
      }
    },
    '../utils/logger': {
      info: () => {},
      warn: () => {},
      error: () => {}
    },
    '../utils/mailer': {
      sendMail: async () => {}
    },
    '../utils/fcm': {
      sendPushNotification: async () => []
    },
    '../utils/fileStorage': {
      deleteFile: async (filePath) => {
        deletedFiles.push(filePath)
      }
    },
    '../utils/realtime': {
      emitNotificationCreated: () => {}
    },
    './notificationQueue': {
      NOTIFICATION_QUEUE_NAME: 'notifications',
      CREATE_NOTIFICATIONS_JOB: 'create-notifications',
      NOTICE_POSTED_JOB: 'notice-posted',
      PASSWORD_RESET_EMAIL_JOB: 'password-reset-email',
      BULK_STUDENT_IMPORT_JOB: 'bulk-student-import',
      ROUTINE_NOTIFICATION_JOB: 'routine-notification',
      getNotificationQueueConnection: () => null
    },
    bullmq: {
      Worker: class MockWorker {}
    }
  })

  await cleanupFailedBulkStudentImportUpload({
    id: 'job-1',
    name: 'bulk-student-import',
    data: {
      file: {
        path: 'https://storage.example/imports/students.xlsx',
        filename: 'students.xlsx'
      }
    }
  })

  assert.deepEqual(deletedFiles, ['https://storage.example/imports/students.xlsx'])
  assert.deepEqual(deletedRecords, [{ where: { fileName: 'students.xlsx' } }])
})

test('worker preserves retry input and cleans up on exhausted or unrecoverable failure', async () => {
  const { EventEmitter } = require('node:events')
  const { UnrecoverableError } = require('bullmq')
  const deleted = []
  const { startNotificationWorker } = loadWithMocks(resolveFromTest('src', 'jobs', 'notificationWorker.js'), {
    '../utils/prisma': { uploadedFile: { deleteMany: async () => ({ count: 1 }) } },
    '../utils/logger': { info() {}, warn() {}, error() {} },
    '../utils/monitoring': { captureException() {} },
    '../utils/mailer': { sendMail: async () => {} },
    '../utils/fcm': { sendPushNotification: async () => [] },
    '../utils/fileStorage': { deleteFile: async file => deleted.push(file) },
    '../utils/realtime': { emitNotificationCreated() {} },
    './notificationQueue': { NOTIFICATION_QUEUE_NAME: 'notifications', BULK_STUDENT_IMPORT_JOB: 'bulk-student-import', getNotificationQueueConnection: () => ({}) },
    bullmq: { Worker: class extends EventEmitter {}, UnrecoverableError }
  })
  const worker = startNotificationWorker()
  const job = { name: 'bulk-student-import', opts: { attempts: 3 }, attemptsMade: 1, data: { file: { path: '/uploads/retry.csv', filename: 'retry.csv' } } }
  worker.emit('failed', job, new Error('transient'))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(deleted, [])
  worker.emit('failed', { ...job, attemptsMade: 3 }, new Error('exhausted'))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(deleted, ['/uploads/retry.csv'])
  worker.emit('failed', job, new UnrecoverableError('invalid input'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(deleted.length, 2)
})

test('password-reset emails get a worker of their own, apart from import jobs', async () => {
  const { EventEmitter } = require('node:events')
  /** @type {Array<{ name: string, options: any }>} */
  const workers = []
  const { startNotificationWorker, closeNotificationWorker } = loadWithMocks(resolveFromTest('src', 'jobs', 'notificationWorker.js'), {
    '../utils/prisma': {},
    '../utils/logger': { info() {}, warn() {}, error() {} },
    '../utils/monitoring': { captureException() {} },
    '../utils/mailer': { sendMail: async () => {} },
    '../utils/fcm': { sendPushNotification: async () => [] },
    '../utils/fileStorage': { deleteFile: async () => {} },
    '../utils/realtime': { emitNotificationCreated() {} },
    './notificationQueue': { NOTIFICATION_QUEUE_NAME: 'notifications', AUTH_EMAIL_QUEUE_NAME: 'auth-emails', getNotificationQueueConnection: () => ({}) },
    bullmq: {
      Worker: class extends EventEmitter {
        constructor (/** @type {string} */ name, /** @type {unknown} */ _processor, /** @type {any} */ options) {
          super()
          workers.push({ name, options })
        }

        async close () {}
      }
    }
  })
  startNotificationWorker()
  assert.deepEqual(workers.map(worker => worker.name), ['notifications', 'auth-emails'])
  assert.ok(workers[1].options.concurrency >= 1)
  await closeNotificationWorker()
})

test('a queued notice notification uses the current notice, or nothing once it is deleted', async () => {
  const notified = []
  let stored = { id: 'notice-1', title: 'Corrected', content: 'Corrected text', audience: 'STUDENTS', targetDepartment: 'CS' }
  const { processNotificationJob } = loadWithMocks(resolveFromTest('src', 'jobs', 'notificationWorker.js'), {
    '../utils/prisma': { notice: { findUnique: async () => stored } },
    '../utils/noticeNotifications': {
      createNoticeNotifications: async ({ notice }) => { notified.push(notice); return { count: 1 } }
    },
    '../utils/logger': { info: () => {}, error: () => {} },
    '../utils/mailer': { sendMail: async () => {} },
    './notificationQueue': {
      NOTIFICATION_QUEUE_NAME: 'notifications',
      CREATE_NOTIFICATIONS_JOB: 'create-notifications',
      NOTICE_POSTED_JOB: 'notice-posted',
      PASSWORD_RESET_EMAIL_JOB: 'password-reset-email',
      BULK_STUDENT_IMPORT_JOB: 'bulk-student-import',
      getNotificationQueueConnection: () => null
    },
    bullmq: { Worker: class MockWorker {} }
  })

  const queued = { id: 'notice-1', title: 'Original', content: 'Original text', audience: 'ALL', targetDepartment: null }
  await processNotificationJob({ name: 'notice-posted', data: { notice: queued } })
  assert.equal(notified.length, 1)
  assert.equal(notified[0].content, 'Corrected text')
  assert.equal(notified[0].audience, 'STUDENTS')

  stored = null
  const result = await processNotificationJob({ name: 'notice-posted', data: { notice: queued } })
  assert.equal(notified.length, 1)
  assert.equal(result.count, 0)
})

test('a queued notice notification is dropped if the notice changed or the recipient left its audience', async () => {
  const { getNoticeRevision, keepCurrentNoticeRecords } = loadWithMocks(resolveFromTest('src', 'utils', 'noticeNotifications.js'), {
    './prisma': {
      notice: { findUnique: async ({ where }) => notices[where.id] || null },
      user: { findMany: async ({ where }) => where.AND[1].id.in.filter((id) => id !== 'moved-away').map((id) => ({ id })) }
    },
    './notifications': { createNotifications: async () => ({ count: 0 }) }
  })
  const original = { id: 'n1', title: 'Exam', content: 'Original text', audience: 'ALL', targetDepartment: null, targetSemester: null }
  const notices = { n1: original }
  const revision = getNoticeRevision(original)
  const record = (userId, noticeId = 'n1', rev = revision) => ({ userId, metadata: { noticeId, noticeRevision: rev } })
  const other = { userId: 'u9', metadata: { assignmentId: 'a1' } }

  // Unchanged notice: eligible recipients are kept, a recipient no longer in
  // the audience is dropped, and unrelated notifications pass through.
  let kept = await keepCurrentNoticeRecords([record('u1'), record('moved-away'), other])
  assert.deepEqual(kept.map((r) => r.userId), ['u1', 'u9'])

  // Edited between the two jobs: the old text is not stored.
  notices.n1 = { ...original, content: 'Corrected text', audience: 'STUDENTS' }
  kept = await keepCurrentNoticeRecords([record('u1'), other])
  assert.deepEqual(kept.map((r) => r.userId), ['u9'])

  // Deleted between the two jobs.
  delete notices.n1
  kept = await keepCurrentNoticeRecords([record('u1')])
  assert.equal(kept.length, 0)
})

test('queued notice notifications are checked and inserted in one transaction that holds the notice', async () => {
  const steps = []
  const record = { userId: 'u1', type: 'NOTICE_POSTED', title: 'Exam', message: 'Text', metadata: { noticeId: 'n1', noticeRevision: 'r1' }, dedupeKey: 'notice:n1:u1' }
  const tx = {
    $queryRaw: async (strings, ...values) => { steps.push(['lock', strings.join('?'), values]); return [] },
    notice: { findUnique: async () => { steps.push(['check']); return { id: 'n1', title: 'Exam', content: 'Text', audience: 'ALL', targetDepartment: null, targetSemester: null } } },
    user: { findMany: async () => [{ id: 'u1' }] },
    notification: { createManyAndReturn: async ({ data }) => { steps.push(['insert']); return data.map((row, index) => ({ id: `created-${index}`, ...row })) } }
  }
  const prismaMock = {
    $transaction: async (fn) => { steps.push(['begin']); const result = await fn(tx); steps.push(['commit']); return result },
    notification: { createManyAndReturn: async () => { throw new Error('a notice notification must not be inserted outside the transaction') } },
    deviceToken: { findMany: async () => [], deleteMany: async () => ({ count: 0 }) }
  }
  const noticeNotifications = loadWithMocks(resolveFromTest('src', 'utils', 'noticeNotifications.js'), {
    './prisma': prismaMock,
    './notifications': { createNotifications: async () => ({ count: 0 }) }
  })
  const revision = noticeNotifications.getNoticeRevision({ title: 'Exam', content: 'Text', audience: 'ALL' })
  record.metadata.noticeRevision = revision

  const { createNotificationRecords } = loadWithMocks(resolveFromTest('src', 'jobs', 'notificationWorker.js'), {
    '../utils/noticeNotifications': noticeNotifications,
    '../utils/prisma': prismaMock,
    '../utils/realtime': { emitNotificationCreated: () => {} }
  })

  const result = await createNotificationRecords([record])
  assert.equal(result.count, 1)
  assert.deepEqual(steps.map(([step]) => step), ['begin', 'lock', 'lock', 'lock', 'lock', 'lock', 'lock', 'check', 'insert', 'commit'])
  const locks = steps.filter(([step]) => step === 'lock').map(([, sql]) => sql)
  locks.forEach((sql) => assert.match(sql, /FOR SHARE/))
  // The notice and every table its recipients' eligibility is read from are
  // held, so neither the notice nor a recipient can change before the insert.
  for (const table of ['"Notice"', '"User"', '"Student"', '"Coordinator"', '"Instructor"', '"InstructorDepartmentMembership"']) {
    assert.ok(locks.some((sql) => sql.includes(`FROM ${table}`)), `expected a lock on ${table}`)
  }
})
