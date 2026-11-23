// Caps how many password hashes one process compares at once. bcrypt is
// deliberately slow; without a cap, a burst of logins spread across many
// emails and addresses queues unbounded work. Past the cap a login is refused
// with a retry instead of waiting in line.
const parseLimit = (/** @type {string | undefined} */ value, /** @type {number} */ fallback) => {
  const parsed = Number.parseInt(String(value ?? ''), 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

let inFlight = 0

const getMaxConcurrentPasswordChecks = () => parseLimit(process.env.LOGIN_MAX_CONCURRENT_PASSWORD_CHECKS, 16)

/**
 * Runs `check` if a slot is free. Returns `{ busy: true }` without running it
 * when every slot is taken.
 * @template T
 * @param {() => Promise<T>} check
 * @returns {Promise<{ busy: true } | { busy: false, value: T }>}
 */
const runPasswordCheck = async (check) => {
  if (inFlight >= getMaxConcurrentPasswordChecks()) {
    return { busy: true }
  }

  inFlight += 1
  try {
    return { busy: false, value: await check() }
  } finally {
    inFlight -= 1
  }
}

module.exports = {
  runPasswordCheck,
  getPasswordChecksInFlight: () => inFlight
}
