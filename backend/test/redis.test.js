const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const { createRequire } = require('node:module')

const redisModulePath = path.resolve(__dirname, '..', 'src', 'utils', 'redis.js')

// A stand-in for a node-redis client: connect() only settles when the test says so,
// and connection state changes are driven by emitting the events node-redis emits.
const createFakeClient = () => {
  const client = new EventEmitter()
  client.isOpen = false
  client.connectCalls = 0
  client.connect = () => {
    client.connectCalls += 1
    client.isOpen = true
    return new Promise(() => {})
  }
  client.ping = async () => 'PONG'
  return client
}

const loadRedisModule = (fakeClient) => {
  const localRequire = createRequire(redisModulePath)
  const redisPackage = localRequire.resolve('redis')
  const previous = require.cache[redisPackage]
  const createClientCalls = []

  require.cache[redisPackage] = {
    id: redisPackage,
    filename: redisPackage,
    loaded: true,
    exports: {
      createClient: (options) => {
        createClientCalls.push(options)
        return fakeClient
      }
    }
  }
  delete require.cache[redisModulePath]

  try {
    return { redis: require(redisModulePath), createClientCalls }
  } finally {
    delete require.cache[redisModulePath]
    if (previous) {
      require.cache[redisPackage] = previous
    } else {
      delete require.cache[redisPackage]
    }
  }
}

const withEnv = async (patch, fn) => {
  const originalEnv = { ...process.env }
  Object.assign(process.env, patch)

  try {
    await fn()
  } finally {
    Object.keys(process.env).forEach((key) => {
      if (!(key in originalEnv)) {
        delete process.env[key]
      }
    })
    Object.entries(originalEnv).forEach(([key, value]) => {
      process.env[key] = value
    })
  }
}

const redisEnv = {
  NODE_ENV: 'production',
  REDIS_URL: 'redis://redis.example.test:6379',
  REDIS_READY_TIMEOUT_MS: '50'
}

test('getReadyRedisClient gives up instead of hanging when Redis cannot be reached', async () => {
  const fakeClient = createFakeClient()
  const { redis } = loadRedisModule(fakeClient)

  await withEnv(redisEnv, async () => {
    const started = Date.now()
    const client = await redis.getReadyRedisClient({ context: 'test' })

    assert.equal(client, null)
    assert.ok(Date.now() - started < 1000)
  })
})

test('getReadyRedisClient stops handing out the client after the connection drops', async () => {
  const fakeClient = createFakeClient()
  const { redis } = loadRedisModule(fakeClient)

  await withEnv(redisEnv, async () => {
    const pending = redis.getReadyRedisClient({ context: 'test' })
    fakeClient.emit('ready')
    assert.equal(await pending, fakeClient)

    fakeClient.emit('error', new Error('Socket closed unexpectedly'))
    assert.equal(await redis.getReadyRedisClient({ context: 'test' }), null)

    fakeClient.emit('ready')
    assert.equal(await redis.getReadyRedisClient({ context: 'test' }), fakeClient)
  })
})

test('getReadyRedisClient leaves reconnecting to the client instead of calling connect() again', async () => {
  const fakeClient = createFakeClient()
  const { redis } = loadRedisModule(fakeClient)

  await withEnv(redisEnv, async () => {
    await redis.getReadyRedisClient({ context: 'test' })
    fakeClient.emit('reconnecting')
    await redis.getReadyRedisClient({ context: 'test' })

    assert.equal(fakeClient.connectCalls, 1)
  })
})

test('the Redis client is created with a connect timeout and a keep-alive ping', async () => {
  const fakeClient = createFakeClient()
  const { redis, createClientCalls } = loadRedisModule(fakeClient)

  await withEnv(redisEnv, async () => {
    await redis.getReadyRedisClient({ context: 'test' })

    assert.equal(createClientCalls.length, 1)
    assert.ok(createClientCalls[0].socket.connectTimeout > 0)
    assert.ok(createClientCalls[0].pingInterval > 0)
  })
})
