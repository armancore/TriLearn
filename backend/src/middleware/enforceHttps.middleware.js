const isHttpsExemptRoute = (/** @type {{ method: string; path: string; }} */ req) => (
  (req.method === 'GET' && req.path === '/health') ||
  (req.method === 'GET' && req.path.startsWith('/api/docs'))
)

// req.secure is proxy-aware: Express sets it from X-Forwarded-Proto only when
// the request arrived through a hop allowed by the app's `trust proxy` setting.
// Reading the raw header here would let any client that reaches the Node
// process directly claim HTTPS by sending the header itself.
const isHttpsRequest = (/** @type {import('express').Request} */ req) => req.secure === true

const enforceHttps = (/** @type {import('express').Request} */ req, /** @type {import('express').Response} */ res, /** @type {import('express').NextFunction} */ next) => {
  if (process.env.NODE_ENV !== 'production' || isHttpsExemptRoute(req) || isHttpsRequest(req)) {
    return next()
  }

  // API clients should receive a deterministic JSON failure instead of a 301/308
  // that could replay unsafe methods or hide reverse-proxy HTTPS misconfiguration.
  return res.status(400).json({ message: 'HTTPS is required' })
}

module.exports = {
  enforceHttps,
  isHttpsExemptRoute,
  isHttpsRequest
}
