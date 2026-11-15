const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const { createRequire } = require('node:module')

const loadUploadMiddleware = (records) => {
  const file = path.resolve(__dirname, '../src/middleware/upload.middleware.js')
  const localRequire = createRequire(file)
  const deleted = []
  const mocks = {
    '../utils/prisma': {
      uploadedFile: {
        findUnique: async ({ where }) => records[where.fileName] || null,
        deleteMany: async ({ where }) => { deleted.push(`row:${where.fileName}`) }
      }
    },
    '../utils/fileStorage': {
      ...require('../src/utils/fileStorage'),
      deleteFile: async (fileName) => { deleted.push(`object:${fileName}`) }
    }
  }
  const previous = {}
  for (const [request, exports] of Object.entries(mocks)) {
    const id = localRequire.resolve(request)
    previous[id] = require.cache[id]
    require.cache[id] = { id, filename: id, loaded: true, exports }
  }
  delete require.cache[file]
  try {
    return { ...require(file), deleted }
  } finally {
    delete require.cache[file]
    for (const [id, entry] of Object.entries(previous)) {
      if (entry) require.cache[id] = entry
      else delete require.cache[id]
    }
  }
}

const finishWith = async (discard, statusCode, fileName) => {
  const res = new EventEmitter()
  res.statusCode = statusCode
  discard({ file: { filename: fileName, url: `/api/v1/uploads/${fileName}` } }, res)
  res.emit('finish')
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
}

test('a rejected request removes its unclaimed upload', async () => {
  const { discardUploadIfRequestFails, deleted } = loadUploadMiddleware({ 'a.pdf': { entityType: null, entityId: null } })
  await finishWith(discardUploadIfRequestFails, 403, 'a.pdf')

  assert.deepEqual(deleted.sort(), ['object:a.pdf', 'row:a.pdf'])
})

test('successful or already-claimed uploads are kept', async () => {
  const { discardUploadIfRequestFails, deleted } = loadUploadMiddleware({ 'b.pdf': { entityType: 'SUBMISSION', entityId: 's1' } })
  await finishWith(discardUploadIfRequestFails, 201, 'a.pdf')
  await finishWith(discardUploadIfRequestFails, 400, 'b.pdf')

  assert.deepEqual(deleted, [])
})
