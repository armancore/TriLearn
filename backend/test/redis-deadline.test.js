const test = require('node:test')
const assert = require('node:assert/strict')

const { enforceCommandDeadline, RedisCommandTimeoutError } = require('../src/utils/redis')

const createStalledClient = () => {
  const client = {
    isOpen: true,
    destroyed: 0,
    sendCommand: (args) => (args[0] === 'PING' ? Promise.resolve('PONG') : new Promise(() => {})),
    destroy() {
      client.destroyed += 1
      client.isOpen = false
    }
  }
  return client
}

test('a Redis command that gets no reply fails at its deadline and drops the connection', async (t) => {
  const previous = process.env.REDIS_COMMAND_TIMEOUT_MS
  process.env.REDIS_COMMAND_TIMEOUT_MS = '20'
  t.after(() => {
    if (previous === undefined) delete process.env.REDIS_COMMAND_TIMEOUT_MS
    else process.env.REDIS_COMMAND_TIMEOUT_MS = previous
  })
  const client = createStalledClient()
  enforceCommandDeadline(/** @type {any} */ (client))

  assert.equal(await client.sendCommand(['PING']), 'PONG')
  assert.equal(client.destroyed, 0)

  await assert.rejects(client.sendCommand(['EXISTS', 'key']), RedisCommandTimeoutError)
  assert.equal(client.destroyed, 1)
})
