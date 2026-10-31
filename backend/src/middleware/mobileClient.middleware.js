const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/

const parseSemverCore = (/** @type {string} */ version) => {
  const [core] = String(version || '').split(/[-+]/)
  const parts = core.split('.').map((part) => Number.parseInt(part, 10))

  if (parts.length !== 3 || parts.some((part) => !Number.isInteger(part) || part < 0)) {
    return null
  }

  return parts
}

const compareSemver = (/** @type {string} */ left, /** @type {string} */ right) => {
  const leftParts = parseSemverCore(left)
  const rightParts = parseSemverCore(right)

  if (!leftParts || !rightParts) {
    return null
  }

  for (let index = 0; index < 3; index += 1) {
    if (leftParts[index] > rightParts[index]) return 1
    if (leftParts[index] < rightParts[index]) return -1
  }

  return 0
}

const getMinimumMobileVersion = () => String(process.env.MIN_MOBILE_VERSION || '').trim()

const hasMobileClientHeaders = (/** @type {import('express').Request} */ req) => {
  const clientType = String(req.get('x-client-type') || '').trim().toLowerCase()
  if (clientType !== 'mobile') {
    return false
  }

  const clientVersion = String(req.get('x-client-version') || '').trim()
  const appVersion = String(req.get('x-app-version') || '').trim()

  return SEMVER_PATTERN.test(clientVersion) && SEMVER_PATTERN.test(appVersion)
}

const createMobileClientValidator = (/** @type {{ enforceMinimumVersion: boolean }} */ { enforceMinimumVersion }) => (/** @type {import('express').Request} */ req, /** @type {import('express').Response} */ res, /** @type {import('express').NextFunction} */ next) => {
  const clientType = String(req.get('x-client-type') || '').trim().toLowerCase()
  const appVersion = String(req.get('x-app-version') || '').trim()

  if (clientType !== 'mobile' || !SEMVER_PATTERN.test(appVersion)) {
    return res.status(400).json({ message: 'Missing mobile client headers.' })
  }

  req.mobileAppVersion = appVersion
  if (req.logger && typeof req.logger.child === 'function') {
    req.logger = req.logger.child({ mobileAppVersion: appVersion })
  }

  if (!enforceMinimumVersion) {
    return next()
  }

  const minVersion = getMinimumMobileVersion()
  if (minVersion) {
    const versionComparison = compareSemver(appVersion, minVersion)
    if (versionComparison === null || versionComparison < 0) {
      return res.status(426).json({
        message: 'Please update the TriLearn app',
        minVersion
      })
    }
  }

  return next()
}

const validateMobileClient = createMobileClientValidator({ enforceMinimumVersion: true })

// For routes that only end a session (logout): an outdated app must still be
// able to revoke its credentials, so the minimum-version gate is skipped.
const validateMobileClientHeaders = createMobileClientValidator({ enforceMinimumVersion: false })

module.exports = {
  SEMVER_PATTERN,
  compareSemver,
  hasMobileClientHeaders,
  validateMobileClient,
  validateMobileClientHeaders
}
