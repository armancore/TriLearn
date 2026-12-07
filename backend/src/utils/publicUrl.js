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
  // Links add their own path and query to it: a query, fragment or sign-in
  // part here would break every one of them.
  if (url.search || url.hash || value.includes('?') || value.includes('#') || url.username || url.password) {
    throw new Error('PUBLIC_APP_URL must be the web app address alone, without a query string, fragment or credentials')
  }
  return value
}

/**
 * @param {string} pathname
 * @param {Record<string, string>} [params]
 */
const buildPublicAppLink = (pathname, params = {}) => {
  const base = getPublicAppUrl()
  const query = new URLSearchParams(params).toString()
  // Startup refuses a missing or unusable address; without one (a script or
  // test that never set it) the link is just its path.
  let url
  try {
    url = new URL(base)
  } catch {
    return `${base}${pathname}${query ? `?${query}` : ''}`
  }
  // The app may live under a path of its own; the link's path goes after it.
  url.pathname = `${url.pathname.replace(/\/+$/, '')}${pathname}`
  url.search = query
  url.hash = ''
  return url.toString()
}

module.exports = { getPublicAppUrl, assertPublicAppUrl, buildPublicAppLink }
