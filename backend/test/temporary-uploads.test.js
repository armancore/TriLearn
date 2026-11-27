const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { createRequire } = require('node:module')

const loadWithMocks = (targetPath, mocks) => {
  const modulePath = path.resolve(targetPath)
  const localRequire = createRequire(modulePath)
  const touched = []
  for (const [request, exports] of Object.entries(mocks)) {
    const resolved = localRequire.resolve(request)
    touched.push({ resolved, previous: require.cache[resolved] })
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports }
  }
  delete require.cache[modulePath]
  try {
    return require(modulePath)
  } finally {
    delete require.cache[modulePath]
    for (const { resolved, previous } of touched) {
      if (previous) require.cache[resolved] = previous
      else delete require.cache[resolved]
    }
  }
}

const createHarness = (rows = []) => {
  const deletedFiles = []
  const deletedRows = []
  const queries = []
  const module = loadWithMocks(path.resolve(__dirname, '..', 'src', 'utils', 'temporaryUploads.js'), {
    './fileStorage': { deleteFile: async (name) => { deletedFiles.push(name) } },
    './logger': { info: () => {}, warn: () => {} },
    './prisma': {
      uploadedFile: {
        findMany: async (query) => { queries.push(query); return rows },
        deleteMany: async ({ where }) => { deletedRows.push(where); return { count: 1 } }
      }
    }
  })
  return { ...module, deletedFiles, deletedRows, queries }
}

test('disposeTemporaryUpload removes the stored object and its unattached registry row', async () => {
  const h = createHarness()
  await h.disposeTemporaryUpload({ path: 'https://bucket.example/ids-123.xlsx', filename: 'ids-123.xlsx' })

  assert.deepEqual(h.deletedFiles, ['ids-123.xlsx'])
  assert.deepEqual(h.deletedRows, [{ fileName: 'ids-123.xlsx', entityType: null }])
})

test('sweepStaleTemporaryUploads only targets old, unattached spreadsheets', async () => {
  const h = createHarness([{ fileName: 'old-import.csv' }])
  const count = await h.sweepStaleTemporaryUploads({ staleAfterMs: 1000 })

  assert.equal(count, 1)
  assert.equal(h.queries[0].where.entityType, null)
  assert.ok(h.queries[0].where.mimeType.in.includes('text/csv'))
  assert.ok(h.queries[0].where.createdAt.lt instanceof Date)
  assert.deepEqual(h.deletedFiles, ['old-import.csv'])
})
