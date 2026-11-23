const test = require('node:test')
const assert = require('node:assert/strict')

const { getTokenCutoffReason } = require('../src/utils/tokenCutoff')

const at = (iso) => new Date(iso)
const seconds = (iso) => Math.floor(new Date(iso).getTime() / 1000)

test('tokens issued at or before the sessions cutoff are refused, later ones are accepted', () => {
  const user = { passwordChangedAt: null, sessionsRevokedAt: at('2026-12-04T10:00:00.000Z') }
  assert.equal(getTokenCutoffReason(seconds('2026-12-04T09:59:00.000Z'), user), 'SESSIONS_REVOKED')
  assert.equal(getTokenCutoffReason(seconds('2026-12-04T10:00:00.000Z'), user), 'SESSIONS_REVOKED')
  assert.equal(getTokenCutoffReason(seconds('2026-12-04T10:00:01.000Z'), user), null)
})

test('the password-change cutoff still applies and takes precedence', () => {
  const user = { passwordChangedAt: at('2026-12-04T11:00:00.000Z'), sessionsRevokedAt: at('2026-12-04T10:00:00.000Z') }
  assert.equal(getTokenCutoffReason(seconds('2026-12-04T09:00:00.000Z'), user), 'PASSWORD_CHANGED')
  assert.equal(getTokenCutoffReason(seconds('2026-12-04T10:30:00.000Z'), user), 'PASSWORD_CHANGED')
  assert.equal(getTokenCutoffReason(seconds('2026-12-04T11:30:00.000Z'), user), null)
})

test('a token without an issue time is refused once any cutoff exists', () => {
  assert.equal(getTokenCutoffReason(undefined, { sessionsRevokedAt: at('2026-12-04T10:00:00.000Z') }), 'SESSIONS_REVOKED')
  assert.equal(getTokenCutoffReason(undefined, {}), null)
})
