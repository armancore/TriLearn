const test = require('node:test')
const assert = require('node:assert/strict')
const {
  clearQrSigningKeyCache,
  getActiveQrSigningKey,
  signQrPayload,
  verifyQrPayload
} = require('../src/utils/qrSigning')

test('signQrPayload includes the configured active kid and verifyQrPayload accepts it', () => {
  const previousKeys = process.env.QR_SIGNING_SECRET_KEYS
  const previousActiveKid = process.env.QR_SIGNING_ACTIVE_KID
  const previousLegacySecret = process.env.QR_SIGNING_SECRET

  process.env.QR_SIGNING_SECRET = 'legacy-secret'
  process.env.QR_SIGNING_SECRET_KEYS = 'current:current-secret,previous:previous-secret'
  process.env.QR_SIGNING_ACTIVE_KID = 'current'
  clearQrSigningKeyCache()

  try {
    const signed = signQrPayload({ type: 'ATTENDANCE', subjectId: 'subject-1' })
    const parsed = JSON.parse(signed)
    const verified = verifyQrPayload(signed)

    assert.equal(parsed.kid, 'current')
    assert.deepEqual(verified, {
      kid: 'current',
      payload: { type: 'ATTENDANCE', subjectId: 'subject-1' }
    })
  } finally {
    if (previousKeys === undefined) delete process.env.QR_SIGNING_SECRET_KEYS
    else process.env.QR_SIGNING_SECRET_KEYS = previousKeys

    if (previousActiveKid === undefined) delete process.env.QR_SIGNING_ACTIVE_KID
    else process.env.QR_SIGNING_ACTIVE_KID = previousActiveKid

    if (previousLegacySecret === undefined) delete process.env.QR_SIGNING_SECRET
    else process.env.QR_SIGNING_SECRET = previousLegacySecret

    clearQrSigningKeyCache()
  }
})

test('verifyQrPayload accepts legacy QR payloads without a kid during rotation', () => {
  const previousKeys = process.env.QR_SIGNING_SECRET_KEYS
  const previousActiveKid = process.env.QR_SIGNING_ACTIVE_KID
  const previousLegacySecret = process.env.QR_SIGNING_SECRET
  const previousDisableLegacyKey = process.env.QR_DISABLE_LEGACY_KEY

  process.env.QR_SIGNING_SECRET = 'legacy-secret'
  process.env.QR_SIGNING_SECRET_KEYS = 'current:current-secret'
  process.env.QR_SIGNING_ACTIVE_KID = 'current'
  delete process.env.QR_DISABLE_LEGACY_KEY
  clearQrSigningKeyCache()

  try {
    const crypto = require('node:crypto')
    const payload = {
      type: 'STUDENT_ID_CARD',
      studentId: 'student-1',
      expiresAt: '2026-12-31T00:00:00.000Z'
    }
    const signature = crypto
      .createHmac('sha256', 'legacy-secret')
      .update(JSON.stringify(payload))
      .digest('hex')

    const verified = verifyQrPayload(JSON.stringify({ payload, signature }))

    assert.deepEqual(verified, {
      kid: null,
      payload
    })
  } finally {
    if (previousKeys === undefined) delete process.env.QR_SIGNING_SECRET_KEYS
    else process.env.QR_SIGNING_SECRET_KEYS = previousKeys

    if (previousActiveKid === undefined) delete process.env.QR_SIGNING_ACTIVE_KID
    else process.env.QR_SIGNING_ACTIVE_KID = previousActiveKid

    if (previousLegacySecret === undefined) delete process.env.QR_SIGNING_SECRET
    else process.env.QR_SIGNING_SECRET = previousLegacySecret

    if (previousDisableLegacyKey === undefined) delete process.env.QR_DISABLE_LEGACY_KEY
    else process.env.QR_DISABLE_LEGACY_KEY = previousDisableLegacyKey

    clearQrSigningKeyCache()
  }
})

test('verifyQrPayload rejects legacy QR payloads when the legacy key is disabled', () => {
  const previousKeys = process.env.QR_SIGNING_SECRET_KEYS
  const previousActiveKid = process.env.QR_SIGNING_ACTIVE_KID
  const previousLegacySecret = process.env.QR_SIGNING_SECRET
  const previousDisableLegacyKey = process.env.QR_DISABLE_LEGACY_KEY

  process.env.QR_SIGNING_SECRET = 'legacy-secret'
  process.env.QR_SIGNING_SECRET_KEYS = 'current:current-secret'
  process.env.QR_SIGNING_ACTIVE_KID = 'current'
  process.env.QR_DISABLE_LEGACY_KEY = 'true'
  clearQrSigningKeyCache()

  try {
    const crypto = require('node:crypto')
    const payload = {
      type: 'STUDENT_ID_CARD',
      studentId: 'student-1',
      expiresAt: '2026-12-31T00:00:00.000Z'
    }
    const signature = crypto
      .createHmac('sha256', 'legacy-secret')
      .update(JSON.stringify(payload))
      .digest('hex')

    assert.equal(verifyQrPayload(JSON.stringify({ payload, signature })), null)
    assert.deepEqual(getActiveQrSigningKey(), {
      kid: 'current',
      secret: 'current-secret'
    })
  } finally {
    if (previousKeys === undefined) delete process.env.QR_SIGNING_SECRET_KEYS
    else process.env.QR_SIGNING_SECRET_KEYS = previousKeys

    if (previousActiveKid === undefined) delete process.env.QR_SIGNING_ACTIVE_KID
    else process.env.QR_SIGNING_ACTIVE_KID = previousActiveKid

    if (previousLegacySecret === undefined) delete process.env.QR_SIGNING_SECRET
    else process.env.QR_SIGNING_SECRET = previousLegacySecret

    if (previousDisableLegacyKey === undefined) delete process.env.QR_DISABLE_LEGACY_KEY
    else process.env.QR_DISABLE_LEGACY_KEY = previousDisableLegacyKey

    clearQrSigningKeyCache()
  }
})

test('clearQrSigningKeyCache refreshes keys after environment changes', () => {
  const previousKeys = process.env.QR_SIGNING_SECRET_KEYS
  const previousActiveKid = process.env.QR_SIGNING_ACTIVE_KID
  const previousLegacySecret = process.env.QR_SIGNING_SECRET

  process.env.QR_SIGNING_SECRET = 'legacy-secret'
  delete process.env.QR_SIGNING_SECRET_KEYS
  delete process.env.QR_SIGNING_ACTIVE_KID
  clearQrSigningKeyCache()

  try {
    assert.deepEqual(getActiveQrSigningKey(), {
      kid: 'legacy',
      secret: 'legacy-secret'
    })

    process.env.QR_SIGNING_SECRET = 'new-legacy-secret'
    process.env.QR_SIGNING_SECRET_KEYS = 'current:new-current-secret'
    process.env.QR_SIGNING_ACTIVE_KID = 'current'
    clearQrSigningKeyCache()

    assert.deepEqual(getActiveQrSigningKey(), {
      kid: 'current',
      secret: 'new-current-secret'
    })
  } finally {
    if (previousKeys === undefined) delete process.env.QR_SIGNING_SECRET_KEYS
    else process.env.QR_SIGNING_SECRET_KEYS = previousKeys

    if (previousActiveKid === undefined) delete process.env.QR_SIGNING_ACTIVE_KID
    else process.env.QR_SIGNING_ACTIVE_KID = previousActiveKid

    if (previousLegacySecret === undefined) delete process.env.QR_SIGNING_SECRET
    else process.env.QR_SIGNING_SECRET = previousLegacySecret

    clearQrSigningKeyCache()
  }
})

test('a retired legacy key is not used even when no other key is configured', () => {
  const saved = ['QR_SIGNING_SECRET_KEYS', 'QR_SIGNING_ACTIVE_KID', 'QR_SIGNING_SECRET', 'QR_DISABLE_LEGACY_KEY'].map((key) => [key, process.env[key]])
  process.env.QR_SIGNING_SECRET = 'legacy-secret'
  delete process.env.QR_SIGNING_SECRET_KEYS
  delete process.env.QR_SIGNING_ACTIVE_KID
  process.env.QR_DISABLE_LEGACY_KEY = 'true'
  clearQrSigningKeyCache()

  try {
    const crypto = require('node:crypto')
    const payload = { type: 'STUDENT_ID_CARD', studentId: 'student-1' }
    const signature = crypto.createHmac('sha256', 'legacy-secret').update(JSON.stringify(payload)).digest('hex')

    assert.throws(() => getActiveQrSigningKey(), /QR_SIGNING_SECRET_KEYS/)
    assert.equal(verifyQrPayload(JSON.stringify({ payload, signature })), null)
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    clearQrSigningKeyCache()
  }
})
