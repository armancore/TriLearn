const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { createRequire } = require('node:module')

const resolveFromTest = (...segments) => path.resolve(__dirname, '..', ...segments)

const loadWithMocks = (targetPath, mocks) => {
  const modulePath = path.resolve(targetPath)
  const localRequire = createRequire(modulePath)
  const touched = []

  for (const [requestPath, mockExports] of Object.entries(mocks)) {
    const resolved = localRequire.resolve(requestPath)
    touched.push({
      resolved,
      previous: require.cache[resolved]
    })
    require.cache[resolved] = {
      id: resolved,
      filename: resolved,
      loaded: true,
      exports: mockExports
    }
  }

  delete require.cache[modulePath]

  try {
    return require(modulePath)
  } finally {
    delete require.cache[modulePath]
    touched.forEach(({ resolved, previous }) => {
      if (previous) {
        require.cache[resolved] = previous
      } else {
        delete require.cache[resolved]
      }
    })
  }
}

const createResponse = () => ({
  statusCode: 200,
  body: null,
  status(code) {
    this.statusCode = code
    return this
  },
  json(payload) {
    this.body = payload
    return this
  }
})

const createRequest = ({ ip = '203.0.113.10', healthKey = '', headers = {} } = {}) => ({
  ip,
  socket: { remoteAddress: ip },
  headers,
  get: (header) => (header.toLowerCase() === 'x-health-check-key' ? healthKey : '')
})

// Behind Render the socket peer is always Render's private proxy, and req.ip is a
// private proxy hop too when TRUST_PROXY counts one hop fewer than the chain has.
const behindRenderProxy = (headers) => createRequest({ ip: '10.204.3.7', headers })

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

test('healthCheckHandler verifies Postgres and Redis before reporting healthy', async () => {
  const calls = []
  const { healthCheckHandler } = loadWithMocks(resolveFromTest('src', 'utils', 'healthCheck.js'), {
    './prisma': {
      $queryRaw: async () => {
        calls.push('postgres')
      }
    },
    './redis': {
      isRedisConfigured: () => true,
      getReadyRedisClient: async () => ({
        ping: async () => {
          calls.push('redis')
        }
      })
    }
  })

  await withEnv({
    NODE_ENV: 'production',
    HEALTHCHECK_KEY: 'health-secret',
    REDIS_URL: 'redis://localhost:6379'
  }, async () => {
    const res = createResponse()
    await healthCheckHandler(createRequest({ healthKey: 'health-secret' }), res)

    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.body, { status: 'ok' })
    assert.deepEqual(calls, ['postgres', 'redis'])
  })
})

test('healthCheckHandler caches successful dependency checks briefly', async () => {
  const calls = []
  const { healthCheckHandler } = loadWithMocks(resolveFromTest('src', 'utils', 'healthCheck.js'), {
    './prisma': {
      $queryRaw: async () => {
        calls.push('postgres')
      }
    },
    './redis': {
      isRedisConfigured: () => false,
      getReadyRedisClient: async () => null
    }
  })

  await withEnv({
    NODE_ENV: 'production',
    HEALTHCHECK_KEY: 'health-secret',
    HEALTHCHECK_CACHE_TTL_MS: '60000'
  }, async () => {
    const first = createResponse()
    const second = createResponse()

    await healthCheckHandler(createRequest({ healthKey: 'health-secret' }), first)
    await healthCheckHandler(createRequest({ healthKey: 'health-secret' }), second)

    assert.equal(first.statusCode, 200)
    assert.equal(second.statusCode, 200)
    assert.deepEqual(calls, ['postgres'])
  })
})

test('healthCheckHandler returns 503 when a dependency check fails', async () => {
  const { healthCheckHandler } = loadWithMocks(resolveFromTest('src', 'utils', 'healthCheck.js'), {
    './prisma': {
      $queryRaw: async () => {
        throw new Error('database unavailable')
      }
    },
    './redis': {
      isRedisConfigured: () => true,
      getReadyRedisClient: async () => ({
        ping: async () => {}
      })
    }
  })

  await withEnv({
    NODE_ENV: 'production',
    HEALTHCHECK_KEY: 'health-secret',
    REDIS_URL: 'redis://localhost:6379'
  }, async () => {
    const res = createResponse()
    await healthCheckHandler(createRequest({ healthKey: 'health-secret' }), res)

    assert.equal(res.statusCode, 503)
    assert.deepEqual(res.body, { status: 'unhealthy' })
  })
})

test('healthCheckHandler returns 503 instead of hanging when a dependency never answers', async () => {
  const { healthCheckHandler } = loadWithMocks(resolveFromTest('src', 'utils', 'healthCheck.js'), {
    './prisma': {
      $queryRaw: async () => {}
    },
    './redis': {
      isRedisConfigured: () => true,
      // node-redis keeps reconnecting to an unreachable server, so connect() never settles
      getReadyRedisClient: () => new Promise(() => {})
    }
  })

  await withEnv({
    NODE_ENV: 'production',
    HEALTHCHECK_KEY: 'health-secret',
    REDIS_URL: 'redis://localhost:6379',
    HEALTHCHECK_TIMEOUT_MS: '50'
  }, async () => {
    const res = createResponse()
    const started = Date.now()
    await healthCheckHandler(createRequest({ healthKey: 'health-secret' }), res)

    assert.equal(res.statusCode, 503)
    assert.deepEqual(res.body, { status: 'unhealthy' })
    assert.ok(Date.now() - started < 1000)
  })
})

test('healthCheckHandler retries failed dependency checks instead of caching them', async () => {
  let attempts = 0
  const { healthCheckHandler } = loadWithMocks(resolveFromTest('src', 'utils', 'healthCheck.js'), {
    './prisma': {
      $queryRaw: async () => {
        attempts += 1
        throw new Error('database unavailable')
      }
    },
    './redis': {
      isRedisConfigured: () => false,
      getReadyRedisClient: async () => null
    }
  })

  await withEnv({
    NODE_ENV: 'production',
    HEALTHCHECK_KEY: 'health-secret',
    HEALTHCHECK_CACHE_TTL_MS: '60000'
  }, async () => {
    const first = createResponse()
    const second = createResponse()

    await healthCheckHandler(createRequest({ healthKey: 'health-secret' }), first)
    await healthCheckHandler(createRequest({ healthKey: 'health-secret' }), second)

    assert.equal(first.statusCode, 503)
    assert.equal(second.statusCode, 503)
    assert.equal(attempts, 2)
  })
})

test('healthCheckHandler hides production health checks from public requests without the key', async () => {
  const { healthCheckHandler } = loadWithMocks(resolveFromTest('src', 'utils', 'healthCheck.js'), {
    './prisma': {
      $queryRaw: async () => {
        throw new Error('should not run')
      }
    },
    './redis': {
      isRedisConfigured: () => true,
      getReadyRedisClient: async () => null
    }
  })

  await withEnv({
    NODE_ENV: 'production',
    HEALTHCHECK_KEY: 'health-secret',
    REDIS_URL: 'redis://localhost:6379'
  }, async () => {
    const res = createResponse()
    await healthCheckHandler(createRequest(), res)

    assert.equal(res.statusCode, 404)
    assert.deepEqual(res.body, { message: 'Route not found' })
  })
})

test('healthCheckHandler allows private production probes without the key', async () => {
  const { healthCheckHandler } = loadWithMocks(resolveFromTest('src', 'utils', 'healthCheck.js'), {
    './prisma': {
      $queryRaw: async () => {}
    },
    './redis': {
      isRedisConfigured: () => false,
      getReadyRedisClient: async () => null
    }
  })

  await withEnv({
    NODE_ENV: 'production',
    HEALTHCHECK_KEY: 'health-secret'
  }, async () => {
    const res = createResponse()
    await healthCheckHandler(createRequest({ ip: '10.0.0.5' }), res)

    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.body, { status: 'ok' })
  })
})

const loadHealthyHandler = () => loadWithMocks(resolveFromTest('src', 'utils', 'healthCheck.js'), {
  './prisma': {
    $queryRaw: async () => {}
  },
  './redis': {
    isRedisConfigured: () => false,
    getReadyRedisClient: async () => null
  }
}).healthCheckHandler

const assertHidden = async (req) => {
  await withEnv({ NODE_ENV: 'production', HEALTHCHECK_KEY: 'health-secret' }, async () => {
    const res = createResponse()
    await loadHealthyHandler()(req, res)

    assert.equal(res.statusCode, 404)
    assert.deepEqual(res.body, { message: 'Route not found' })
  })
}

test('healthCheckHandler hides health checks from public clients forwarded by a private proxy', async () => {
  await assertHidden(behindRenderProxy({ 'x-forwarded-for': '203.0.113.10, 10.204.3.7' }))
})

test('healthCheckHandler hides health checks when a public client spoofs a private forwarded address', async () => {
  await assertHidden(behindRenderProxy({ 'x-forwarded-for': '10.0.0.9, 203.0.113.10, 10.204.3.7' }))
})

test('healthCheckHandler hides health checks when the edge reports a public client address', async () => {
  await assertHidden(behindRenderProxy({ 'cf-connecting-ip': '203.0.113.10' }))
})

test('healthCheckHandler still allows an internal probe whose whole chain is private', async () => {
  await withEnv({ NODE_ENV: 'production', HEALTHCHECK_KEY: 'health-secret' }, async () => {
    const res = createResponse()
    await loadHealthyHandler()(behindRenderProxy({ 'x-forwarded-for': '10.0.0.9' }), res)

    assert.equal(res.statusCode, 200)
  })
})

test('healthCheckHandler still allows a public client that sends the health-check key', async () => {
  await withEnv({ NODE_ENV: 'production', HEALTHCHECK_KEY: 'health-secret' }, async () => {
    const res = createResponse()
    const req = behindRenderProxy({ 'x-forwarded-for': '203.0.113.10, 10.204.3.7' })
    req.get = (header) => (header.toLowerCase() === 'x-health-check-key' ? 'health-secret' : '')
    await loadHealthyHandler()(req, res)

    assert.equal(res.statusCode, 200)
  })
})

const withQuery = (req, query) => Object.assign(req, { query })

test('healthCheckHandler accepts the health-check key as a query parameter for monitors that cannot set headers', async () => {
  await withEnv({ NODE_ENV: 'production', HEALTHCHECK_KEY: 'health-secret' }, async () => {
    const res = createResponse()
    const req = withQuery(behindRenderProxy({ 'x-forwarded-for': '203.0.113.10, 10.204.3.7' }), { key: 'health-secret' })
    await loadHealthyHandler()(req, res)

    assert.equal(res.statusCode, 200)
  })
})

test('healthCheckHandler hides health checks when the query key is wrong or repeated', async () => {
  await assertHidden(withQuery(behindRenderProxy({ 'x-forwarded-for': '203.0.113.10, 10.204.3.7' }), { key: 'wrong' }))
  await assertHidden(withQuery(behindRenderProxy({ 'x-forwarded-for': '203.0.113.10, 10.204.3.7' }), { key: ['health-secret', 'health-secret'] }))
})
