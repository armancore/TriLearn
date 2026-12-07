const { getTokenCutoffReason } = require('./tokenCutoff')
const { errorInfo } = require('./errorInfo')
const { Server } = require('socket.io')
const { createAdapter } = require('@socket.io/redis-adapter')
const jwt = require('jsonwebtoken')
const prisma = require('./prisma')
const logger = require('./logger')
const { isRedisConfigured, getReadyRedisClient } = require('./redis')
const { cacheRevokedJti, isRevokedJtiCached } = require('./accessTokenRevocation')
const { REVOKED_JTI_PREFIX, REVOKED_SESSION_PREFIX } = require('../constants/auth')
const { ACCESS_TOKEN_COOKIE_NAME } = require('./token')

/** @type {import('socket.io').Server | null} */
let io = null
/** @type {ReturnType<typeof import("./redis").getRedisClient>} */
let redisAdapterSubClient = null
let memoryAdapterWarningShown = false
/** @type {NodeJS.Timeout | null} */
let adapterRetryTimer = null
/** @type {Promise<boolean> | null} */
let adapterAttempt = null
const socketSessions = new WeakMap(/** @type {[import("socket.io").Socket, {token: string, expiresAt: number, timer: NodeJS.Timeout}][]} */ ([]))
const AUTHORIZED_DELIVERY_EVENT = 'trilearn:authorized-delivery'
const socketEventCounts = new Map(/** @type {[string, {count: number, windowStart: number}][]} */ ([]))
const parsePositiveInteger = (/** @type {string | undefined} */ value, /** @type {number} */ fallback) => {
  const parsed = Number.parseInt(String(value ?? ''), 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}
const SOCKET_EVENT_RATE_LIMIT_MAX = parsePositiveInteger(process.env.SOCKET_EVENT_RATE_LIMIT_MAX, 60)
const SOCKET_EVENT_RATE_LIMIT_WINDOW_MS = parsePositiveInteger(process.env.SOCKET_EVENT_RATE_LIMIT_WINDOW_MS, 10_000)
const SOCKET_MAX_HTTP_BUFFER_SIZE = parsePositiveInteger(process.env.SOCKET_MAX_HTTP_BUFFER_SIZE, 1_000_000)
const SOCKET_ADAPTER_RETRY_MS = parsePositiveInteger(process.env.SOCKET_ADAPTER_RETRY_MS, 15_000)
const SOCKET_ADAPTER_CONNECT_TIMEOUT_MS = parsePositiveInteger(process.env.SOCKET_ADAPTER_CONNECT_TIMEOUT_MS, 5_000)

const getRoomName = (/** @type {string} */ userId) => `user:${userId}`

const getSocketAccessSecret = () => {
  const accessSecret = process.env.JWT_ACCESS_SECRET
  if (!accessSecret) {
    throw new Error('JWT_ACCESS_SECRET must be configured')
  }

  return accessSecret
}

const isDevelopmentEnvironment = () => process.env.NODE_ENV === 'development'
const isSocketNoOriginAllowed = () => (
  isDevelopmentEnvironment() &&
  String(process.env.ALLOW_SOCKET_NO_ORIGIN || '').trim().toLowerCase() === 'true'
)

const buildCorsOriginValidator = (/** @type {string[]} */ allowedOrigins = []) => (/** @type {string | undefined} */ origin, /** @type {(error: Error | null, allow?: boolean) => void} */ callback) => {
  if (!origin) {
    return isSocketNoOriginAllowed()
      ? callback(null, true)
      : callback(new Error('Not allowed by CORS'))
  }

  if (allowedOrigins.includes(origin)) {
    return callback(null, true)
  }

  return callback(new Error('Not allowed by CORS'))
}

const resolveSocketToken = (/** @type {import("socket.io").Socket} */ socket) => {
  const authToken = socket.handshake.auth?.token
  if (typeof authToken === 'string' && authToken.trim()) {
    return authToken.trim()
  }

  const authorizationHeader = socket.handshake.headers?.authorization
  if (typeof authorizationHeader === 'string' && authorizationHeader.startsWith('Bearer ')) {
    return authorizationHeader.slice(7).trim()
  }

  const cookieHeader = socket.handshake.headers?.cookie
  if (typeof cookieHeader === 'string' && cookieHeader.trim()) {
    const accessCookie = cookieHeader
      .split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${encodeURIComponent(ACCESS_TOKEN_COOKIE_NAME)}=`))

    if (accessCookie) {
      return decodeURIComponent(accessCookie.slice(ACCESS_TOKEN_COOKIE_NAME.length + 1))
    }
  }

  return null
}

const verifySocketTokenUser = async (/** @type {string} */ token) => {
  const decoded = jwt.verify(token, getSocketAccessSecret())
  if (decoded?.type !== 'access') {
    throw new Error('Invalid token type')
  }
  if (!Number.isFinite(decoded.exp) || !Number.isFinite(decoded.iat)) throw new Error('Invalid token lifetime')

  if (decoded.jti || decoded.sid) {
    if ((decoded.jti && isRevokedJtiCached(decoded.jti)) || (decoded.sid && isRevokedJtiCached(`sid:${decoded.sid}`))) {
      throw new Error('Token has been revoked')
    }

    const redis = await getReadyRedisClient({ context: 'Socket.io access token revocation check' })
    if (!redis && isRedisConfigured()) throw new Error('Access token revocation store is unavailable')
    // Same policy as HTTP: the token's own jti or its whole sign-in session.
    const revocationKeys = [
      ...(decoded.jti ? [`${REVOKED_JTI_PREFIX}${decoded.jti}`] : []),
      ...(decoded.sid ? [`${REVOKED_SESSION_PREFIX}${decoded.sid}`] : [])
    ]
    if (redis && Number(await redis.exists(revocationKeys.length === 1 ? revocationKeys[0] : revocationKeys)) > 0) {
      if (decoded.jti) cacheRevokedJti(decoded.jti)
      throw new Error('Token has been revoked')
    }
  }

  const user = await prisma.user.findUnique({
    where: { id: decoded.id },
    select: {
      id: true,
      role: true,
      isActive: true,
      mustChangePassword: true,
      passwordChangedAt: true,
      sessionsRevokedAt: true,
      deletedAt: true
    }
  })

  if (!user || user.deletedAt || !user.isActive) {
    throw new Error('User is not authorized')
  }

  // Same policy as HTTP: an account still on a temporary password gets no
  // realtime events until the password is changed. This runs at connect,
  // re-authentication and before every delivery.
  if (user.mustChangePassword) {
    throw new Error('Password change required')
  }

  const cutoffReason = getTokenCutoffReason(decoded.iat, user)
  if (cutoffReason === 'PASSWORD_CHANGED') {
    throw new Error('Password was changed. Please log in again.')
  }
  if (cutoffReason === 'SESSIONS_REVOKED') {
    throw new Error('This session has ended. Please log in again.')
  }
  return user
}

/** @param {import('socket.io').Socket} socket @param {string} token */
const bindSocketSession = (socket, token) => {
  const previous = socketSessions.get(socket)
  if (previous) clearTimeout(previous.timer)
  const expiresAt = /** @type {{ exp: number }} */ (jwt.decode(token)).exp * 1000
  const timer = setTimeout(() => {
    if (Date.now() < expiresAt) bindSocketSession(socket, token)
    else socket.disconnect(true)
  }, Math.min(2_147_483_647, Math.max(0, expiresAt - Date.now())))
  timer.unref?.()
  socketSessions.set(socket, { token, expiresAt, timer })
}

// Every replica checks its local subscribers before delivering sensitive data.
/** @param {string} userId @param {string} eventName @param {unknown} payload */
const deliverToLocalUser = async (userId, eventName, payload) => {
  if (!io) return
  await Promise.all(Array.from(io.sockets.sockets.values()).map(async (socket) => {
    if (socket.data.user?.id !== userId) return
    const session = socketSessions.get(socket)
    try {
      if (!session) throw new Error('Authentication required')
      const user = await verifySocketTokenUser(session.token)
      if (socketSessions.get(socket) !== session) return
      if (user.id !== userId || Date.now() >= session.expiresAt) throw new Error('Session expired')
      if (socket.connected) socket.emit(eventName, payload)
    } catch {
      if (socketSessions.get(socket) === session) socket.disconnect(true)
    }
  }))
}

// REDIS-SAVE: in-memory socket limiter, clients mostly listen
/** @param {{maxEvents: number, windowMs: number, now?: () => number, socket?: import("socket.io").Socket | null}} options */
const createSocketEventRateLimiter = ({ maxEvents, windowMs, now = () => Date.now(), socket = null }) => {
  let tokens = maxEvents
  let lastRefillAt = now()

  const refillTokens = () => {
    const currentTime = now()
    const elapsed = currentTime - lastRefillAt
    if (elapsed <= 0) {
      return
    }

    const refillAmount = (elapsed / windowMs) * maxEvents
    tokens = Math.min(maxEvents, tokens + refillAmount)
    lastRefillAt = currentTime
  }

  return {
    consume: (cost = 1) => {
      if (socket?.id) {
        const currentTime = now()
        const current = socketEventCounts.get(socket.id)
        const next = !current || currentTime - current.windowStart >= windowMs
          ? { count: cost, windowStart: currentTime }
          : { ...current, count: current.count + cost }

        socketEventCounts.set(socket.id, next)
        return next.count <= maxEvents
      }

      refillTokens()
      if (tokens < cost) {
        return false
      }

      tokens -= cost
      return true
    }
  }
}

const getSocketPacketPayloadSizeBytes = (/** @type {unknown} */ packet) => {
  if (!Array.isArray(packet)) {
    return 0
  }

  const serializablePacket = typeof packet[packet.length - 1] === 'function'
    ? packet.slice(0, -1)
    : packet

  return Buffer.byteLength(JSON.stringify(serializablePacket), 'utf8')
}

const isSocketPacketWithinSizeLimit = (/** @type {import("socket.io").Event} */ packet, maxBytes = SOCKET_MAX_HTTP_BUFFER_SIZE) => {
  try {
    return getSocketPacketPayloadSizeBytes(packet) <= maxBytes
  } catch {
    return false
  }
}

/**
 * Installs the Redis adapter. Returns whether this instance now shares delivery
 * with the others; false means it should be tried again.
 * @param {import("socket.io").Server} socketServer
 */
const attachRedisAdapter = async (socketServer) => {
  const pubClient = await getReadyRedisClient({ context: 'Socket.io Redis adapter publisher' })
  if (!pubClient) {
    return false
  }

  const subClient = pubClient.duplicate()
  subClient.on('error', (error) => {
    logger.warn(`Warning: Socket.io Redis adapter subscriber error (${error.message})`)
  })

  /** @type {NodeJS.Timeout | undefined} */
  let deadline
  try {
    // A subscriber that never connects must not hold the attempt open: the
    // retry would never be scheduled.
    await Promise.race([
      subClient.connect(),
      new Promise((_resolve, reject) => {
        deadline = setTimeout(() => reject(new Error(`subscriber did not connect within ${SOCKET_ADAPTER_CONNECT_TIMEOUT_MS}ms`)), SOCKET_ADAPTER_CONNECT_TIMEOUT_MS)
        deadline.unref?.()
      })
    ])
    clearTimeout(deadline)
    if (io !== socketServer) {
      // The server closed while this attempt was connecting.
      await subClient.quit().catch(() => subClient.destroy())
      return true
    }
    socketServer.adapter(createAdapter(pubClient, subClient))
    redisAdapterSubClient = subClient
    logger.info('Socket.io Redis adapter installed')
    return true
  } catch (error) {
    clearTimeout(deadline)
    logger.warn(`Warning: Socket.io Redis adapter unavailable, falling back to in-memory adapter (${errorInfo(error).message})`)
    // quit() waits on a connection that may never open; destroy() does not.
    try {
      subClient.destroy()
    } catch {
      // Already closed.
    }
    return false
  }
}

/**
 * Installs the Redis adapter, and keeps trying while Redis is unavailable so an
 * instance that started during an outage joins cross-instance delivery once
 * Redis is back instead of staying local until a restart. One attempt runs at a
 * time, so the instance ends up with a single subscriber.
 * @param {import("socket.io").Server} socketServer
 */
const installRedisAdapter = (socketServer) => {
  if (!isRedisConfigured()) {
    if (!memoryAdapterWarningShown) {
      memoryAdapterWarningShown = true
      logger.warn('Warning: REDIS_URL not set - Socket.io uses the per-process in-memory adapter that is not shared across cluster workers or instances')
    }
    return Promise.resolve(false)
  }
  if (redisAdapterSubClient) return Promise.resolve(true)
  if (adapterAttempt) return adapterAttempt

  adapterAttempt = attachRedisAdapter(socketServer)
    .catch((error) => {
      logger.warn(`Warning: Socket.io Redis adapter installation failed (${errorInfo(error).message})`)
      return false
    })
    .then((installed) => {
      adapterAttempt = null
      if (!installed && io === socketServer && !adapterRetryTimer) {
        adapterRetryTimer = setTimeout(() => {
          adapterRetryTimer = null
          if (io === socketServer) void installRedisAdapter(socketServer)
        }, SOCKET_ADAPTER_RETRY_MS)
        adapterRetryTimer.unref?.()
      }
      return installed
    })
  return adapterAttempt
}

/** @param {{server: import("http").Server, allowedOrigins?: string[]}} options */
const initRealtime = async ({ server, allowedOrigins = [] }) => {
  if (io) {
    return io
  }

  io = new Server(server, {
    path: '/api/v1/socket.io',
    maxHttpBufferSize: SOCKET_MAX_HTTP_BUFFER_SIZE,
    cors: {
      origin: buildCorsOriginValidator(allowedOrigins),
      credentials: true
    }
  })

  // Installed in the background, with retries: HTTP starts listening without
  // waiting on Redis, and this instance delivers locally until it is in.
  void installRedisAdapter(io)
  io.on(AUTHORIZED_DELIVERY_EVENT, (userId, eventName, payload) => {
    void deliverToLocalUser(userId, eventName, payload)
  })

  io.use(async (socket, next) => {
    try {
      const token = resolveSocketToken(socket)
      if (!token) {
        return next(new Error('Authentication required'))
      }

      socket.data.user = await verifySocketTokenUser(token)
      bindSocketSession(socket, token)
      next()
    } catch (error) {
      next(error instanceof Error ? error : new Error(errorInfo(error).message))
    }
  })

  io.on('connection', (socket) => {
    const userId = socket.data.user?.id
    if (!userId) {
      socket.disconnect(true)
      return
    }

    const eventRateLimiter = createSocketEventRateLimiter({
      maxEvents: SOCKET_EVENT_RATE_LIMIT_MAX,
      windowMs: SOCKET_EVENT_RATE_LIMIT_WINDOW_MS,
      socket
    })

    socket.use(async (packet, next) => {
      const eventName = Array.isArray(packet) ? packet[0] : null
      if (eventName === 'disconnect' || eventName === 'disconnecting') {
        return next()
      }

      if (!isSocketPacketWithinSizeLimit(packet)) {
        return next(new Error('Socket event payload is too large.'))
      }

      if (await eventRateLimiter.consume()) {
        return next()
      }

      return next(new Error('Too many socket events, please slow down.'))
    })

    socket.join(getRoomName(userId))

    // REDIS-SAVE: in-memory socket limiter, clients mostly listen
    socket.on('disconnect', () => {
      socketEventCounts.delete(socket.id)
      clearTimeout(socketSessions.get(socket)?.timer)
      socketSessions.delete(socket)
    })

    socket.on('auth:refresh', async (payload, ack) => {
      try {
        const token = typeof payload?.token === 'string' ? payload.token.trim() : ''
        if (!token) {
          throw new Error('Authentication required')
        }

        const nextUser = await verifySocketTokenUser(token)
        if (!socket.connected) return
        if (nextUser.id !== socket.data.user?.id) {
          throw new Error('Cannot switch socket users')
        }

        socket.data.user = nextUser
        bindSocketSession(socket, token)
        if (typeof ack === 'function') {
          ack({ ok: true })
        }
      } catch {
        if (typeof ack === 'function') {
          ack({ ok: false })
        }
        socket.disconnect(true)
      }
    })
  })

  return io
}

const emitToUser = async (/** @type {string} */ userId, /** @type {string} */ eventName, /** @type {unknown} */ payload) => {
  if (!io || !userId) {
    return
  }

  if (redisAdapterSubClient) io.serverSideEmit(AUTHORIZED_DELIVERY_EVENT, userId, eventName, payload)
  await deliverToLocalUser(userId, eventName, payload)
}

const emitNotificationCreated = (/** @type {string} */ userId, /** @type {unknown} */ notification) => {
  return emitToUser(userId, 'notification:new', { notification })
}

const emitNotificationRead = (/** @type {string} */ userId, /** @type {string} */ notificationId, /** @type {Date | string | null} */ readAt, /** @type {number} */ unreadCount) => {
  return emitToUser(userId, 'notification:read', { notificationId, readAt, unreadCount })
}

const emitNotificationsReadAll = (/** @type {string} */ userId, /** @type {Date | string | null} */ readAt) => {
  return emitToUser(userId, 'notification:read-all', { readAt, unreadCount: 0 })
}

const closeRealtime = async () => {
  if (!io) {
    return
  }

  await io.close()
  io = null
  if (adapterRetryTimer) {
    clearTimeout(adapterRetryTimer)
    adapterRetryTimer = null
  }
  if (redisAdapterSubClient) {
    try {
      await redisAdapterSubClient.quit()
    } catch {
      redisAdapterSubClient.destroy()
    } finally {
      redisAdapterSubClient = null
    }
  }
}

module.exports = {
  buildCorsOriginValidator,
  createSocketEventRateLimiter,
  getSocketPacketPayloadSizeBytes,
  isSocketPacketWithinSizeLimit,
  resolveSocketToken,
  verifySocketTokenUser,
  initRealtime,
  closeRealtime,
  emitNotificationCreated,
  emitNotificationRead,
  emitNotificationsReadAll
}
