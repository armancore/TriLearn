/**
 * The one address account emails link to. FRONTEND_URL may list several
 * browser origins (comma separated) for CORS and CSRF; a link needs exactly one.
 * PUBLIC_APP_URL names it, and without it the first FRONTEND_URL entry is used.
 */
const getPublicAppUrl = () => {
  const configured = String(process.env.PUBLIC_APP_URL || '').trim() ||
    String(process.env.FRONTEND_URL || '').split(',').map((entry) => entry.trim()).find(Boolean) ||
    ''
  return configured.replace(/\/+$/, '')
}

/**
 * Throws when the address links are built from is not a usable http(s) origin.
 * Called at startup so a bad value fails the deploy instead of every email.
 */
const assertPublicAppUrl = () => {
  const value = getPublicAppUrl()
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error('PUBLIC_APP_URL (or the first FRONTEND_URL entry) must be the full web app address, e.g. https://app.example.edu')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('PUBLIC_APP_URL must use http or https')
  }
  if (process.env.NODE_ENV === 'production' && url.protocol !== 'https:') {
    throw new Error('PUBLIC_APP_URL must use https in production')
  }
  return value
}

/**
 * @param {string} pathname
 * @param {Record<string, string>} [params]
 */
const buildPublicAppLink = (pathname, params = {}) => {
  const query = new URLSearchParams(params).toString()
  return `${getPublicAppUrl()}${pathname}${query ? `?${query}` : ''}`
}

module.exports = { getPublicAppUrl, assertPublicAppUrl, buildPublicAppLink }
