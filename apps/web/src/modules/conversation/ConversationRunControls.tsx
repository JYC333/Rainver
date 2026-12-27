import {TurnWorkspaceSummary} from './TurnWorkspaceSummary'
import { useRunAccess, useShownRun, useShownRuns } from '../runs/shownRuns'
import { canDecideAuthorization, hasRunAuthorizationPause, useRunActions } from '../runs/useRunActions'
import { RunQuotaRecoveryControls, runQuotaRecovery } from '../runs/RunQuotaRecoveryControls'
import { RuntimeFailureNotice } from '../runs/RuntimeFailureNotice'
import { POLICY_APPROVER_MAX_RISK, POLICY_RISK_LEVEL_VALUES, PolicyRiskLevelEnum, RUN_TERMINAL_STATUS_VALUES } from '@rainver/protocol'
import { ConversationScope, useConversationScope } from './ConversationScope'
import { createContext, useEffect, useMemo, useState } from 'react'
import { Loader2, RefreshCw, Square } from 'lucide-react'
import { runsApi } from '../../api/client'
import type { AuthorizationRequest, Run } from '../../types/api'
import { Button } from '../../components/ui/button'
import { useAppTranslation } from '../../i18n'

const TERMINAL_RUN_STATUSES = new Set<string>(RUN_TERMINAL_STATUS_VALUES)
/** Presentation deduplication only; every action still rechecks its own Run. */
export const PresentedRunDecisions = createContext<ReadonlySet<string>>(new Set())

type RunControlsProps = Parameters<typeof ConversationRunControlsContent>[0]

/** One Run's controls, in a conversation or a work's detail. The Run is the page's own (`ShownRuns`): what is done or read here shows everywhere on it. */
export function ConversationRunControls(props: RunControlsProps & { spaceId?: string }) {
  const key = `${props.spaceId ?? props.run?.space_id ?? ''}:${props.runId}`
  return <ConversationScope key={key} spaceId={props.spaceId ?? props.run?.space_id} onPage><ReadableRunControls key={key} {...props} /></ConversationScope>
}

/** A Run the page was refused has no controls: they end, with every read, command and message of theirs, and say why. */
function ReadableRunControls(props: RunControlsProps) {
  const { t } = useAppTranslation()
  const access = useRunAccess(useShownRuns(useConversationScope()), props.runId)
  if (!access) return <p role="status" className="mt-2 text-xs text-muted-foreground" data-testid={`conversation-run-refused-${props.runId}`}>{t('conversation_ui.surface.details_withheld')}</p>
  return <ConversationRunControlsContent {...props} />
}

function ConversationRunControlsContent({
  runId,
  run: suppliedRun,
  projectId,
  onRetry,
  turnFailed = false,
  turnSettled = false,
  retryBlocked,
  agentLabel,
  showStatus = true,
  onChanged,
  onDecisionDisplayed,
  reviewOnly = false,
  workspaceSummary = true,
}: {
  runId: string
  run?: Run | null
  projectId?: string | null
  /** The containing surface supplies retry unless readOnly or delegated; Run standing is separate. */
  onRetry?: (runId: string) => Promise<void>
  /**
   * The server settled this Run's turn as failed. Retry runs only a Run whose
   * execution failed (the server's rule too); a turn that failed after its Run
   * completed — its reply was not delivered — says why it is not offered.
   */
  turnFailed?: boolean
  turnSettled?: boolean
  /**
   * A Room retry dispatches the person's whole message again, so it is offered
   * only when every Run of it failed (the server's rule too): `completed` when
   * another recipient carried its instruction out, `unsettled` while another
   * has not been seen failed.
   */
  retryBlocked?: 'completed' | 'unsettled'
  /** Whose Run these controls belong to, when one message started several. */
  agentLabel?: string
  /** Room Agent turns already state their own progress beside the work. */
  showStatus?: boolean
  onChanged?: () => void | Promise<void>
  /** The decision this Run waits for is on the screen, read under the present access, with these pending authorizations (possibly none). */
  onDecisionDisplayed?: (runId: string, authorizationIds: string[]) => void
  /** Background and detail surfaces reuse decisions without nesting workspaces. */
  reviewOnly?: boolean
  /** False where the surrounding surface shows one summary for a whole turn group. */
  workspaceSummary?: boolean
}) {
  const scope = useConversationScope()
  const { t } = useAppTranslation()
  const runs = useShownRuns(scope)
  const run = useShownRun(runs, runId, suppliedRun)
  /** Raised to ask again for what could not be read. */
  const [attempt, setAttempt] = useState(0)
  const actions = useRunActions(runs, runId, scope, () => onChanged?.())
  const stopping = actions.busy?.kind === 'stop'
  const [retrying, setRetrying] = useState(false)
  const [retryError, setRetryError] = useState<string | null>(null)

  // What is read here belongs to one asking: this access, this Run, this pause of it, this attempt. An answer is
  // that of the asking it carries, so the render that brings another has none, and neither draws nor reports one.
  const missing = !run
  const reading = useMemo(() => ({ runs, runId, scope, attempt }), [runs, runId, scope, attempt])
  const [unread, setUnread] = useState<object>()
  useEffect(() => {
    if (!missing || !reading.runId) return
    let active = true
    void reading.runs.read(reading.runId, reading.scope).catch(() => { if (active && !reading.scope.signal?.aborted) setUnread(reading) })
    return () => { active = false }
  }, [missing, reading])
  const runLoadError = missing && unread === reading

  const pausedOn = run?.status === 'waiting_for_review' ? String(run.error_json?.authorization_request_id ?? '') : null
  const asking = useMemo(() => pausedOn === null ? null : { runId, scope, pausedOn, attempt }, [runId, scope, pausedOn, attempt])
  /** `null` could not be read. */
  const [answer, setAnswer] = useState<{ asking: object; requests: AuthorizationRequest[] | null }>()
  useEffect(() => {
    if (!asking) return
    let active = true
    const land = (requests: AuthorizationRequest[] | null) => { if (active && !asking.scope.signal?.aborted) setAnswer({ asking, requests }) }
    void runsApi.authorizationRequests(asking.runId, asking.scope).then(land, () => land(null))
    return () => { active = false }
  }, [asking])
  const requests = asking && answer?.asking === asking ? answer.requests : undefined
  const authorizationError = requests === null
  /** The decision as it stands on the screen; what is drawn and what is reported as displayed are both this. */
  const decision = useMemo(() => requests ? { requests, pending: requests.filter(request => request.status === 'pending') } : null, [requests])
  useEffect(() => {
    if (decision) onDecisionDisplayed?.(runId, decision.pending.map(request => request.id))
  }, [decision, onDecisionDisplayed, runId])

  // A Run being cancelled is followed closely; one its surroundings do not supply is kept current from here.
  const pollInterval = !run || TERMINAL_RUN_STATUSES.has(run.status) ? null
    : run.status === 'cancelling' ? 700
    : suppliedRun ? null : 2000
  useEffect(() => pollInterval === null ? undefined : runs.follow(runId, pollInterval, scope), [pollInterval, runId, scope, runs])

  const standing = !scope.actionUserId || Boolean(run && (run.owner_user_id === scope.actionUserId || run.instructed_by_user_id === scope.actionUserId))
  // UI eligibility only; owning endpoints reauthorize every command.
  const risk = PolicyRiskLevelEnum.safeParse(run?.error_json?.risk_level)
  const ceiling = scope.actionRole ? POLICY_APPROVER_MAX_RISK[scope.actionRole] : undefined
  const riskAllowed = risk.success && ceiling !== undefined
    && POLICY_RISK_LEVEL_VALUES.indexOf(risk.data) <= POLICY_RISK_LEVEL_VALUES.indexOf(ceiling)
  const canResume = !scope.actionUserId || (run?.error_json?.supervisor_review === true ? standing : riskAllowed)
  const authorizationPause = Boolean(run && decision && hasRunAuthorizationPause(run, decision.requests))
  const terminal = Boolean(run && TERMINAL_RUN_STATUSES.has(run.status))
  const active = Boolean(run && !terminal && !turnSettled)
  const stopError = actions.error
  const stop = async () => { if (active) await actions.perform({ kind: 'stop' }) }
  const retry = async () => {
    if (!onRetry || retrying) return
    setRetrying(true)
    setRetryError(null)
    try {
      await onRetry(runId)
    } catch (error) {
      if (scope.signal?.aborted) return
      setRetryError(error instanceof Error ? error.message : t('conversation_ui.run.retry_failed'))
    } finally {
      setRetrying(false)
    }
  }

  const showStandaloneLabel = Boolean(agentLabel && (active || run?.status === 'failed' || run?.status === 'cancelled'))
  return <div className="mt-2 w-full min-w-0 max-w-full space-y-2 empty:hidden" data-testid={`conversation-run-controls-${runId}`}>
    {showStandaloneLabel && <div className="text-[11px] font-medium text-muted-foreground">{agentLabel}</div>}
    {run && !reviewOnly && <RunQuotaRecoveryControls run={run} scope={scope} canControl={standing} onChanged={() => onChanged?.()} />}
    {run && <RuntimeFailureNotice key={`${run.space_id}:${run.id}`} run={run} flat={reviewOnly} />}
    {reviewOnly && typeof run?.contract_snapshot_json?.workspace_integration_id === 'string' && <p className="text-xs text-muted-foreground">{t('conversation_ui.run.background_repair')}</p>}
    {reviewOnly && run && ['queued','running'].includes(run.status) && <p role="status" className="text-xs text-muted-foreground">{t(run.status === 'queued' ? 'conversation_ui.run.queued' : 'conversation_ui.run.working')}</p>}
    {run?.status === 'waiting_for_review' && run.error_json?.supervisor_review === true && <p role="status" className="text-xs text-muted-foreground">{t('conversation_ui.run.execution_review')}</p>}
    {(authorizationError || runLoadError) && <div role="alert" className="flex flex-wrap items-center gap-2 text-xs text-destructive">{t('conversation_ui.run.actions_unavailable')}<Button size="sm" variant="outline" onClick={() => setAttempt(value => value + 1)}>{t('conversation_ui.run.reload_actions')}</Button></div>}
    {active && standing && !reviewOnly && run?.status !== 'waiting_for_review' && (
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground" role="status" aria-live="polite">
        {showStatus && !runQuotaRecovery(run!) && <span>{stopping || run?.status === 'cancelling' ? t('conversation_ui.run.stopping') : run?.status === 'queued' ? t('conversation_ui.run.queued') : run?.status === 'waiting_for_dependency' ? t('conversation_ui.run.waiting_previous') : t('conversation_ui.run.working')}</span>}
        <Button type="button" size="sm" variant="outline" className="h-7 pointer-coarse:min-h-[44px]" disabled={Boolean(actions.busy) || run?.status === 'cancelling'} onClick={() => void stop()}>
          <Square className="mr-1 size-3" />{t('conversation_ui.run.stop')}
        </Button>
        {stopError && <span className="text-destructive" role="alert">{stopError}</span>}
      </div>
    )}
    {run?.status === 'waiting_for_review' && <div className="flex flex-wrap gap-2">
      {decision?.pending.map(request => { const gmail = request.action_id === 'source.gmail.mail.read' ? gmailConsentCard(request) : null; return <div key={request.id} className="space-y-1"><p className="text-xs">{request.reason}</p>{gmail && <GmailConsentScope card={gmail} />}{canDecideAuthorization(request, scope) ? <div className="flex gap-2">
        {(gmail === null || gmail.approvable === true) && <Button size="sm" disabled={Boolean(actions.busy)} onClick={() => void actions.perform({ kind: 'approve', requestId: request.id })}>{t('conversation_ui.run.approve')}</Button>}
        <Button size="sm" variant="outline" disabled={Boolean(actions.busy)} onClick={() => void actions.perform({ kind: 'reject', requestId: request.id })}>{t('conversation_ui.run.reject')}</Button>
      </div> : <p className="text-xs text-muted-foreground">{t(request.approver === 'data_owner' ? 'conversation_ui.run.no_data_owner_authority' : 'conversation_ui.run.no_authorization_authority')}</p>}</div> })}
      {decision && canResume && !authorizationPause && <Button size="sm" disabled={Boolean(actions.busy)} onClick={() => void actions.perform({ kind: 'resume' })}>{t(run.error_json?.supervisor_review === true ? 'conversation_ui.run.retry_execution' : 'conversation_ui.run.resume')}</Button>}
      {scope.actionUserId && decision && !canResume && run.error_json?.supervisor_review !== true && !authorizationPause && <p className="text-xs text-muted-foreground">{risk.success
        ? t('conversation_ui.run.approval_required', { risk: t(`conversation_ui.run.risk.${risk.data}`) })
        : t('conversation_ui.run.approval_risk_missing')}</p>}
    </div>}
    {scope.actionUserId && standing && decision && !authorizationPause && <Button size="sm" variant="outline" disabled={Boolean(actions.busy)} onClick={() => void actions.perform({ kind: 'abandon' })}>{t('conversation_ui.run.abandon')}</Button>}
    {scope.actionUserId && !standing && active && <p className="text-xs text-muted-foreground">{t('conversation_ui.run.no_run_authority')}</p>}
    {stopError && (!active || reviewOnly || run?.status === 'waiting_for_review') && <p className="text-xs text-destructive" role="alert">{stopError}</p>}
    {actions.refreshError && <p className="text-xs text-muted-foreground" role="status">{t('conversation_ui.run.refresh_failed', { message: actions.refreshError })}</p>}
    {run?.status === 'cancelled' && <p className="text-xs text-muted-foreground">{t('conversation_ui.run.cancelled')}</p>}
    {run?.status === 'failed' && onRetry && retryBlocked === 'completed' && <p className="text-xs text-muted-foreground" role="status">{t('conversation_ui.run.batch_completed_not_retried')}</p>}
    {run?.status === 'failed' && onRetry && !retryBlocked && (
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" className="h-7" disabled={retrying} onClick={() => void retry()}>
          {retrying ? <Loader2 className="mr-1 size-3 animate-spin" /> : <RefreshCw className="mr-1 size-3" />}{t('conversation_ui.run.retry')}
        </Button>
        {retryError && <span className="text-xs text-destructive" role="alert">{retryError}</span>}
      </div>
    )}
    {turnFailed && onRetry && (run?.status === 'succeeded' || run?.status === 'degraded') && <p className="text-xs text-muted-foreground" role="status">{t('conversation_ui.run.completed_not_retried')}</p>}
    {terminal && run && !reviewOnly && workspaceSummary && <TurnWorkspaceSummary runs={[run]} projectId={projectId} />}
  </div>
}

type GmailConsentCard = { approvable: true; mailbox: string; project: string; sharesResults: boolean } | { approvable: false; reason: 'superseded' | 'changed' } | { approvable: null }

/**
 * A Gmail consent card shows exactly what its approval writes (ADR 0033): the mailbox and Project frozen
 * when the Agent asked. Whether it can still be approved is the server's projection (`consent_state`), sent
 * to the owner alone; a card made under the earlier per-turn consent, or whose mailbox, Project or Run no
 * longer holds, can only be rejected (the server refuses its approval too). Anyone else gets no state and
 * decides nothing here.
 */
function gmailConsentCard(request: AuthorizationRequest): GmailConsentCard {
  if (request.consent_state === 'superseded') return { approvable: false, reason: 'superseded' }
  if (request.consent_state === 'ended') return { approvable: false, reason: 'changed' }
  const target = request.consent_target
  if (request.consent_state !== 'approvable' || !target) return { approvable: null }
  if (!target.mailbox_email || !target.project_name) return { approvable: false, reason: 'changed' }
  return { approvable: true, mailbox: target.mailbox_email, project: target.project_name, sharesResults: target.purpose === 'project_results' }
}

function GmailConsentScope({ card }: { card: GmailConsentCard }) {
  const { t } = useAppTranslation()
  if (card.approvable === false) return <p className="text-xs text-muted-foreground">{t(card.reason === 'superseded' ? 'conversation_ui.run.gmail_read_superseded' : 'conversation_ui.run.gmail_read_changed')}</p>
  return <>
    {card.approvable && <p className="text-xs font-medium">{t('conversation_ui.run.gmail_read_target', { mailbox: card.mailbox, project: card.project })}</p>}
    <p className="text-xs text-muted-foreground">{t('conversation_ui.run.gmail_read_scope')}</p>
    {card.approvable && card.sharesResults && <p className="text-xs text-muted-foreground">{t('conversation_ui.run.gmail_results_scope')}</p>}
  </>
}
