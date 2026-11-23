const REVOKED_JTI_PREFIX = 'trilearn:revoked:jti:'
const USER_ACCESS_JTI_PREFIX = 'trilearn:access:jti:user:'
// Marks a whole sign-in session (refresh-token family) as signed out, so every
// access token minted for it is refused, including one from a concurrent refresh.
const REVOKED_SESSION_PREFIX = 'trilearn:revoked:sid:'

module.exports = {
  REVOKED_JTI_PREFIX,
  USER_ACCESS_JTI_PREFIX,
  REVOKED_SESSION_PREFIX
}
