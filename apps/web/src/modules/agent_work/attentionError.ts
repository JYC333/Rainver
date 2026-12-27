import { ApiRequestError } from '../../api/client'

export type AttentionError = 'denied' | 'offline' | 'failed'
export function failureKind(error: unknown): AttentionError {
  // 409 is `account_switched`: this tab's account is no longer the browser's, and retrying cannot change that.
  // A 401 is being checked against /me. Keep reconnecting unless AuthProvider
  // confirms sign-out and unmounts the stream.
  if (error instanceof ApiRequestError && [403, 404, 409].includes(error.status)) return 'denied'
  return !navigator.onLine || error instanceof TypeError ? 'offline' : 'failed'
}
