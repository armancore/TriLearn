const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const jwt = require('jsonwebtoken')

const SECRET = 'test-access-secret-minimum-32-characters!!'

const { MAX_REVOCATION_RETENTION_SECONDS, REVOCATION_MARGIN_SECONDS } = require('../src/utils/tokenLifetime')

const loadRevocation = (redis) => {
  const file = path.resolve(__dirname, '../src/utils/accessTokenRevocation.js')
  const redisId = require.resolve('../src/utils/redis')
  const previousRedis = require.cache[redisId]
  require.cache[redisId] = {
    id: redisId,
    filename: redisId,
    loaded: true,
    exports: { getReadyRedisClient: async () => redis, isRedisConfigured: () => true }
  }
  delete require.cache[file]
  try {
    return require(file)
  } finally {
    delete require.cache[file]
    if (previousRedis) require.cache[redisId] = previousRedis
    else delete require.cache[redisId]
  }
}

const createRedis = () => {
  const writes = []
  return { writes, set: async (key, value, options) => { writes.push({ key, options }) } }
}

test('revokeAccessToken ignores tokens that are not signed by this server', async (t) => {
  const previousSecret = process.env.JWT_ACCESS_SECRET
  process.env.JWT_ACCESS_SECRET = SECRET
  t.after(() => { process.env.JWT_ACCESS_SECRET = previousSecret })

  const redis = createRedis()
  const { revokeAccessToken } = loadRevocation(redis)
  const farFuture = Math.floor(Date.now() / 1000) + 10 * 365 * 24 * 60 * 60

  const forged = jwt.sign({ type: 'access', jti: 'attacker-jti', exp: farFuture }, 'some-other-secret')
  const unsigned = jwt.sign({ type: 'access', jti: 'attacker-jti', exp: farFuture }, null, { algorithm: 'none' })
  const refreshTyped = jwt.sign({ type: 'refresh', jti: 'refresh-jti' }, SECRET, { expiresIn: '15m' })

  assert.equal(await revokeAccessToken(forged, { throwOnFailure: true }), false)
  assert.equal(await revokeAccessToken(unsigned, { throwOnFailure: true }), false)
  assert.equal(await revokeAccessToken(refreshTyped, { throwOnFailure: true }), false)
  assert.equal(await revokeAccessToken('not-a-jwt', { throwOnFailure: true }), false)
  assert.deepEqual(redis.writes, [])
})

test('revokeAccessToken revokes a valid access token for at most its remaining lifetime', async (t) => {
  const previousSecret = process.env.JWT_ACCESS_SECRET
  process.env.JWT_ACCESS_SECRET = SECRET
  t.after(() => { process.env.JWT_ACCESS_SECRET = previousSecret })

  const redis = createRedis()
  const { revokeAccessToken, revokeAccessTokenPayload } = loadRevocation(redis)

  const valid = jwt.sign({ type: 'access', jti: 'real-jti' }, SECRET, { expiresIn: '15m' })
  assert.equal(await revokeAccessToken(valid, { throwOnFailure: true }), true)
  assert.equal(redis.writes.length, 1)
  assert.match(redis.writes[0].key, /real-jti$/)
  assert.ok(redis.writes[0].options.EX > 15 * 60 && redis.writes[0].options.EX <= 15 * 60 + REVOCATION_MARGIN_SECONDS)

  const farFuture = Math.floor(Date.now() / 1000) + 10 * 365 * 24 * 60 * 60
  await revokeAccessTokenPayload({ jti: 'long-jti', exp: farFuture })
  // Capped at the largest supported lifetime plus the margin, whatever the claim.
  assert.equal(redis.writes[1].options.EX, MAX_REVOCATION_RETENTION_SECONDS)
})

test('a token issued under a longer lifetime stays revoked through its own expiry after the lifetime is shortened', async (t) => {
  const previousSecret = process.env.JWT_ACCESS_SECRET
  const previousLifetime = process.env.ACCESS_TOKEN_EXPIRES_IN
  process.env.JWT_ACCESS_SECRET = SECRET
  t.after(() => {
    process.env.JWT_ACCESS_SECRET = previousSecret
    if (previousLifetime === undefined) delete process.env.ACCESS_TOKEN_EXPIRES_IN
    else process.env.ACCESS_TOKEN_EXPIRES_IN = previousLifetime
  })

  // Issued while the lifetime was 24h; the server now runs with 15m.
  const olderToken = jwt.sign({ type: 'access', jti: 'older-jti' }, SECRET, { expiresIn: '20h' })
  process.env.ACCESS_TOKEN_EXPIRES_IN = '15m'

  const redis = createRedis()
  const { revokeAccessToken } = loadRevocation(redis)
  assert.equal(await revokeAccessToken(olderToken, { throwOnFailure: true }), true)

  const ttl = redis.writes[0].options.EX
  assert.ok(ttl > 20 * 60 * 60 - 60, `expected the record to cover the token's 20h expiry, got ${ttl}s`)
  assert.ok(ttl <= 20 * 60 * 60 + REVOCATION_MARGIN_SECONDS)
})

test('session revocations are kept for the largest supported lifetime, not the configured one', async (t) => {
  const previousLifetime = process.env.ACCESS_TOKEN_EXPIRES_IN
  process.env.ACCESS_TOKEN_EXPIRES_IN = '15m'
  t.after(() => {
    if (previousLifetime === undefined) delete process.env.ACCESS_TOKEN_EXPIRES_IN
    else process.env.ACCESS_TOKEN_EXPIRES_IN = previousLifetime
  })

  const redis = createRedis()
  const { revokeSessions } = loadRevocation(redis)
  assert.equal(await revokeSessions(['family-1'], { throwOnFailure: true }), 1)
  assert.match(redis.writes[0].key, /family-1$/)
  assert.equal(redis.writes[0].options.EX, 24 * 60 * 60 + 5 * 60)
})
