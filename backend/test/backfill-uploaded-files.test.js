const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

const loadBackfill = (uploadedFiles) => {
  const prismaId = require.resolve('../src/utils/prisma')
  const scriptId = path.resolve(__dirname, '../scripts/backfillUploadedFiles.js')
  const previous = require.cache[prismaId]
  const updates = []
  require.cache[prismaId] = {
    id: prismaId,
    filename: prismaId,
    loaded: true,
    exports: {
      uploadedFile: {
        findUnique: async ({ where }) => uploadedFiles[where.fileName] || null,
        update: async (args) => { updates.push(args); return args },
        create: async (args) => { updates.push({ create: args }); return args }
      }
    }
  }
  delete require.cache[scriptId]
  try {
    return { ...require(scriptId), updates }
  } finally {
    delete require.cache[scriptId]
    if (previous) require.cache[prismaId] = previous
    else delete require.cache[prismaId]
  }
}

const materialSource = (rows) => ({
  entityType: 'STUDY_MATERIAL',
  label: 'StudyMaterial.fileUrl',
  page: async (cursor) => (cursor ? [] : rows),
  getUrl: (row) => row.fileUrl,
  getEntityId: (row) => row.id,
  getOwnerId: () => 'owner'
})

test('backfill never moves an upload that already belongs to another record', async () => {
  const { backfillSource, updates } = loadBackfill({
    'uuid-private.pdf': { id: 'f1', entityType: 'SUBMISSION', entityId: 'submission-1' }
  })
  const stats = await backfillSource(materialSource([{ id: 'material-1', fileUrl: '/api/v1/uploads/uuid-private.pdf' }]))

  assert.equal(stats.conflicts, 1)
  assert.deepEqual(updates, [])
})

test('backfill ignores external links that share an upload file name', async () => {
  const { backfillSource, updates } = loadBackfill({
    'uuid-private.pdf': { id: 'f1', entityType: null, entityId: null }
  })
  const stats = await backfillSource(materialSource([{ id: 'material-1', fileUrl: 'https://evil.example/x/uuid-private.pdf' }]))

  assert.equal(stats.skipped, 1)
  assert.deepEqual(updates, [])
})

test('backfill still stamps unowned uploads referenced by app URLs', async () => {
  const { backfillSource, updates } = loadBackfill({
    'uuid-legacy.pdf': { id: 'f1', entityType: null, entityId: null }
  })
  const stats = await backfillSource(materialSource([{ id: 'material-1', fileUrl: '/api/v1/uploads/uuid-legacy.pdf' }]))

  assert.equal(stats.stamped, 1)
  assert.deepEqual(updates[0].data, { entityType: 'STUDY_MATERIAL', entityId: 'material-1' })
})
