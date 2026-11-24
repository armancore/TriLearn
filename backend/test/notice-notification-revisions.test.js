const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

const loadNoticeNotifications = (createNotifications) => {
  const file = path.resolve(__dirname, '../src/utils/noticeNotifications.js')
  const mocks = {
    [require.resolve('../src/utils/prisma')]: { user: { findMany: async () => [{ id: 'user-1', role: 'STUDENT' }] } },
    [require.resolve('../src/utils/notifications')]: { createNotifications }
  }
  const previous = new Map()
  for (const [resolved, exports] of Object.entries(mocks)) {
    previous.set(resolved, require.cache[resolved])
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports }
  }
  delete require.cache[file]
  try {
    return require(file)
  } finally {
    delete require.cache[file]
    for (const [resolved, entry] of previous) {
      if (entry) require.cache[resolved] = entry
      else delete require.cache[resolved]
    }
  }
}

test('each notice edit gets its own notification key, and retrying one edit reuses its key', async () => {
  const keys = []
  const { createNoticeNotifications } = loadNoticeNotifications(async ({ userIds, dedupeKeyFactory }) => {
    keys.push(...userIds.map(dedupeKeyFactory))
    return { count: userIds.length }
  })
  const notice = { id: 'notice-1', audience: 'ALL', type: 'GENERAL', postedBy: 'author' }
  const edit = (content) => createNoticeNotifications({
    notice: { ...notice, content },
    title: 'Notice updated: Exams',
    message: content,
    event: 'NOTICE_UPDATED',
    excludeUserId: 'author'
  })

  await edit('First edit')
  await edit('Second edit')
  await edit('Second edit')

  assert.equal(keys.length, 3)
  assert.notEqual(keys[0], keys[1])
  assert.equal(keys[1], keys[2])
  assert.match(keys[0], /^notice:notice_updated:notice-1:[0-9a-f]{16}:user-1$/)
})
