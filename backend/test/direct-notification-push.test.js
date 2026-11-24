const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

const loadNotifications = ({ delivered, queueJob = null }) => {
  const file = path.resolve(__dirname, '../src/utils/notifications.js')
  const record = (data) => ({ id: `n-${data.userId}`, ...data })
  const mocks = {
    [require.resolve('../src/utils/prisma')]: {
      notification: { create: async ({ data }) => record(data) }
    },
    [require.resolve('../src/utils/realtime')]: { emitNotificationCreated: () => {} },
    [require.resolve('../src/jobs/notificationQueue')]: {
      CREATE_NOTIFICATIONS_JOB: 'create-notifications',
      notificationQueue: { add: async () => queueJob }
    },
    [require.resolve('../src/jobs/notificationWorker')]: {
      deliverPushNotifications: async (notifications) => { delivered.push(...notifications) }
    }
  }
  const previous = new Map()
  for (const [resolved, exports] of Object.entries(mocks)) {
    previous.set(resolved, require.cache[resolved])
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports }
  }
  delete require.cache[file]
  const restore = () => {
    delete require.cache[file]
    for (const [resolved, entry] of previous) {
      if (entry) require.cache[resolved] = entry
      else delete require.cache[resolved]
    }
  }
  return { ...require(file), restore }
}

test('a single-recipient notification is sent as a device push', async (t) => {
  const delivered = []
  const { createNotification, restore } = loadNotifications({ delivered })
  t.after(restore)

  await createNotification({ userId: 'student-1', type: 'ABSENCE_TICKET_REVIEWED', title: 'Reviewed', message: 'Approved', dedupeKey: 'k1' })

  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].userId, 'student-1')
})

test('notifications created without the queue are sent as device pushes', async (t) => {
  const delivered = []
  const { createNotifications, restore } = loadNotifications({ delivered, queueJob: null })
  t.after(restore)

  await createNotifications({ userIds: ['a', 'b'], type: 'GENERAL', title: 'T', message: 'M' })

  assert.deepEqual(delivered.map((item) => item.userId), ['a', 'b'])
})
