const { createClient } = require('redis')
const logger = require('./logger')

const DEFAULT_REDIS_CONNECT_TIMEOUT_MS = 5_000
const DEFAULT_REDIS_READY_TIMEOUT_MS = 2_000
const DEFAULT_REDIS_PING_INTERVAL_MS = 30_000
const DEFAULT_REDIS_COMMAND_TIMEOUT_MS = 2_000

/** @type {ReturnType<typeof createClient> | null} */
let redisClient = null
// Readiness follows the client's own events, so a dropped connection stops being
// handed out at once instead of letting callers queue commands on a dead socket.
let redisClientReady = false
// Set once a connection attempt has failed and cleared when the client is ready
// again: while it is set, callers fall back immediately instead of waiting.
let redisConnectionFailing = false
let redisConnectStarted = false
/** @type {Promise<void> | null} */
let nextReadyPromise = null
/** @type {(() => void) | null} */
let resolveNextReady = null
const connectionWarningsShown = new Set()

const getRedisUrl = () => String(process.env.REDIS_URL || '').trim()
const isRedisConfigured = () => Boolean(getRedisUrl())

const shouldDisableRedis = () => process.env.NODE_ENV === 'test'

const parsePositiveInteger = (/** @type {string | undefined} */ value, /** @type {number} */ fallback) => {
  const parsed = Number.parseInt(value || '', 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

const markConnectionLost = () => {
  redisClientReady = false
}

const getCommandTimeoutMs = () => parsePositiveInteger(process.env.REDIS_COMMAND_TIMEOUT_MS, DEFAULT_REDIS_COMMAND_TIMEOUT_MS)

class RedisCommandTimeoutError extends Error {
  constructor(/** @type {number} */ timeoutMs) {
    super(`Redis did not answer within ${timeoutMs}ms`)
    this.name = 'RedisCommandTimeoutError'
  }
}

/**
 * Gives every command a deadline for its reply. node-redis only times out
 * commands still waiting to be written: once sent, a command on a socket that
 * stays open but never answers would wait forever, and so would the request
 * behind it. A missed deadline drops the socket, which rejects everything else
 * waiting on it, and the next caller connects again.
 * @param {any} client A node-redis client.
 */
const enforceCommandDeadline = (client) => {
  if (typeof client.sendCommand !== 'function') return
  /** @type {any} */
  const patchable = client
  const sendCommand = client.sendCommand.bind(client)
  patchable.sendCommand = (/** @type {any} */ args, /** @type {any} */ options) => {
    const reply = sendCommand(args, options)
    const timeoutMs = getCommandTimeoutMs()
    /** @type {NodeJS.Timeout | undefined} */
    let timer
    const deadline = new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        // The reply is abandoned; its eventual rejection must not go unhandled.
        reply.catch(() => {})
        markConnectionLost()
        logger.warn('Redis command timed out; dropping the connection', { timeoutMs })
        if (client.isOpen) {
          try {
            client.destroy()
          } catch (error) {
            logger.warn('Could not drop a stalled Redis connection', { message: /** @type {Error} */ (error).message })
          }
        }
        reject(new RedisCommandTimeoutError(timeoutMs))
      }, timeoutMs)
    })
    return Promise.race([reply, deadline]).finally(() => clearTimeout(timer))
  }
}

const ensureRedisClient = () => {
  if (shouldDisableRedis() || !isRedisConfigured()) {
    return null
  }

  if (!redisClient) {
    redisClient = createClient({
      url: getRedisUrl(),
      socket: {
        connectTimeout: parsePositiveInteger(process.env.REDIS_CONNECT_TIMEOUT_MS, DEFAULT_REDIS_CONNECT_TIMEOUT_MS)
      },
      // Commands issued while disconnected fail at once instead of queueing
      // without bound, and a command still unsent after the deadline is dropped.
      disableOfflineQueue: true,
      commandOptions: { timeout: getCommandTimeoutMs() },
      // Notices a half-open connection and replaces it instead of leaving it to hang.
      pingInterval: parsePositiveInteger(process.env.REDIS_PING_INTERVAL_MS, DEFAULT_REDIS_PING_INTERVAL_MS)
    })
    enforceCommandDeadline(redisClient)
    redisClient.on('ready', () => {
      redisClientReady = true
      redisConnectionFailing = false
      connectionWarningsShown.clear()
      resolveNextReady?.()
      nextReadyPromise = null
      resolveNextReady = null
    })
    redisClient.on('reconnecting', markConnectionLost)
    redisClient.on('end', () => {
      markConnectionLost()
      redisConnectStarted = false
    })
    redisClient.on('error', (error) => {
      markConnectionLost()
      redisConnectionFailing = true
      logger.warn('Redis client error', { message: error.message })
    })
  }

  return redisClient
}

const markConnectionWarningShown = (/** @type {string} */ contextKey, /** @type {string} */ message) => {
  if (connectionWarningsShown.has(contextKey)) {
    return
  }

  connectionWarningsShown.add(contextKey)
  logger.warn(message)
}

const startConnecting = (/** @type {NonNullable<typeof redisClient>} */ client) => {
  // node-redis reconnects by itself once connect() has been called; calling it
  // again on an open client throws, so it is only called when the client is closed.
  if (redisConnectStarted || client.isOpen) {
    return
  }

  redisConnectStarted = true
  client.connect().catch((error) => {
    redisConnectStarted = false
    redisConnectionFailing = true
    logger.warn('Redis connect failed', { message: error.message })
  })
}

const waitForReady = async (/** @type {number} */ timeoutMs) => {
  if (!nextReadyPromise) {
    nextReadyPromise = new Promise((resolve) => {
      resolveNextReady = resolve
    })
  }

  /** @type {NodeJS.Timeout | undefined} */
  let timer
  try {
    await Promise.race([
      nextReadyPromise,
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}

const connectRedis = async ({ context = 'redis' } = {}) => {
  const client = ensureRedisClient()
  if (!client) {
    return null
  }

  if (redisClientReady) {
    return client
  }

  startConnecting(client)

  // Wait briefly only while the first attempt is still in flight; once Redis is
  // known to be failing, fall back at once rather than slow every request down.
  if (!redisConnectionFailing) {
    await waitForReady(parsePositiveInteger(process.env.REDIS_READY_TIMEOUT_MS, DEFAULT_REDIS_READY_TIMEOUT_MS))
  }

  if (!redisClientReady) {
    markConnectionWarningShown(
      context,
      `${context}: Redis is unavailable, falling back to in-memory behavior`
    )
    return null
  }

  return client
}

const getRedisClient = ({ context = 'redis' } = {}) => {
  const client = ensureRedisClient()
  if (!client) {
    return null
  }

  void connectRedis({ context })
  return client
}

const getReadyRedisClient = async ({ context = 'redis' } = {}) => {
  const client = ensureRedisClient()
  if (!client) {
    return null
  }

  await connectRedis({ context })
  return redisClientReady ? client : null
}

const warmRedisConnection = async ({ context = 'startup' } = {}) => {
  await connectRedis({ context })
}

module.exports = {
  RedisCommandTimeoutError,
  enforceCommandDeadline,
  isRedisConfigured,
  getRedisClient,
  getReadyRedisClient,
  warmRedisConnection
}
