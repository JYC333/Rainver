import { mergeAbortSignals } from '../../lib/mergeAbortSignals'
import { useCallback, useEffect, useRef, useState } from 'react'
import { authorizationRequestsApi, runsApi, type RequestOptions } from '../../api/client'
import type { AuthorizationRequest, Run } from '../../types/api'
import { errMsg } from '../../lib/utils'
import { runActionActivity } from '../agent_work/localActivity'
import { useLocalActivityReporter } from '../agent_work/useLocalActivity'

export type RunAction = { kind: 'stop' | 'resume' | 'abandon'; reason?: string }
  | { kind: 'quota_recovery'; autoContinue: boolean; switchModel?: boolean }
  | { kind: 'approve' | 'reject'; requestId: string }

export interface RunActionExecutionResult {
  ok: boolean
  run?: Run
  error?: string
  refreshError?: string
}

/**
 * Shared execution path for one Run command: issues the canonical endpoint,
 * reports local Agent Work activity, rereads the Run, and separates command
 * failure from reread failure so callers never repeat an applied command.
 */
export async function executeRunAction(
  runId: string,
  action: RunAction,
  options: RequestOptions,
  isCurrent: () => boolean,
  reportActivity: ReturnType<typeof useLocalActivityReporter>,
  onChanged?: (run: Run) => void | Promise<void>,
): Promise<RunActionExecutionResult> {
  // The Agent Work row for this exact Run shows the command until it is answered.
  const kind = runActionActivity(action.kind)
  const activity = kind ? reportActivity({ kind, spaceId: options.spaceId, runId, requestId: 'requestId' in action ? action.requestId : null }) : null
  // The hint lives no longer than the scope that issued it: a discarded or aborted scope (another
  // Run or Space, account change, unmount) ends it at once, even while a slow request is still out.
  if (activity) options.signal?.addEventListener('abort', activity.end, { once: true })
  try {
    try {
      switch (action.kind) {
        case 'stop': await runsApi.requestStop(runId, options); break
        case 'quota_recovery':
          if (action.switchModel) await runsApi.quotaRecovery(runId, action.autoContinue, options, true)
          else await runsApi.quotaRecovery(runId, action.autoContinue, options)
          break
        case 'resume': await runsApi.resume(runId, options); break
        case 'abandon': await runsApi.abandon(runId, { reason: action.reason }, options); break
        // Authorization reconciliation queues the Run itself. Never also call resume.
        case 'approve': await authorizationRequestsApi.approve(action.requestId, options); break
        case 'reject': await authorizationRequestsApi.reject(action.requestId, options); break
      }
    } catch (cause) {
      return { ok: false, error: errMsg(cause) }
    }
    if (!isCurrent()) return { ok: false }
    // The command is applied. A failed reread is reported separately so the
    // person is not invited to repeat a command that already took effect.
    let confirmedStatus: string | null = null
    let updatedRun: Run | undefined
    let refreshError: string | undefined
    try {
      const run = await runsApi.get(runId, options)
      confirmedStatus = run.status
      updatedRun = run
      if (isCurrent()) await onChanged?.(run)
    } catch (cause) {
      refreshError = errMsg(cause)
    }
    // A scope discarded or aborted while the reread was out (another Run or Space, an
    // account change, unmount) no longer owns this command's feedback: the hint ends in
    // `finally` rather than a late answer confirming it. While current, the accepted command
    // confirms the hint even when the reread failed; the reread only adds the status it saw.
    if (!isCurrent()) return { ok: false }
    activity?.confirm({ runStatus: confirmedStatus })
    return { ok: true, run: updatedRun, refreshError }
  } finally {
    // Failure or abandonment: the row returns to what the server last said.
    activity?.end()
  }
}

/** Authorization holds are reconciled by their own endpoint, never generic resume. */
export function hasRunAuthorizationPause(run: Run, requests: readonly AuthorizationRequest[]): boolean {
  const id = run.error_json?.authorization_request_id
  return Boolean((typeof id === 'string' && id.trim()) || requests.some(request => request.status === 'pending'))
}

/**
 * Who may decide a request in this view. A sensitive plugin-data request is the
 * data owner's alone (ADR 0030); every other request stays a Space owner's.
 * Without an acting person the server decides and refuses as needed.
 */
export function canDecideAuthorization(request: AuthorizationRequest, scope: { actionUserId?: string | null; actionRole?: string | null }): boolean {
  if (!scope.actionUserId) return true
  if (request.approver === 'data_owner') return scope.actionUserId === request.instructed_by_user_id
  return scope.actionRole === 'owner'
}

/** Run commands shared by the detail page and conversation controls. */
export function useRunActions(runId: string, scope: RequestOptions, onChanged: (run: Run) => void | Promise<void>) {
  const [busy, setBusy] = useState<RunAction | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** The command succeeded, but rereading the Run afterwards failed. */
  const [refreshError, setRefreshError] = useState<string | null>(null)
  const generation = useRef(0)
  const pending = useRef<AbortController | null>(null)
  const changed = useRef(onChanged)
  changed.current = onChanged
  const identity = `${scope.spaceId ?? ''}:${runId}`
  const currentIdentity = useRef(identity)
  currentIdentity.current = identity
  const reportActivity = useLocalActivityReporter()

  useEffect(() => {
    setBusy(null)
    setError(null)
    setRefreshError(null)
    return () => {
      generation.current += 1
      pending.current?.abort()
      pending.current = null
    }
  }, [identity, scope.signal])

  const perform = useCallback(async (action: RunAction): Promise<boolean> => {
    if (!runId || pending.current || scope.signal?.aborted) return false
    const token = generation.current
    const controller = new AbortController()
    pending.current = controller
    const options = { ...scope, signal: mergeAbortSignals(scope.signal, controller.signal) }
    const current = () => !options.signal?.aborted && generation.current === token && currentIdentity.current === identity
    setBusy(action)
    setError(null)
    setRefreshError(null)
    try {
      const outcome = await executeRunAction(runId, action, options, current, reportActivity, run => changed.current(run))
      if (current()) {
        if (outcome.error) setError(outcome.error)
        if (outcome.refreshError) setRefreshError(outcome.refreshError)
      }
      return outcome.ok
    } finally {
      if (pending.current === controller) pending.current = null
      if (current()) setBusy(null)
      controller.abort()
    }
  }, [runId, scope, identity, reportActivity])
  return { perform, busy, error, refreshError }
}
