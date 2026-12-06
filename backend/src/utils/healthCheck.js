const prisma = require('./prisma')
const { getReadyRedisClient, isRedisConfigured } = require('./redis')
const { isPrivateIpv4, isPrivateIpv6, normalizeIpAddress } = require('./network')

const HEALTHCHECK_KEY_HEADER = 'x-health-check-key'
const HEALTHCHECK_KEY_QUERY_PARAM = 'key'
const DEFAULT_HEALTHCHECK_CACHE_TTL_MS = 60_000
const DEFAULT_HEALTHCHECK_TIMEOUT_MS = 5_000
/** @type {{expiresAt: number, error: unknown} | null} */
let cachedHealthCheck = null

const parseCacheTtlMs = () => {
  const configured = Number.parseInt(process.env.HEALTHCHECK_CACHE_TTL_MS || '', 10)
  if (Number.isFinite(configured) && configured >= 0) {
    return configured
  }

  return DEFAULT_HEALTHCHECK_CACHE_TTL_MS
}

const parseTimeoutMs = () => {
  const configured = Number.parseInt(process.env.HEALTHCHECK_TIMEOUT_MS || '', 10)
  if (Number.isFinite(configured) && configured > 0) {
    return configured
  }

  return DEFAULT_HEALTHCHECK_TIMEOUT_MS
}

// A dependency that never answers must still fail the check. node-redis keeps
// reconnecting to an unreachable server, so its connect() never settles on its own.
const withTimeout = async (/** @type {() => Promise<unknown>} */ check, /** @type {string} */ name) => {
  /** @type {NodeJS.Timeout | undefined} */
  let timer
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${name} health check timed out`)), parseTimeoutMs())
  })

  try {
    await Promise.race([check(), timeout])
  } finally {
    clearTimeout(timer)
  }
}

// Headers an edge or proxy uses to report the client it is forwarding.
const CLIENT_ADDRESS_HEADERS = ['x-forwarded-for', 'x-real-ip', 'cf-connecting-ip', 'true-client-ip']

const isPrivateAddress = (/** @type {string} */ ip) => isPrivateIpv4(ip) || isPrivateIpv6(ip)

// req.ip cannot decide this: on Render every request reaches the app from a private
// proxy, and if TRUST_PROXY counts fewer hops than the chain has, req.ip is that
// proxy's address for public clients too. A probe counts as internal only when the
// socket peer and every address any proxy reported are private. Proxies append the
// real client address, so a spoofed header can add private entries but never
// remove the public one.
const isPrivateHealthCheckRequest = (/** @type {import("express").Request} */ req) => {
  const addresses = [req.socket?.remoteAddress]
  for (const header of CLIENT_ADDRESS_HEADERS) {
    const value = req.headers?.[header]
    const values = Array.isArray(value) ? value : [value]
    values.forEach((entry) => addresses.push(...String(entry || '').split(',')))
  }

  const normalized = addresses.map(normalizeIpAddress).filter(Boolean)

  return normalized.length > 0 && normalized.every(isPrivateAddress)
}

const hasValidHealthCheckKey = (/** @type {import("express").Request} */ req) => {
  const configuredKey = String(process.env.HEALTHCHECK_KEY || '').trim()
  if (!configuredKey) {
    return false
  }

  if (String(req.get(HEALTHCHECK_KEY_HEADER) || '').trim() === configuredKey) {
    return true
  }

  // For uptime monitors whose plan cannot send custom headers. /health is mounted
  // before the request logger, so the key in the URL is not written to app logs.
  const queryKey = req.query?.[HEALTHCHECK_KEY_QUERY_PARAM]
  return typeof queryKey === 'string' && queryKey.trim() === configuredKey
}

const isHealthCheckRequestAllowed = (/** @type {import("express").Request} */ req) => {
  if (process.env.NODE_ENV !== 'production') {
    return true
  }

  return isPrivateHealthCheckRequest(req) || hasValidHealthCheckKey(req)
}

const checkPostgres = async () => {
  await prisma.$queryRaw`SELECT 1`
}

const checkRedis = async () => {
  if (!isRedisConfigured()) {
    return
  }

  const redis = await getReadyRedisClient({ context: 'health check' })
  if (!redis) {
    throw new Error('Redis is unavailable')
  }

  await redis.ping()
}

const shouldCheckDependencies = () => (
  process.env.NODE_ENV !== 'test' ||
  String(process.env.HEALTHCHECK_CHECK_DEPENDENCIES || '').trim() === 'true'
)

const runHealthChecks = async () => {
  if (!shouldCheckDependencies()) {
    return
  }

  const cacheTtlMs = parseCacheTtlMs()
  const now = Date.now()
  if (
    cacheTtlMs > 0 &&
    cachedHealthCheck &&
    cachedHealthCheck.expiresAt > now
  ) {
    if (cachedHealthCheck.error) {
      throw cachedHealthCheck.error
    }
    return
  }

  try {
    await withTimeout(checkPostgres, 'Postgres')
    await withTimeout(checkRedis, 'Redis')

    if (cacheTtlMs > 0) {
      cachedHealthCheck = {
        expiresAt: now + cacheTtlMs,
        error: null
      }
    }
  } catch (error) {
    cachedHealthCheck = null
    throw error
  }
}

const healthCheckHandler = async (/** @type {import("express").Request} */ req, /** @type {import("express").Response} */ res) => {
  if (!isHealthCheckRequestAllowed(req)) {
    return res.status(404).json({ message: 'Route not found' })
  }

  try {
    await runHealthChecks()
    return res.json({ status: 'ok' })
  } catch {
    return res.status(503).json({ status: 'unhealthy' })
  }
}

module.exports = {
  DEFAULT_HEALTHCHECK_CACHE_TTL_MS,
  HEALTHCHECK_KEY_HEADER,
  hasValidHealthCheckKey,
  isHealthCheckRequestAllowed,
  runHealthChecks,
  healthCheckHandler
}
