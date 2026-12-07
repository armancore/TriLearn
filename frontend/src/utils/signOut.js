import api from './api'

/**
 * Asks the server to end this browser's session, and resolves only when the
 * logout handler itself confirms it. A success from anything in front of it,
 * such as a proxy or a fallback page that never passed the request on, is
 * not a sign-out: it rejects, so the caller keeps offering a retry.
 */
export const requestSignOut = async () => {
  const response = await api.post('/auth/logout')
  if (response?.data?.code !== 'SIGNED_OUT') {
    throw new Error('The server did not confirm the sign-out')
  }
  return response
}
