import { ApiRequestError, isAccountSwitch } from '../../api/transport'

/**
 * Why an Information Center read did not answer, as the page must show it:
 * - `refused`: the session, account or access no longer admits it (401/403/404, another account). Nothing it showed
 *   before may stay on screen.
 * - `retry`: an ordinary failure (offline, 503, timeout): what was verified may stay, and trying again can succeed.
 */
export type ReadFailure = 'refused' | 'retry'

export function readFailure(error: unknown): ReadFailure {
  return isAccountSwitch(error) || (error instanceof ApiRequestError && [401, 403, 404].includes(error.status)) ? 'refused' : 'retry'
}
