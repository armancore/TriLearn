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
