const test = require('node:test')
const assert = require('node:assert/strict')

const { runPasswordCheck, getPasswordChecksInFlight } = require('../src/utils/passwordCheckBudget')

test('password checks past the concurrency cap are refused without running', async (t) => {
  const previous = process.env.LOGIN_MAX_CONCURRENT_PASSWORD_CHECKS
  process.env.LOGIN_MAX_CONCURRENT_PASSWORD_CHECKS = '2'
  t.after(() => {
    if (previous === undefined) delete process.env.LOGIN_MAX_CONCURRENT_PASSWORD_CHECKS
    else process.env.LOGIN_MAX_CONCURRENT_PASSWORD_CHECKS = previous
  })

  /** @type {Array<() => void>} */
  const releases = []
  const slow = () => new Promise((resolve) => { releases.push(() => resolve(true)) })
  const first = runPasswordCheck(slow)
  const second = runPasswordCheck(slow)
  assert.equal(getPasswordChecksInFlight(), 2)

  let ran = false
  const third = await runPasswordCheck(async () => { ran = true; return true })
  assert.deepEqual(third, { busy: true })
  assert.equal(ran, false)

  releases.forEach((release) => release())
  assert.deepEqual(await first, { busy: false, value: true })
  assert.deepEqual(await second, { busy: false, value: true })
  assert.equal(getPasswordChecksInFlight(), 0)

  assert.deepEqual(await runPasswordCheck(async () => false), { busy: false, value: false })
})

test('a failing password check releases its slot', async () => {
  await assert.rejects(runPasswordCheck(async () => { throw new Error('boom') }), /boom/)
  assert.equal(getPasswordChecksInFlight(), 0)
})
