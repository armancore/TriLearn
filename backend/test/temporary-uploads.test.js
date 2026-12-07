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
    './logger': { info: () => {}, warn: () => {}, error: () => {} },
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
  assert.deepEqual(h.deletedRows, [{
    fileName: 'ids-123.xlsx',
    OR: [{ entityType: null }, { entityType: 'STUDENT_IMPORT' }]
  }])
})

test('sweepStaleTemporaryUploads targets every old upload that nothing holds', async () => {
  const h = createHarness([{ fileName: 'old-import.csv', entityType: null, entityId: null }])
  const count = await h.sweepStaleTemporaryUploads({ staleAfterMs: 1000 })

  assert.equal(count, 1)
  assert.deepEqual(h.queries[0].where.OR, [{ entityType: null }, { entityType: 'STUDENT_IMPORT' }])
  assert.equal(h.queries[0].where.mimeType, undefined)
  assert.ok(h.queries[0].where.createdAt.lt instanceof Date)
  assert.deepEqual(h.deletedFiles, ['old-import.csv'])
})

test('sweepStaleTemporaryUploads keeps the input of a queued import and removes a finished one', async () => {
  const h = createHarness([
    { fileName: 'waiting.xlsx', entityType: 'STUDENT_IMPORT', entityId: 'job-waiting' },
    { fileName: 'done.xlsx', entityType: 'STUDENT_IMPORT', entityId: 'job-done' },
    { fileName: 'gone.xlsx', entityType: 'STUDENT_IMPORT', entityId: 'job-gone' }
  ])
  const jobStates = { 'job-waiting': 'waiting', 'job-done': 'completed' }
  // The queue is required when the sweep runs, so it stays mocked for the call.
  const queuePath = require.resolve('../src/jobs/notificationQueue')
  const previous = require.cache[queuePath]
  require.cache[queuePath] = /** @type {any} */ ({
    id: queuePath,
    filename: queuePath,
    loaded: true,
    exports: {
      notificationQueue: {
        getJob: async (/** @type {string} */ id) => (id in jobStates ? { getState: async () => jobStates[/** @type {'job-waiting'} */ (id)] } : null)
      }
    }
  })
  let count
  try {
    count = await h.sweepStaleTemporaryUploads({ staleAfterMs: 1000 })
  } finally {
    if (previous) require.cache[queuePath] = previous
    else delete require.cache[queuePath]
  }

  assert.equal(count, 2)
  assert.deepEqual(h.deletedFiles, ['done.xlsx', 'gone.xlsx'])
})
