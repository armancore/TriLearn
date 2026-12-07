const crypto = require('crypto')
const logger = require('./logger')
const { errorInfo } = require('./errorInfo')
const { getReadyRedisClient } = require('./redis')

// Failed sign-in attempts counted per normalized email, whether or not an
// account exists for it. The login responses a caller can see (challenge,
// lockout, retry-after) are decided from this counter, so they look the same
// for known and unknown emails. Per-account lockout in the database remains
// the authoritative protection.
// Each counter is a hash of its count and the time of its first failure.
// (Counters from before were plain numbers under the old prefix; they are
// left to expire.)
const LOGIN_FAILURE_PREFIX = 'login-failures:v2:'
const DEFAULT_WINDOW_MS = 15 * 60 * 1000
// Fallback store when Redis is unavailable. Bounded and swept so one-off
// addresses cannot accumulate: expired entries are removed every minute and,
// past the cap, the oldest entries are evicted first.
const MAX_MEMORY_ENTRIES = 10_000
const MEMORY_SWEEP_INTERVAL_MS = 60 * 1000
const memoryCounters = new Map()

// INCR and PEXPIRE run as one script, so an interruption can never leave a
// counter without an expiry. A key found without one (from an older version)
// is repaired on the spot.
// The first failure records when the counter started (ARGV[3], the app's
// clock, the same clock that stamps a password change).
const RECORD_FAILURE_SCRIPT = `
local count = redis.call('HINCRBY', KEYS[1], 'count', 1)
if count == 1 then
  redis.call('HSET', KEYS[1], 'startedAt', ARGV[3])
end
local ttl = redis.call('PTTL', KEYS[1])
if count == 1 or count == tonumber(ARGV[2]) or ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {count, ttl, redis.call('HGET', KEYS[1], 'startedAt') or '0'}
`
const READ_FAILURES_SCRIPT = `
local value = redis.call('HGET', KEYS[1], 'count')
if not value then return {0, 0, '0'} end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {tonumber(value), ttl, redis.call('HGET', KEYS[1], 'startedAt') or '0'}
`

const sweepExpiredMemoryCounters = (now = Date.now()) => {
  for (const [key, entry] of memoryCounters) {
    if (entry.expiresAt <= now) memoryCounters.delete(key)
  }
}

const sweepTimer = setInterval(() => sweepExpiredMemoryCounters(), MEMORY_SWEEP_INTERVAL_MS)
sweepTimer.unref?.()

const storeMemoryCounter = (/** @type {string} */ key, /** @type {{ count: number, expiresAt: number, startedAt: number }} */ entry) => {
  // Re-insert so Map order tracks recency, then enforce the cap.
  memoryCounters.delete(key)
  memoryCounters.set(key, entry)
  if (memoryCounters.size > MAX_MEMORY_ENTRIES) {
    sweepExpiredMemoryCounters()
  }
  while (memoryCounters.size > MAX_MEMORY_ENTRIES) {
    const oldestKey = memoryCounters.keys().next().value
    if (oldestKey === undefined) break
    memoryCounters.delete(oldestKey)
  }
}

const runScript = async (/** @type {any} */ redis, /** @type {string} */ script, /** @type {string} */ key, /** @type {string[]} */ args) => {
  const reply = await redis.sendCommand(['EVAL', script, '1', key, ...args])
  const [count, ttl, startedAt] = Array.isArray(reply) ? reply : [0, 0, 0]
  return { count: Number(count) || 0, ttl: Number(ttl) || 0, startedAt: Number(startedAt) || 0 }
}

const getKey = (/** @type {string} */ email) => (
  `${LOGIN_FAILURE_PREFIX}${crypto.createHash('sha256').update(String(email || '').trim().toLowerCase()).digest('hex')}`
)

const readMemory = (/** @type {string} */ key) => {
  const entry = memoryCounters.get(key)
  if (!entry) return null
  if (entry.expiresAt <= Date.now()) {
    memoryCounters.delete(key)
    return null
  }
  return entry
}

const toState = (/** @type {number} */ count, /** @type {number} */ ttlMs) => ({
  count,
  retryAfterSeconds: ttlMs > 0 ? Math.max(1, Math.ceil(ttlMs / 1000)) : null
})

const getRedis = async () => {
  try {
    return await getReadyRedisClient({ context: 'login failure counter' })
  } catch (error) {
    logger.warn('Login failure counter could not reach Redis', { message: errorInfo(error).message })
    return null
  }
}

/**
 * Whether a counter began before `notBefore`, by the time recorded with its
 * first failure. A counter without one is not set aside.
 * @param {number} startedAt
 * @param {Date | null | undefined} notBefore
 */
const startedBefore = (startedAt, notBefore) => (
  Boolean(notBefore) && startedAt > 0 && startedAt < /** @type {Date} */ (notBefore).getTime()
)

/**
 * The failures counted for an email. With `notBefore` (when the account's
 * password last changed), a counter that started before it is set aside and
 * cleared: those failures were against the old password. A reset clears the
 * counter itself, but if Redis was down or refused the deletion, the counter
 * would otherwise come back with Redis and lock out the new password.
 * @param {string} email
 * @param {{ windowMs?: number, notBefore?: Date | null }} [options]
 */
const getLoginFailures = async (email, { windowMs = DEFAULT_WINDOW_MS, notBefore = null } = {}) => {
  const key = getKey(email)
  const redis = await getRedis()
  if (redis) {
    try {
      const { count, ttl, startedAt } = await runScript(redis, READ_FAILURES_SCRIPT, key, [String(windowMs)])
      if (count > 0 && startedBefore(startedAt, notBefore)) {
        await clearLoginFailures(email)
        return toState(0, 0)
      }
      return toState(count, ttl)
    } catch (error) {
      logger.warn('Login failure counter read failed', { message: errorInfo(error).message })
    }
  }

  const entry = readMemory(key)
  if (entry && startedBefore(entry.startedAt, notBefore)) {
    memoryCounters.delete(key)
    return toState(0, 0)
  }
  return entry ? toState(entry.count, entry.expiresAt - Date.now()) : toState(0, 0)
}

/**
 * Counts one failed attempt. The window starts at the first failure; reaching
 * `lockAt` restarts it so the lockout lasts the full `windowMs`.
 * @param {string} email
 * @param {{ windowMs?: number, lockAt: number }} options
 */
const recordLoginFailure = async (email, { windowMs = DEFAULT_WINDOW_MS, lockAt }) => {
  const key = getKey(email)
  const redis = await getRedis()
  if (redis) {
    try {
      const { count, ttl } = await runScript(redis, RECORD_FAILURE_SCRIPT, key, [String(windowMs), String(lockAt), String(Date.now())])
      return toState(count, ttl > 0 ? ttl : windowMs)
    } catch (error) {
      logger.warn('Login failure counter update failed', { message: errorInfo(error).message })
    }
  }

  const entry = readMemory(key) || { count: 0, expiresAt: Date.now() + windowMs, startedAt: Date.now() }
  entry.count += 1
  if (entry.count === lockAt) {
    entry.expiresAt = Date.now() + windowMs
  }
  storeMemoryCounter(key, entry)
  return toState(entry.count, entry.expiresAt - Date.now())
}

/** @param {string} email */
async function clearLoginFailures (email) {
  const key = getKey(email)
  memoryCounters.delete(key)
  const redis = await getRedis()
  if (redis) {
    try {
      await redis.del(key)
    } catch (error) {
      logger.warn('Login failure counter reset failed', { message: errorInfo(error).message })
    }
  }
}


module.exports = {
  MAX_MEMORY_ENTRIES,
  sweepExpiredMemoryCounters,
  getMemoryCounterCount: () => memoryCounters.size,
  getLoginFailures,
  recordLoginFailure,
  clearLoginFailures
}
