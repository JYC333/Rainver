import { mergeAbortSignals, untilAborted } from '../../lib/mergeAbortSignals'
import { useCallback, useEffect, useRef, useState } from 'react'
import { authorizationRequestsApi, runsApi, type RequestOptions } from '../../api/client'
import type { AuthorizationRequest, Run } from '../../types/api'
import { sessionEpoch } from '../../lib/sessionResidue'
import { errMsg } from '../../lib/utils'
import { runActionActivity } from '../agent_work/localActivity'
import { useLocalActivityReporter } from '../agent_work/useLocalActivity'
import { scopeIdentity, type PanelScope } from '../conversation/scopeIdentity'
import { useRunAccess, type ShownRuns } from './shownRuns'

export type RunAction = { kind: 'stop' | 'resume' | 'abandon'; reason?: string }
  | { kind: 'quota_recovery'; autoContinue: boolean; switchModel?: boolean }
  | { kind: 'approve' | 'reject'; requestId: string }

export interface RunActionExecutionResult {
  ok: boolean
  error?: string
  refreshError?: string
}

/**
 * What a command on a Run lasts as long as, with all that is read, shown and locked for it: the page's access to the
 * Run and, where Runs belong to the page only while something there names them, that (`standing`). It is taken when the
 * command is given and kept with it. The Run's id is no substitute: by the time of an answer it may stand for the same
 * Run come back, which reads and shows for itself.
 */
export type RunTenure = readonly AbortSignal[]
/** The present one, or `null` for a Run that is refused or not the page's. */
export function runTenure(runs: ShownRuns, runId: string, standing?: (runId: string) => AbortSignal | null): RunTenure | null {
  const access = runs.access(runId), named = standing?.(runId)
  return access && named !== null ? named ? [access, named] : [access] : null
}
export const lasts = (tenure: RunTenure) => !tenure.some(signal => signal.aborted)
/** Of a Run that has no tenure: nothing is read, shown or said for it. */
const OVER: RunTenure = [AbortSignal.abort()]

/**
 * Shared execution path for one Run command: issues the canonical endpoint,
 * reports local Agent Work activity, rereads the Run, and separates command
 * failure from reread failure so callers never repeat an applied command.
 *
 * The reread is one of the page's own (`ShownRuns.read`): it shows everywhere the Run does before `onChanged` hears of
 * it, in the same step. The reread and the Agent Work hint last no longer than the `tenure` the command was given under,
 * and neither comes about after it. That takes nothing from the command, which is neither cancelled nor taken back: what
 * was accepted is reported as `ok`, and Agent Work is read anew for it, but no failure is, for nothing is left to show it
 * on. A hint confirmed before the tenure ended waits for its result as ever. A command that outlives the access it was given with
 * (`isScopeCurrent`) neither rereads its Run nor reports.
 */
export async function executeRunAction(
  runs: ShownRuns,
  runId: string,
  action: RunAction,
  options: RequestOptions,
  isScopeCurrent: () => boolean,
  reportActivity: ReturnType<typeof useLocalActivityReporter>,
  onChanged?: (run: Run) => void | Promise<void>,
  tenure: RunTenure = runTenure(runs, runId) ?? OVER,
): Promise<RunActionExecutionResult> {
  // A command belongs to the session it was given in: another account neither rereads its Run nor hears of it.
  const startedIn = sessionEpoch()
  const isCurrent = () => isScopeCurrent() && sessionEpoch() === startedIn
  const held = () => lasts(tenure)
  // The Agent Work row for this exact Run shows the command until it is answered, or until the scope that issued it is
  // discarded (another Run or Space, account change, unmount) or its tenure ends, even while a slow request is still out.
  const kind = runActionActivity(action.kind)
  const activity = kind ? reportActivity({ kind, spaceId: options.spaceId, runId, requestId: 'requestId' in action ? action.requestId : null,
    lifetimes: [options.signal, ...tenure] }) : null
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
      return held() ? { ok: false, error: errMsg(cause) } : { ok: false }
    }
    if (!isCurrent()) return { ok: false }
    // The command is applied. A failed reread is reported separately so the
    // person is not invited to repeat a command that already took effect.
    let confirmed = false
    let refreshError: string | undefined
    if (held()) {
      try {
        let heard: void | Promise<void> = undefined
        await untilAborted([options.signal, ...tenure], signal => runs.read(runId, { ...options, signal }, run => {
          if (!isCurrent()) return
          confirmed = true
          activity?.confirm({ runStatus: run.status })
          heard = onChanged?.(run)
        }), () => undefined)
        await heard
      } catch (cause) {
        if (held()) refreshError = errMsg(cause)
      }
    }
    // A scope discarded or aborted while the reread was out (another Run or Space, an
    // account change, unmount) no longer owns this command's feedback: the hint ends in
    // `finally` rather than a late answer confirming it. While current, the accepted command
    // confirms the hint even when the reread failed; the reread only adds the status it saw. Whether
    // the hint is still there to confirm is its own to know (`LocalActivityStart.lifetimes`).
    if (!isCurrent()) return { ok: false }
    if (!confirmed) activity?.confirm({ runStatus: null })
    return { ok: true, refreshError }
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

/** The command of a control given last, and what is said of it. */
interface GivenCommand { readonly tenure: RunTenure; readonly busy: RunAction | null; readonly error: string | null; readonly refreshError: string | null }

/**
 * Run commands shared by the detail page and conversation controls. They end with the access they were given with
 * (`scopeIdentity`), also where the scope's signal lives on, and the next ones start afresh. So they do for a Run
 * refused and given back meanwhile (`RunTenure`), which leaves the command alone but nothing of it on the control.
 * `runs` is the page the Run is shown on: the reread after a command lands there.
 */
export function useRunActions(runs: ShownRuns, runId: string, scope: PanelScope, onChanged: (run: Run) => void | Promise<void>) {
  const [given, setGiven] = useState<GivenCommand | null>(null)
  const generation = useRef(0)
  /** Those not answered yet. Only the one whose tenure lasts keeps another from being given. */
  const pending = useRef(new Map<AbortController, RunTenure>())
  const changed = useRef(onChanged)
  changed.current = onChanged
  const identity = `${scopeIdentity(scope)}:${runId}`
  const currentIdentity = useRef(identity)
  currentIdentity.current = identity
  const reportActivity = useLocalActivityReporter()
  useRunAccess(runs, runId)

  useEffect(() => {
    setGiven(null)
    return () => {
      generation.current += 1
      for (const controller of pending.current.keys()) controller.abort()
      pending.current.clear()
    }
  }, [identity, scope.signal])

  const perform = useCallback(async (action: RunAction): Promise<boolean> => {
    const tenure = runTenure(runs, runId)
    if (!runId || !tenure || [...pending.current.values()].some(lasts) || scope.signal?.aborted) return false
    const token = generation.current
    const controller = new AbortController()
    pending.current.set(controller, tenure)
    const options = { ...scope, signal: mergeAbortSignals(scope.signal, controller.signal) }
    const current = () => !options.signal?.aborted && generation.current === token && currentIdentity.current === identity
    setGiven({ tenure, busy: action, error: null, refreshError: null })
    let said: Pick<GivenCommand, 'error' | 'refreshError'> = { error: null, refreshError: null }
    try {
      const outcome = await executeRunAction(runs, runId, action, options, current, reportActivity, run => changed.current(run), tenure)
      said = { error: outcome.error ?? null, refreshError: outcome.refreshError ?? null }
      return outcome.ok
    } finally {
      pending.current.delete(controller)
      // One given since, to the Run come back, has its own to say.
      if (current()) setGiven(now => now?.tenure === tenure ? { tenure, busy: null, ...said } : now)
      controller.abort()
    }
  }, [runs, runId, scope, identity, reportActivity])
  const shown = given && lasts(given.tenure) ? given : null
  return {
    perform,
    busy: shown?.busy ?? null,
    error: shown?.error ?? null,
    /** The command succeeded, but rereading the Run afterwards failed. */
    refreshError: shown?.refreshError ?? null,
  }
}
