const test = require('node:test')
const assert = require('node:assert/strict')
const { attachActorProfiles } = require('../src/middleware/profile.middleware')

const run = async (user) => {
  const req = { user }
  const res = {
    statusCode: 200,
    body: null,
    status (code) { this.statusCode = code; return this },
    json (body) { this.body = body; return this }
  }
  let nextCalled = false
  await attachActorProfiles(req, res, () => { nextCalled = true })
  return { req, res, nextCalled }
}

test('coordinators without a department are denied instead of becoming unscoped', async () => {
  for (const coordinator of [null, { id: 'c' }, { id: 'c', department: null }, { id: 'c', department: '  ' }]) {
    const { res, nextCalled } = await run({ id: 'u', role: 'COORDINATOR', coordinator })
    assert.equal(nextCalled, false)
    assert.equal(res.statusCode, 403)
  }
})

test('coordinators with a department and other roles pass through', async () => {
  const coordinator = await run({ id: 'u', role: 'COORDINATOR', coordinator: { id: 'c', department: 'CS' } })
  assert.equal(coordinator.nextCalled, true)
  assert.equal(coordinator.req.coordinator.department, 'CS')

  const admin = await run({ id: 'a', role: 'ADMIN' })
  assert.equal(admin.nextCalled, true)
})

test('coordinators cannot suspend or delete an instructor who also teaches in other departments', async () => {
  const path = require('node:path')
  const { createRequire } = require('node:module')
  const { createServiceResponder } = require('../src/utils/serviceResult')
  const file = path.resolve(__dirname, '../src/services/users.service.js')
  const localRequire = createRequire(file)
  const writes = []
  const instructor = (departments) => ({
    id: 'instructor-user',
    role: 'INSTRUCTOR',
    isActive: true,
    email: 'teacher@example.com',
    instructor: {
      department: departments[0],
      departmentMemberships: departments.map((name) => ({ department: { name } }))
    }
  })
  let current = instructor(['CS', 'MATH'])
  const prismaMock = {
    user: {
      findFirst: async () => current,
      updateMany: async (payload) => { writes.push(payload); return { count: 1 } },
      update: async (payload) => { writes.push(payload); return current }
    },
    refreshToken: { updateMany: async () => ({ count: 0 }) },
    $transaction: async (fn) => fn(prismaMock)
  }
  const mocks = {
    '../utils/prisma': prismaMock,
    '../utils/audit': { recordAuditLog: async () => {} }
  }
  const saved = []
  for (const [request, exports] of Object.entries(mocks)) {
    const id = localRequire.resolve(request)
    saved.push([id, require.cache[id]])
    require.cache[id] = { id, filename: id, loaded: true, exports }
  }
  delete require.cache[file]
  let service
  try { service = require(file) } finally {
    delete require.cache[file]
    for (const [id, previous] of saved) { if (previous) require.cache[id] = previous; else delete require.cache[id] }
  }

  const context = { user: { id: 'coord', role: 'COORDINATOR' }, coordinator: { department: 'CS' }, params: { id: 'instructor-user' }, body: {}, query: {} }
  const run = async (fn) => {
    const result = createServiceResponder()
    return (await fn(context, result)) || result.toServiceResult()
  }

  assert.equal((await run(service.toggleUserStatus)).statusCode, 403)
  assert.equal((await run(service.deleteUser)).statusCode, 403)
  assert.equal(writes.length, 0)

  current = instructor(['CS'])
  const allowed = await run(service.toggleUserStatus)
  assert.notEqual(allowed.statusCode, 403)
})
