const net = require('net')

const normalizeIpAddress = (/** @type {unknown} */ value) => String(value || '').trim().toLowerCase().replace(/^::ffff:/, '')

const parseIpv4Octets = (/** @type {string} */ hostname) => {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) {
    return null
  }

  const octets = hostname.split('.').map((/** @type {string} */ segment) => Number.parseInt(segment, 10))
  if (octets.some((/** @type {number} */ segment) => segment < 0 || segment > 255)) {
    return null
  }

  return octets
}

const isPrivateIpv4 = (/** @type {string} */ hostname) => {
  const octets = parseIpv4Octets(hostname)
  if (!octets) {
    return false
  }

  const [first, second] = octets

  return first === 10 ||
    first === 127 ||
    first === 169 && second === 254 ||
    first === 172 && second >= 16 && second <= 31 ||
    first === 192 && second === 168
}

/**
 * Whether `hostname` is an IPv6 address (bracketed or not) in a loopback,
 * unspecified, unique-local (fc00::/7) or link-local (fe80::/10) range, or an
 * IPv4-mapped address of a private IPv4 one. Anything that is not an IPv6
 * address, such as a host name that happens to start with "fd" or "fe8",
 * is not.
 * @param {string} hostname
 */
const isPrivateIpv6 = (hostname) => {
  const normalized = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase()
  if (!net.isIPv6(normalized)) return false
  if (normalized === '::1' || normalized === '::') return true

  const mapped = normalized.match(/^::ffff:(.+)$/)
  if (mapped) {
    const tail = mapped[1]
    if (net.isIPv4(tail)) return isPrivateIpv4(tail)
    const groups = tail.split(':').map((group) => Number.parseInt(group, 16))
    if (groups.length === 2 && groups.every((group) => Number.isInteger(group))) {
      const [high, low] = groups
      return isPrivateIpv4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`)
    }
    return false
  }

  const firstGroup = Number.parseInt(normalized.split(':')[0] || '0', 16)
  return (firstGroup & 0xfe00) === 0xfc00 || (firstGroup & 0xffc0) === 0xfe80
}

module.exports = {
  normalizeIpAddress,
  parseIpv4Octets,
  isPrivateIpv4,
  isPrivateIpv6
}
