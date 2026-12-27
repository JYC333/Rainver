import { useConversationScope } from './ConversationScope'
import { useEffect, useState } from 'react'
import { proposalsApi } from '../../api/client'
import { refusalCode } from '../../api/transport'
import { Button } from '../../components/ui/button'
import { ConversationLink as SpaceLink } from './ConversationScope'
import { errMsg } from '../../lib/utils'
import { useAppTranslation } from '../../i18n'
import { acceptRefusalKey } from '../memory/acceptOutcome'
import type { ChatActionPreview } from '../../types/api'
import { GmailApplicationExecutionChoice, gmailApplicationExecutionAcceptable, type GmailApplicationExecutionState } from '../sources/gmail/GmailApplicationExecutionChoice'
import { GmailMonitorMailboxChoice, gmailMonitorMailboxAcceptable, type GmailMonitorMailboxState } from '../sources/gmail/GmailMonitorMailboxChoice'
import { ScheduleRequestChoice, scheduleRequestAcceptable, type ScheduleRequestChoiceState } from './ScheduleRequestChoice'
import { OwnMonitoringStatusPanel } from './OwnMonitoringStatusPanel'
import { INFORMATION_FOLLOW_ACTION, InformationFollowCardDetails, informationFollowOutcome, informationFollowRefusal, informationFollowTitle } from '../information_center/InformationFollowCardDetails'
import { FILE_SHARE_ACTION, FileShareCardDetails, fileShareRefusal } from './FileShareCardDetails'
import type { FileShareCard, InformationFollowCard } from '@rainver/protocol'

export type ActionDecision = 'accept' | 'reject'
/**
 * Owner-only Gmail cards. Their decision is complete on its own (the server runs or records what was accepted);
 * none of them offers the generic "continue to next step", which would start an unrelated Agent follow-up.
 */
const OWNER_GMAIL_CARD_PREFIX = 'source.gmail.'
/** Owner cards that set up application updates: the Agent and model are chosen on the card itself (ADR 0036). */
const APPLICATION_EXECUTION_ACTIONS: ReadonlySet<string> = new Set(['source.gmail.application_updates.propose', 'source.gmail.setup.propose'])
/** A monitor card drafted where others read: its owner chooses the mailbox on the card (never named to the Agent). */
const MONITOR_ACTION = 'source.gmail.monitor.propose'
/** A schedule request for one of the person's own items, drafted where others read: its item is chosen on the card. */
const SCHEDULE_REQUEST_ACTION = 'schedule.request_own'

/*
 * Not AI Elements' `Confirmation`, deliberately.
 *
 * That component is a presentational shell — a title, a request line, an
 * accepted and a rejected state, two buttons. This card is those things plus
 * the part that matters: it reconciles the Run's immutable action snapshot
 * against the live Proposal on mount, so a decision another Room member
 * already made cannot leave a stale pair of buttons for the next person to
 * press. Swapping it would trade that for markup, and pull the AI SDK back
 * into the tree for a component that renders from props.
 */
type ActionDisplayStatus = ChatActionPreview['status'] | 'superseded' | 'expired'

/** One decision-card entry for Room, Project sidecar and direct Agent chat. */
export function ActionPreviewCards({
  previews,
  viewerUserId,
  onDecision,
  testId,
  continueAfterDecision = true,
}: {
  previews: readonly ChatActionPreview[]
  viewerUserId: string | null | undefined
  onDecision?: (preview: ChatActionPreview, action: ActionDecision) => Promise<void>
  testId?: string
  /** Some owners only refresh after a decision; no new Agent turn is implied. */
  continueAfterDecision?: boolean
}) {
  const cards = decidableByViewer(previews, viewerUserId)
  if (cards.length === 0) return null
  return (
    <div className="mt-2 space-y-2" data-testid={testId}>
      {cards.map((preview, index) => preview.owner_view ? (
        // The asking person's own status, only for them (`decidableByViewer`), read live when they open it.
        <OwnMonitoringStatusPanel key={`owner_view:${preview.tool_call_id ?? index}`} projectId={typeof preview.scope?.project_id === 'string' ? preview.scope.project_id : null} />
      ) : (
        <ActionPreviewCard
          key={`${preview.action_id}:${preview.proposal_id ?? index}`}
          preview={preview}
          onDecision={onDecision}
          continueAfterDecision={continueAfterDecision}
          standaloneDecision={(STANDALONE_OWNER_ACTIONS.has(preview.action_id) || (!onDecision && APPLICATION_EXECUTION_ACTIONS.has(preview.action_id)))
            && Boolean(viewerUserId) && preview.decidable_by_user_id === viewerUserId}
        />
      ))}
    </div>
  )
}

/**
 * Owner-only cards decided on their own: the decision does not continue
 * the conversation's Agent turn. An application-update card (ADR 0036) is too
 * where the surface has no decision handler (the direct Agent chat): its Agent,
 * model and revision are chosen and accepted on the card itself, never through
 * a Proposal entry that cannot show them.
 */
const STANDALONE_OWNER_ACTIONS = new Set(['source.gmail.digest.propose', MONITOR_ACTION, FILE_SHARE_ACTION])

/**
 * Completed actions belong to the Run audit; personal proposals stay private. A person's own status panel
 * (`owner_view`) is the one completed entry shown, and only to that person.
 */
export function decidableByViewer(
  previews: readonly ChatActionPreview[],
  viewerUserId: string | null | undefined,
): ChatActionPreview[] {
  return previews.filter(preview => preview.owner_view
    ? Boolean(viewerUserId) && preview.decidable_by_user_id === viewerUserId
    : preview.status !== 'completed'
      && (!preview.decidable_by_user_id || preview.decidable_by_user_id === viewerUserId))
}

function ActionPreviewCard({
  preview,
  onDecision,
  continueAfterDecision,
  standaloneDecision,
}: {
  preview: ChatActionPreview
  onDecision?: (preview: ChatActionPreview, action: ActionDecision) => Promise<void>
  continueAfterDecision: boolean
  standaloneDecision: boolean
}) {
  const scope = useConversationScope()
  const { t } = useAppTranslation()
  const [status, setStatus] = useState<ActionDisplayStatus>(preview.status)
  const [checkingStatus, setCheckingStatus] = useState(Boolean(preview.proposal_id))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pendingPatch, setPendingPatch] = useState(false)
  const [resultMessage, setResultMessage] = useState<string | null>(null)
  const [execution, setExecution] = useState<GmailApplicationExecutionState | null>(null)
  const [executionReload, setExecutionReload] = useState(0)
  const [liveSummary, setLiveSummary] = useState<string | null>(null)
  const [mailbox, setMailbox] = useState<GmailMonitorMailboxState | null>(null)
  const [item, setItem] = useState<ScheduleRequestChoiceState | null>(null)
  // An Information follow card's details, read from its owner's own Proposal: shown localized instead of the summary.
  const [followCard, setFollowCard] = useState<InformationFollowCard | null>(null)
  const [followOutcome, setFollowOutcome] = useState<string | null>(null)
  const followAction = preview.action_id === INFORMATION_FOLLOW_ACTION
  // The file a share card names, read from its owner's own Proposal: the stored preview says only that there is one.
  const [shareCard, setShareCard] = useState<FileShareCard | null>(null)
  const shareAction = preview.action_id === FILE_SHARE_ACTION
  // Owner-only cards decided by their owner alone: the decision never continues the Agent's turn.
  const gmailCard = preview.action_id.startsWith(OWNER_GMAIL_CARD_PREFIX) || preview.action_id === SCHEDULE_REQUEST_ACTION
  const decidable = (standaloneDecision || Boolean(onDecision)) && !pendingPatch && !checkingStatus && status === 'proposed' && Boolean(preview.proposal_id)
  const choosesExecution = decidable && APPLICATION_EXECUTION_ACTIONS.has(preview.action_id) && Boolean(preview.decidable_by_user_id)
  // Accepting needs the configuration and model saved on the card, shown on both levels, and the revision it shows; until
  // the choice is known, while another configuration waits for its model and while a choice is still being saved,
  // nothing can be accepted (the server also refuses any other revision).
  const choosesMailbox = decidable && preview.action_id === MONITOR_ACTION && Boolean(preview.decidable_by_user_id)
  const choosesItem = decidable && preview.action_id === SCHEDULE_REQUEST_ACTION && Boolean(preview.decidable_by_user_id)
  const revision = choosesExecution ? execution?.revision : choosesMailbox && mailbox?.applies ? mailbox.revision : choosesItem ? item?.revision : null
  const acceptBlocked = (choosesExecution && !gmailApplicationExecutionAcceptable(execution)) || (choosesMailbox && !gmailMonitorMailboxAcceptable(mailbox))
    || (choosesItem && !scheduleRequestAcceptable(item))
  const onItem = (next: ScheduleRequestChoiceState) => {
    setItem(next)
    if (next.summary) setLiveSummary(next.summary)
  }
  const onMailbox = (next: GmailMonitorMailboxState) => {
    setMailbox(next)
    if (next.summary) setLiveSummary(next.summary)
  }
  const onExecution = (next: GmailApplicationExecutionState) => {
    setExecution(next)
    // The server redraws the whole card (every part of a combined card) for what is chosen now.
    if (next.summary) setLiveSummary(next.summary)
  }
  const canContinue = !gmailCard && !standaloneDecision && continueAfterDecision && Boolean(onDecision) && (status === 'auto_applied' || status === 'rejected') && !resultMessage
  const appliedDescription = followOutcome ?? (preview.action_id === SCHEDULE_REQUEST_ACTION
    ? t('schedule_rule.request.applied')
    : shareAction
    ? t('mixed_surfaces.file_share.applied')
    : preview.action_id === 'project.propose_definition'
    ? t('mixed_surfaces.action_preview.action_project_definition_saved')
    : preview.action_id === 'inquiry.promote_knowledge'
      ? t('mixed_surfaces.action_preview.action_knowledge_promoted')
      : t('mixed_surfaces.action_preview.action_change_saved'))
  const statusLabels: Record<ActionDisplayStatus, string> = {
    proposed: t('mixed_surfaces.action_preview.status_proposed'),
    auto_applied: t('mixed_surfaces.action_preview.status_auto_applied'),
    completed: t('mixed_surfaces.action_preview.status_completed'),
    failed: t('mixed_surfaces.action_preview.status_failed'),
    rejected: t('mixed_surfaces.action_preview.status_rejected'),
    superseded: t(shareAction ? 'mixed_surfaces.file_share.status_superseded' : 'mixed_surfaces.action_preview.status_superseded'),
    expired: t('mixed_surfaces.action_preview.status_expired'),
  }
  const riskLabel = preview.risk_level === 'low'
    ? t('mixed_surfaces.action_preview.risk_low')
    : preview.risk_level === 'medium'
      ? t('mixed_surfaces.action_preview.risk_medium')
      : preview.risk_level === 'high'
        ? t('mixed_surfaces.action_preview.risk_high')
        : preview.risk_level === 'critical'
          ? t('mixed_surfaces.action_preview.risk_critical')
          : preview.risk_level
            ? t('mixed_surfaces.action_preview.risk_other', { level: preview.risk_level })
            : null

  // Action previews are immutable Run snapshots. Always reconcile them with
  // the live Proposal so another member's decision cannot leave stale buttons.
  useEffect(() => {
    if (!preview.proposal_id) return
    let cancelled = false
    proposalsApi.get(preview.proposal_id, scope).then(proposal => {
      if (cancelled) return
      const live = proposalStatus(proposal)
      setStatus(live);if(proposal.status==='accepted')setResultMessage(null)
      if (followAction) setFollowCard(proposal.information_follow ?? null)
      if (shareAction) setShareCard(proposal.file_share ?? null)
    }).catch(() => { /* retain the auditable snapshot when refresh is unavailable */ })
      .finally(() => {
        if (!cancelled) setCheckingStatus(false)
      })
    return () => { cancelled = true }
  }, [preview.proposal_id, scope, followAction, shareAction])

  const continueAfterDecisionAction = async (action: ActionDecision, applied = appliedDescription) => {
    if (!onDecision) return
    setResultMessage(action === 'accept'
      ? t('mixed_surfaces.action_preview.continuing_after_accept', { action: applied })
      : t('mixed_surfaces.action_preview.continuing_after_reject'))
    try {
      await onDecision(preview, action)
      setResultMessage(action === 'accept'
        ? t('mixed_surfaces.action_preview.continued_after_accept', { action: applied })
        : t('mixed_surfaces.action_preview.continued_after_reject'))
    } catch (continuationError) {
      setResultMessage(null)
      setError(t(action === 'accept' ? 'mixed_surfaces.action_preview.accept_continuation_failed' : 'mixed_surfaces.action_preview.reject_continuation_failed', { error: errMsg(continuationError) }))
    }
  }

  const decide = async (action: ActionDecision) => {
    if (!decidable || !preview.proposal_id || (action === 'accept' && acceptBlocked)) return
    let outcome: string | null = null
    setBusy(true)
    setError(null)
    try {
      if (action === 'accept'){const out=await proposalsApi.accept(preview.proposal_id,{...scope,...(revision?{expectedRevision:revision}:{})});if(out?.result_type==='code_patch_pending'){setPendingPatch(['pending','applying','compensating','compensation_failed'].includes(out.result.status));setResultMessage(t(`mixed_surfaces.code_patch_${out.result.status === 'pending' ? 'queued' : out.result.status}`));return;}
        // HTTP 200 can still be a decision that applied nothing (superseded / expired): show the
        // Proposal's actual state and never continue as if the change took effect.
        const refusal = out ? acceptRefusalKey(out) : null
        if (refusal) { if (!scope.signal?.aborted) { setStatus(proposalStatus(out.proposal)); setResultMessage(t(refusal)) } return }
        // What a follow card actually did (an equivalent topic accepted first, a paused one, an unchanged frequency).
        outcome = followAction ? informationFollowOutcome(out, t) : null
        if (outcome && !scope.signal?.aborted) setFollowOutcome(outcome)}
      else await proposalsApi.reject(preview.proposal_id, scope)
      if (scope.signal?.aborted) return
      setStatus(action === 'accept' ? 'auto_applied' : 'rejected')
      if (!standaloneDecision && !gmailCard) {
        if (continueAfterDecision) await continueAfterDecisionAction(action, outcome ?? appliedDescription)
        else await onDecision?.(preview, action)
      }
    } catch (decisionError) {
      const code = action === 'accept' ? refusalCode(decisionError) : null
      const changed = (choosesExecution || choosesMailbox || choosesItem) && code === 'proposal_revision_changed'
      // A monitor card older than a pause of the same monitor never resumes it: say why and what to do instead.
      setError(changed ? t(choosesItem ? 'schedule_rule.request.card_changed' : 'gmail_ui.execution.card_changed') : choosesMailbox && code === 'gmail_monitor_card_outdated' ? t('gmail_ui.monitors.card_outdated')
        : (followAction ? informationFollowRefusal(code ?? null, t) : shareAction ? fileShareRefusal(code, t) : null) ?? errMsg(decisionError))
      // A refused acceptance of a card chosen on: show it again as it stands now before anything else is accepted.
      if (choosesExecution && action === 'accept') { setExecution(null); setExecutionReload(n => n + 1) }
      if (choosesMailbox && action === 'accept') { setMailbox(null); setExecutionReload(n => n + 1) }
      if (choosesItem && action === 'accept') { setItem(null); setExecutionReload(n => n + 1) }
      // A refused decision (404 after expiry or another member's decision) shows the live state.
      await proposalsApi.get(preview.proposal_id, scope).then(p => { if (!scope.signal?.aborted) setStatus(proposalStatus(p)) }).catch(() => undefined)
    } finally {
      setBusy(false)
    }
  }

  const continueFromDecided = async () => {
    setBusy(true)
    setError(null)
    await continueAfterDecisionAction(status === 'rejected' ? 'reject' : 'accept')
    setBusy(false)
  }

  const description = resultMessage
    ?? (status === 'auto_applied' ? appliedDescription : null)
    ?? (status === 'superseded' ? t(shareAction ? 'mixed_surfaces.file_share.newer_version' : 'mixed_surfaces.action_preview.superseded_description') : null)
    ?? (status === 'expired' ? t('mixed_surfaces.action_preview.expired_description') : null)
  return (
    <div className="rounded-md border border-border bg-background p-3 text-foreground">
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 break-words text-xs font-medium">{preview.action_id === SCHEDULE_REQUEST_ACTION ? t('schedule_rule.request.title') : followCard ? informationFollowTitle(followCard, t) : shareCard ? t('mixed_surfaces.file_share.title', { project: shareCard.project_name }) : preview.title ?? preview.proposal_type ?? preview.action_id}</span>
        <span className="shrink-0 whitespace-nowrap text-[10px] uppercase text-muted-foreground">
          {checkingStatus ? t('mixed_surfaces.action_preview.checking_status') : statusLabels[status]}
        </span>
      </div>
      {followCard ? <InformationFollowCardDetails card={followCard} pending={status === 'proposed'} />
        : shareCard ? <FileShareCardDetails card={shareCard} pending={status === 'proposed'} />
        : (liveSummary ?? preview.summary) && <p className="mt-1 whitespace-pre-line break-words text-xs text-muted-foreground">{liveSummary ?? preview.summary}</p>}
      {choosesExecution && preview.proposal_id && <GmailApplicationExecutionChoice proposalId={preview.proposal_id} scope={scope} onState={onExecution} reloadKey={executionReload} />}
      {choosesMailbox && preview.proposal_id && <GmailMonitorMailboxChoice proposalId={preview.proposal_id} scope={scope} onState={onMailbox} reloadKey={executionReload} />}
      {choosesItem && preview.proposal_id && <ScheduleRequestChoice proposalId={preview.proposal_id} scope={scope} onState={onItem} reloadKey={executionReload} />}
      {riskLabel && <span className="mt-1 block text-[11px] text-muted-foreground">{riskLabel}</span>}
      {decidable && (
        <div className="mt-2 flex gap-2">
          <Button size="sm" disabled={busy || acceptBlocked} onClick={() => decide('accept')}>{t('mixed_surfaces.action_preview.accept')}</Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => decide('reject')}>{t('mixed_surfaces.action_preview.reject')}</Button>
        </div>
      )}
      {canContinue && (
        <div className="mt-2">
          <Button size="sm" variant="outline" disabled={busy} onClick={continueFromDecided}>
            {busy ? t('mixed_surfaces.action_preview.continue_busy') : status === 'rejected' ? t('mixed_surfaces.action_preview.continue_rejected') : t('mixed_surfaces.action_preview.continue_accepted')}
          </Button>
        </div>
      )}
      {pendingPatch && preview.proposal_id && (
        <div className="mt-2 flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={busy} onClick={async () => {
            setBusy(true)
            try {
              const p = await proposalsApi.get(preview.proposal_id!, scope)
              setStatus(proposalStatus(p))
              const active = p.code_patch_decision && ['pending','applying','compensating','compensation_failed'].includes(p.code_patch_decision.status)
              setPendingPatch(Boolean(active))
              setResultMessage(p.status === 'accepted' ? null : p.code_patch_decision ? t(`mixed_surfaces.code_patch_${p.code_patch_decision.status}`) : t('mixed_surfaces.code_patch_queued'))
            } catch (e) { setError(errMsg(e)) } finally { setBusy(false) }
          }}>{t('mixed_surfaces.code_patch_refresh')}</Button>
          <Button size="sm" variant="outline" asChild><SpaceLink to={`/proposals/${preview.proposal_id}`}>{t('mixed_surfaces.action_preview.review_proposal')}</SpaceLink></Button>
        </div>
      )}
      {!onDecision && preview.proposal_id && (
        <SpaceLink className="mt-2 block w-fit text-[11px] text-accent-foreground hover:underline" to={`/proposals/${preview.proposal_id}`}>
          {t('mixed_surfaces.action_preview.review_proposal')}
        </SpaceLink>
      )}
      {description && <p className="mt-2 text-xs text-muted-foreground">{description}</p>}
      {error && <p className="mt-1 text-xs text-destructive">{error}</p>}
    </div>
  )
}

function proposalStatus({ status, expired }: { status: string; expired?: boolean | null }): ActionDisplayStatus {
  if (status === 'pending') return expired ? 'expired' : 'proposed'
  if (status === 'accepted') return 'auto_applied'
  if (status === 'rejected') return 'rejected'
  if (status === 'superseded') return 'superseded'
  return 'failed'
}
