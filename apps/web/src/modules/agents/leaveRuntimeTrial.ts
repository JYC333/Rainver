import type { RuntimeTrial } from '@rainver/protocol'
import type { RuntimeTrialSubject } from '../../api/agents'
import { agentsApi } from '../../api/client'
import { pollRead, READ_PENDING } from '../../api/pollRead'
import { ApiRequestError } from '../../api/transport'
import { sessionEpoch } from '../../lib/sessionResidue'

/** A started trial, named as it was started: the Space, Project or Agent on screen may be another by now. */
export interface HeldTrial {
  subject: RuntimeTrialSubject
  id: string
  /** The form that waits for it; leaving gives up this form's part alone. */
  holder: string
  /** The account that started it. Nobody else may stop it, nor be told of it. */
  epoch: number
}

/** How an abandoned trial ended, as far as the person's money goes. Null: another form of theirs goes on with it. */
export type LeftTrial = 'left_may_have_spent' | 'left_not_spent' | 'left_unknown' | null

const CONFIRM_TIMEOUT_MS = 20_000

export const waitForTrial = (subject: RuntimeTrialSubject, id: string, options: { signal?: AbortSignal; timeoutMs: number; intervalMs: number; sessionChanged: string; timedOut: () => Error }): Promise<RuntimeTrial> =>
  pollRead({ ...options, maxIntervalMs: 3000, retryRead: error => !(error instanceof ApiRequestError) || error.status >= 500 },
    signal => agentsApi.getRuntimeTrial(subject, id, { signal }),
    trial => trial.state === 'running' ? READ_PENDING : trial)

/** Stops a trial whose form is gone, and finds out whether its message had already been sent. */
export async function leaveRuntimeTrial({ subject, id, holder, epoch }: HeldTrial): Promise<LeftTrial> {
  if (sessionEpoch() !== epoch) return null
  try {
    if ((await agentsApi.stopRuntimeTrial(subject, id, { holder }))?.still_held) return null
    const ended = await waitForTrial(subject, id, { timeoutMs: CONFIRM_TIMEOUT_MS, intervalMs: 300, sessionChanged: '', timedOut: () => new Error('still running') })
    return ended.may_have_spent ? 'left_may_have_spent' : 'left_not_spent'
  } catch {
    return sessionEpoch() === epoch ? 'left_unknown' : null
  }
}
