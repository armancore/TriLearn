const test = require('node:test')
const assert = require('node:assert/strict')

const {
  MAX_ACCESS_TOKEN_LIFETIME_SECONDS,
  REVOCATION_MARGIN_SECONDS,
  parseAccessTokenLifetime,
  MAX_REVOCATION_RETENTION_SECONDS
} = require('../src/utils/tokenLifetime')

const withLifetime = (value, fn) => {
  const original = process.env.ACCESS_TOKEN_EXPIRES_IN
  if (value === undefined) delete process.env.ACCESS_TOKEN_EXPIRES_IN
  else process.env.ACCESS_TOKEN_EXPIRES_IN = value
  try {
    return fn()
  } finally {
    if (original === undefined) delete process.env.ACCESS_TOKEN_EXPIRES_IN
    else process.env.ACCESS_TOKEN_EXPIRES_IN = original
  }
}

test('access-token lifetime accepts whole numbers with a unit', () => {
  assert.equal(parseAccessTokenLifetime('900s'), 900)
  assert.equal(parseAccessTokenLifetime('15m'), 900)
  assert.equal(parseAccessTokenLifetime('1h'), 3600)
  assert.equal(parseAccessTokenLifetime('1d'), MAX_ACCESS_TOKEN_LIFETIME_SECONDS)
  assert.equal(parseAccessTokenLifetime(undefined), 900)
  assert.equal(parseAccessTokenLifetime(''), 900)
})

test('access-token lifetime refuses values longer than 24 hours', () => {
  assert.throws(() => parseAccessTokenLifetime('25h'), /must not exceed 24h/)
  assert.throws(() => parseAccessTokenLifetime('2d'), /must not exceed 24h/)
  assert.throws(() => parseAccessTokenLifetime('86401s'), /must not exceed 24h/)
})

test('access-token lifetime refuses bare numbers, zero and unknown formats', () => {
  assert.throws(() => parseAccessTokenLifetime('900'), /with a unit/)
  assert.throws(() => parseAccessTokenLifetime('abc'), /with a unit/)
  assert.throws(() => parseAccessTokenLifetime('1.5h'), /with a unit/)
  assert.throws(() => parseAccessTokenLifetime('0m'), /greater than zero/)
})

test('revocation retention is fixed at the largest supported lifetime plus a margin', () => {
  assert.equal(MAX_REVOCATION_RETENTION_SECONDS, MAX_ACCESS_TOKEN_LIFETIME_SECONDS + REVOCATION_MARGIN_SECONDS)
  // Shortening the configured lifetime does not shorten it.
  withLifetime('15m', () => {
    assert.equal(require('../src/utils/tokenLifetime').MAX_REVOCATION_RETENTION_SECONDS, 24 * 3600 + 300)
  })
})

test('signed access tokens last exactly the configured lifetime', () => {
  process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'test-access-secret'
  withLifetime('2h', () => {
    const jwt = require('jsonwebtoken')
    const { signAccessToken } = require('../src/utils/token')
    const token = signAccessToken({ id: 'user-1', role: 'STUDENT' }, { sessionId: 'family-1' })
    const payload = /** @type {import('jsonwebtoken').JwtPayload} */ (jwt.decode(token))
    assert.equal(Number(payload.exp) - Number(payload.iat), 2 * 3600)
  })
})
