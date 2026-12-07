const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

const loadCounter = (redisClient = null) => {
  const redisPath = require.resolve(path.resolve(__dirname, '..', 'src', 'utils', 'redis.js'))
  const counterPath = require.resolve(path.resolve(__dirname, '..', 'src', 'utils', 'loginFailures.js'))
  const previous = require.cache[redisPath]
  require.cache[redisPath] = { id: redisPath, filename: redisPath, loaded: true, exports: { getReadyRedisClient: async () => redisClient } }
  delete require.cache[counterPath]
  try {
    return require(counterPath)
  } finally {
    delete require.cache[counterPath]
    if (previous) require.cache[redisPath] = previous
    else delete require.cache[redisPath]
  }
}

test('login failure counter treats emails case-insensitively and resets on success', async () => {
  const { getLoginFailures, recordLoginFailure, clearLoginFailures } = loadCounter()
  const options = { windowMs: 60_000, lockAt: 3 }

  assert.equal((await getLoginFailures('nobody@example.com')).count, 0)
  await recordLoginFailure('Nobody@Example.com', options)
  const second = await recordLoginFailure('nobody@example.com', options)
  assert.equal(second.count, 2)
  assert.ok(second.retryAfterSeconds > 0)

  await clearLoginFailures('nobody@example.com')
  assert.equal((await getLoginFailures('nobody@example.com')).count, 0)
})

test('the Redis counter increments and sets its expiry in one atomic script', async () => {
  const commands = []
  const redis = {
    sendCommand: async (args) => {
      commands.push(args)
      return args[1].includes("'INCR'") ? [1, 900000] : [1, 900000]
    },
    incr: async () => { throw new Error('separate INCR must not be used') },
    pExpire: async () => { throw new Error('separate PEXPIRE must not be used') }
  }
  const { recordLoginFailure, getLoginFailures } = loadCounter(redis)

  const recorded = await recordLoginFailure('someone@example.com', { windowMs: 900000, lockAt: 5 })
  assert.equal(recorded.count, 1)
  assert.equal(recorded.retryAfterSeconds, 900)
  assert.equal(commands.length, 1)
  assert.equal(commands[0][0], 'EVAL')
  assert.match(commands[0][1], /INCR[\s\S]*PEXPIRE/)
  assert.equal(commands[0][2], '1')
  assert.deepEqual(commands[0].slice(4, 6), ['900000', '5'])

  await getLoginFailures('someone@example.com')
  assert.equal(commands[1][0], 'EVAL')
  assert.match(commands[1][1], /PTTL[\s\S]*PEXPIRE/, 'a key left without an expiry is repaired on read')
})

test('the memory fallback is capped and evicts the oldest addresses first', async () => {
  const { recordLoginFailure, getLoginFailures, getMemoryCounterCount, MAX_MEMORY_ENTRIES } = loadCounter()
  const options = { windowMs: 60_000, lockAt: 5 }

  for (let index = 0; index < MAX_MEMORY_ENTRIES + 25; index += 1) {
    await recordLoginFailure(`one-off-${index}@example.com`, options)
  }

  assert.equal(getMemoryCounterCount(), MAX_MEMORY_ENTRIES)
  assert.equal((await getLoginFailures('one-off-0@example.com')).count, 0, 'oldest entry was evicted')
  assert.equal((await getLoginFailures(`one-off-${MAX_MEMORY_ENTRIES + 24}@example.com`)).count, 1)
})

test('the memory fallback sweep removes expired one-off addresses', async () => {
  const { recordLoginFailure, sweepExpiredMemoryCounters, getMemoryCounterCount } = loadCounter()
  await recordLoginFailure('short-lived@example.com', { windowMs: 10, lockAt: 5 })
  assert.equal(getMemoryCounterCount(), 1)

  sweepExpiredMemoryCounters(Date.now() + 1000)
  assert.equal(getMemoryCounterCount(), 0)
})

test('failures counted before the password changed do not lock out the new password', async () => {
  const commands = []
  const startedAt = Date.now() - 10 * 60_000
  // Redis was unavailable when the reset tried to clear the counter: it comes
  // back still holding five failures, the first of them ten minutes ago. The
  // reply is slow, which must not change the answer: the start is recorded,
  // not worked out from the time left.
  const redis = {
    sendCommand: async (args) => {
      commands.push(args)
      await new Promise((resolve) => setTimeout(resolve, 100))
      return [5, 5 * 60_000, String(startedAt)]
    },
    del: async (key) => { commands.push(['DEL', key]) }
  }
  const { getLoginFailures } = loadCounter(redis)
  const windowMs = 15 * 60_000

  assert.equal((await getLoginFailures('owner@example.com', { windowMs, notBefore: null })).count, 5)
  assert.equal((await getLoginFailures('owner@example.com', { windowMs, notBefore: new Date(startedAt - 1) })).count, 5, 'failures after the change still count')
  assert.ok(!commands.some((command) => command[0] === 'DEL'))

  // Changed 50 ms after the first failure: everything counted was against the old password.
  assert.equal((await getLoginFailures('owner@example.com', { windowMs, notBefore: new Date(startedAt + 50) })).count, 0)
  assert.ok(commands.some((command) => command[0] === 'DEL'), 'the stale counter is cleared')
})

test('the first failure records when the counter started', async () => {
  const commands = []
  const redis = { sendCommand: async (args) => { commands.push(args); return [1, 900000, args[6]] } }
  const { recordLoginFailure } = loadCounter(redis)
  const before = Date.now()
  await recordLoginFailure('someone@example.com', { windowMs: 900000, lockAt: 5 })
  assert.match(commands[0][1], /HSET[\s\S]*startedAt/)
  assert.ok(Number(commands[0][6]) >= before)

  // Without Redis the memory counter records it too.
  const memory = loadCounter()
  await memory.recordLoginFailure('local@example.com', { windowMs: 900000, lockAt: 5 })
  assert.equal((await memory.getLoginFailures('local@example.com', { windowMs: 900000, notBefore: new Date(before - 1000) })).count, 1)
  assert.equal((await memory.getLoginFailures('local@example.com', { windowMs: 900000, notBefore: new Date(Date.now() + 1000) })).count, 0)
})
