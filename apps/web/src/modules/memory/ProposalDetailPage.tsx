import { sourceWorkPath } from '../agent_work/workLinks'
import { useCallback, useEffect, useMemo, useState, useRef, useSyncExternalStore } from 'react'
import { useMountedSession } from '../../hooks/useMountedSession'
import { registerInMemoryResidue, sessionEpoch } from '../../lib/sessionResidue'
import { useLocation, useParams } from 'react-router-dom'
import { SpaceLink as Link, useSpaceNavigate } from '../../core/spaceNav'
import { spacePath } from '../../core/spacePath'
import { ArrowLeft } from 'lucide-react'
import { toast } from 'sonner'
import { proposalsApi } from '../../api/client'
import { useSpace } from '../../contexts/SpaceContext'
import { errMsg } from '../../lib/utils'
import type { Proposal, ProposalAcceptOut } from '../../types/api'
import { Card } from '../../components/ui/card'
import { Button } from '../../components/ui/button'
import { Badge, StatusBadge } from '../../components/ui/badge'
import { Skeleton } from '../../components/ui/skeleton'
import { PreviewBadge, UrgencyBadge } from '../../components/PreviewBadge'
import { EgressReviewNotice, isGrantDerivedProposal } from './EgressReviewNotice'
import { codePatchAcceptOptions } from './codePatchConfirm'
import { acceptRefusalKey, decisionOpen } from './acceptOutcome'
import { ContentAccessControl } from '../../components/ContentAccessControl'
import { notifyReviewAttentionChanged } from '../../core/reviewAttention'
import SavedRefreshError from '../tasks/SavedRefreshError'
import { MemoryRevisionEditor } from './MemoryRevisionEditor'
import { formatDateTime } from '../../i18n/format'
import { proposalTitle } from './proposalTitle'
import { useAppTranslation } from '../../i18n'
import { evolutionAssetPath } from '../evolution/paths'
import { GmailApplicationExecutionChoice, gmailApplicationExecutionAcceptable, type GmailApplicationExecutionState } from '../sources/gmail/GmailApplicationExecutionChoice'
import { GmailMonitorMailboxChoice, gmailMonitorMailboxAcceptable, type GmailMonitorMailboxState } from '../sources/gmail/GmailMonitorMailboxChoice'
import { cardChoiceKind } from './cardChoice'
import { ScheduleRequestChoice, scheduleRequestAcceptable, type ScheduleRequestChoiceState } from '../conversation/ScheduleRequestChoice'
import { ApiRequestError, refusalCode } from '../../api/transport'
import { FileShareCardDetails, fileShareRefusal } from '../conversation/FileShareCardDetails'

export default function ProposalDetailPage() {
  const { proposalId = '' } = useParams()
  const { activeSpaceId, userId } = useSpace()
  const epoch = useSyncExternalStore(registerInMemoryResidue, sessionEpoch)
  return <ProposalDetail key={JSON.stringify([epoch, userId, activeSpaceId, proposalId])} proposalId={proposalId} />
}

function ProposalDetail({ proposalId }: { proposalId: string }) {
  const inScope = useMountedSession()
  const readVersion = useRef(0)
  const navigate = useSpaceNavigate()
  const { activeSpaceId, activeSpaceName, userId } = useSpace()
  const { state } = useLocation()
  const origin = state?.proposalList
  const returnSearch = origin && (origin.allSpaces === true || origin.activeSpaceId === activeSpaceId) && origin.userId === userId &&
    origin.epoch === sessionEpoch() && typeof origin.search === 'string' ? origin.search : ''
  // Opened from the list over all Spaces, it goes back there: this Proposal's Space alone would be another list.
  const listPath = spacePath(origin?.allSpaces === true && origin.userId === userId ? null : activeSpaceId, returnSearch ? `/proposals?${returnSearch}` : '/proposals')
  const [p, setP] = useState<Proposal | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [acceptedAsset, setAcceptedAsset] = useState<{ proposalId: string; assetId: string } | null>(null)
  const [execution, setExecution] = useState<GmailApplicationExecutionState | null>(null)
  const [mailbox, setMailbox] = useState<GmailMonitorMailboxState | null>(null)
  const [item, setItem] = useState<ScheduleRequestChoiceState | null>(null)
  const [executionReload, setExecutionReload] = useState(0)
  const executionScope = useMemo(() => ({ spaceId: activeSpaceId ?? undefined }), [activeSpaceId])
  const { t } = useAppTranslation()

  const [readFailure, setReadFailure] = useState<'saved' | 'refresh' | null>(null)
  const load = useCallback(async (reason: 'initial' | 'saved' | 'refresh' = 'initial') => {
    if (!inScope()) return
    const version = ++readVersion.current
    const current = () => inScope() && version === readVersion.current
    if (!activeSpaceId || !proposalId) {
      setLoading(false)
      return
    }
    if (reason !== 'refresh') setLoading(true)
    try {
      const next = await proposalsApi.get(proposalId, { spaceId: activeSpaceId })
      if (!current()) return
      setP(next)
      setReadFailure(null)
    } catch (error) {
      if (!current()) return
      setP(null)
      setReadFailure(reason === 'initial' ? null : reason)
      if (reason !== 'saved') toast.error(errMsg(error))
    } finally {
      if (current()) setLoading(false)
    }
  }, [activeSpaceId, proposalId, inScope])

  useEffect(() => { void load() }, [load])

  // Every pending proposal, as on the list: plan reviews, capability installs
  // and the rest are sent here to be decided, and a type the server cannot
  // apply yet is reported by `decide`.
  const patchBusy = Boolean(p?.code_patch_decision && ['pending','applying','compensating','compensation_failed'].includes(p.code_patch_decision.status))
  const canDecide = !!p && decisionOpen(p) && !patchBusy
  // A maintenance update waits for the person's revision before it can be accepted.
  const awaitingRevision = Boolean(p?.operator_revision && !p.operator_revision.edited_by_user_id)
  // ADR 0036: a card with a choice made on it shows the same choice here, for its owner, and is accepted only on the
  // revision it shows — never before it loaded, while another configuration waits for its model, nor while a choice is
  // being saved. What is chosen depends on the card: an application-update card's Agent and model, or a Gmail monitor
  // card's mailbox (the owner's own, listed only to them).
  const choice = p ? cardChoiceKind(p) : null
  const ownsChoice = canDecide && choice !== null && Boolean(userId) && p?.owner_user_id === userId
  const choosesExecution = ownsChoice && choice === 'execution'
  const choosesMailbox = ownsChoice && choice === 'mailbox'
  const choosesItem = ownsChoice && choice === 'schedule_item'
  const executionBlocked = choice !== null && (!ownsChoice
    || (choosesExecution && !gmailApplicationExecutionAcceptable(execution))
    || (choosesMailbox && !gmailMonitorMailboxAcceptable(mailbox))
    || (choosesItem && !scheduleRequestAcceptable(item)))
  const expectedRevision = choosesExecution ? execution?.revision : choosesMailbox && mailbox?.applies ? mailbox.revision : choosesItem ? item?.revision : null

  async function decide(action: 'accept' | 'reject') {
    if (!p || busy || !inScope()) return
    const options = action === 'accept' ? codePatchAcceptOptions(p) : {}
    if (options === null || (action === 'accept' && executionBlocked)) return
    setBusy(true)
    let readReason: 'saved' | 'refresh' = 'saved'
    try {
      if (action === 'accept') {
        const out: ProposalAcceptOut = await proposalsApi.accept(p.id, { ...options, ...(expectedRevision ? { expectedRevision } : {}) })
        if (!inScope()) return
        const refusal = acceptRefusalKey(out)
        if (refusal) {
          readReason = 'refresh'
          toast.error(t(refusal))
        } else if(out.result_type==='code_patch_pending'){toast.info(t(`mixed_surfaces.code_patch_${out.result.status === 'pending' ? 'queued' : out.result.status}`));}
        else if (out.result_type === 'memory_entry') {
          toast.success('Accepted — memory entry created.')
        } else if (out.result_type === 'code_patch_apply') {
          const n = out.result.updated_paths.length
          toast.success(`Accepted — ${n} file${n === 1 ? '' : 's'} updated.`)
        } else if (out.result_type === 'knowledge_item') {
          toast.success('Accepted — knowledge item created.')
        } else if (out.result_type === 'claim') {
          toast.success('Accepted — claim updated.')
        } else if (out.result_type === 'object_relation') {
          toast.success('Accepted — object relation created.')
        } else if (out.result_type === 'retrieval_maintenance_packet') {
          const n = out.result.generated_child_proposal_count ?? out.result.generated_child_proposal_ids?.length ?? 0
          toast.success(`Accepted — ${n} child proposal${n === 1 ? '' : 's'} created.`)
        } else if (out.result_type === 'evolvable_asset_version') {
          // A saved workflow's draft, or a promoted version: its lifecycle
          // continues on the asset in Evolution.
          const assetId = typeof out.result.asset_id === 'string' ? out.result.asset_id : null
          setAcceptedAsset(assetId ? { proposalId: p.id, assetId } : null)
          toast.success(t(p.proposal_type === 'workflow_save'
            ? 'management_ui.run_workflow_save.accepted_draft'
            : 'management_ui.run_workflow_save.accepted_asset'))
        } else if (out.result_type === 'claim_candidate_packet') {
          const n = out.result.generated_child_proposal_count ?? out.result.generated_child_proposal_ids?.length ?? 0
          const skipped = out.result.skipped_child_proposal_count ?? 0
          toast.success(`Accepted — ${n} child proposal${n === 1 ? '' : 's'} created${skipped ? `, ${skipped} skipped` : ''}.`)
        } else {
          toast.success('Proposal accepted.')
        }
      } else {
        await proposalsApi.reject(p.id)
        if (!inScope()) return
        toast.success('Proposal rejected.')
      }
      notifyReviewAttentionChanged()
    } catch (e) {
      if (!inScope()) return
      readReason = 'refresh'
      const message = errMsg(e), shareRefusal = p.file_share ? fileShareRefusal(refusalCode(e), t) : null
      const code = e instanceof ApiRequestError ? (e.payload?.error as { metadata?: { code?: unknown } } | undefined)?.metadata?.code : undefined
      // A refused acceptance of a card chosen on: show it again as it stands now before anything else is accepted.
      if (ownsChoice && action === 'accept') { setExecution(null); setMailbox(null); setExecutionReload(n => n + 1) }
      if (ownsChoice && action === 'accept' && code === 'proposal_revision_changed') {
        toast.error(t(choosesMailbox ? 'gmail_ui.monitors.card_changed' : 'gmail_ui.execution.card_changed'))
      } else if (choosesMailbox && action === 'accept' && code === 'gmail_monitor_card_outdated') {
        // A monitor card older than a pause of the same monitor never resumes it: say why and what to do instead.
        toast.error(t('gmail_ui.monitors.card_outdated'))
      } else if (shareRefusal) {
        toast.error(shareRefusal)
      } else if (message.includes('GrantingUserApprovalRequired') || message.includes('egress_granting_user')) {
        toast.error('Granting-user approval is required before this can be applied.')
      } else if (
        message.includes('not_implemented') ||
        message.includes('not implemented') ||
        message.includes('unsupported') ||
        message.includes('422')
      ) {
        toast.error('This proposal type cannot be applied yet. Reject it to dismiss, or leave it pending.')
      } else {
        toast.error(message)
      }
    } finally {
      await load(readReason)
      if (inScope()) setBusy(false)
    }
  }

  async function approveEgress() {
    if (!p || busy || !inScope()) return
    setBusy(true)
    try {
      await proposalsApi.approveEgressGrantingUserProposal(p.id, { grant_id: p.grant_id ?? undefined })
      if (!inScope()) return
      toast.success('Egress review approval recorded')
      notifyReviewAttentionChanged()
      await load('saved')
    } catch (e) {
      if (inScope()) toast.error(errMsg(e))
    } finally {
      if (inScope()) setBusy(false)
    }
  }

  return (
    <div className="p-6 space-y-6 max-w-3xl">
      <Button variant="ghost" size="sm" asChild>
        <Link to={listPath}><ArrowLeft className="size-4 mr-1" />Proposals</Link>
      </Button>

      {loading && <Skeleton className="h-40 w-full" />}

      {!loading && readFailure === 'saved' && <SavedRefreshError onRetry={() => void load('saved')} />}
      {!loading && readFailure === 'refresh' && <Button variant="outline" onClick={() => void load('refresh')}>{t('board_ui.retry_read')}</Button>}
      {!loading && !p && !readFailure && (
        <Card className="p-8 text-center text-sm text-muted-foreground">
          {activeSpaceId ? 'Proposal not found.' : 'Select an operational space to view this proposal.'}
        </Card>
      )}

      {!loading && p && (
        <Card className="p-5 space-y-4">
          {p.code_patch_decision && (
            <div className="space-y-2 text-sm text-muted-foreground">
              <p>{t(`mixed_surfaces.code_patch_${p.code_patch_decision.status}`)}</p>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void load('refresh')}>{t('mixed_surfaces.code_patch_refresh')}</Button>
              </div>
            </div>
          )}
          <div className="flex flex-wrap justify-between gap-3 items-start">
            <div>
              <h1 className="text-lg font-semibold tracking-tight">{proposalTitle(p.proposed_title, p.title_parts)}</h1>
              <p className="text-xs text-muted-foreground">
                Viewing: {activeSpaceName ?? activeSpaceId ?? 'No operational space selected'}
              </p>
            </div>
            <div className="flex flex-wrap gap-1.5 shrink-0">
              <ContentAccessControl resourceType="proposal" resourceId={p.id} ownerUserId={p.user_id || null} />
              {canDecide && (
                <>
                <Button size="sm" variant="success" disabled={busy || awaitingRevision || executionBlocked} onClick={() => decide('accept')}>Accept</Button>
                <Button size="sm" variant="destructive" disabled={busy} onClick={() => decide('reject')}>Reject</Button>
                </>
              )}
            </div>
          </div>
          <div className="flex flex-wrap gap-1.5 items-center">
            <Badge variant="secondary">{p.proposal_type}</Badge>
            <StatusBadge status={p.status} />
            <UrgencyBadge urgency={p.urgency} />
            {isGrantDerivedProposal(p) && (
              <Badge variant={p.egress_approval_status === 'approved' ? 'success' : 'warning'}>
                {p.egress_approval_status === 'approved' ? 'egress approved' : 'egress gated'}
              </Badge>
            )}
            {p.preview && <PreviewBadge />}
            {p.created_by_run_id && (
              <Link to={sourceWorkPath(p.created_by_run_id)} className="text-xs text-accent-foreground hover:underline">
                {t('work_ui.view_source')}
              </Link>
            )}
          </div>
          <EgressReviewNotice
            proposal={p}
            currentUserId={userId}
            targetSpaceName={activeSpaceName ?? activeSpaceId ?? 'this space'}
            approving={busy}
            onApprove={approveEgress}
          />
          <p className="text-xs text-muted-foreground">
            review_deadline {formatDateTime(p.review_deadline)} · expires {formatDateTime(p.expires_at)}
          </p>
          {choosesExecution && (
            <GmailApplicationExecutionChoice proposalId={p.id} scope={executionScope} onState={setExecution} reloadKey={executionReload} />
          )}
          {choosesMailbox && (
            <GmailMonitorMailboxChoice proposalId={p.id} scope={executionScope} onState={setMailbox} reloadKey={executionReload} />
          )}
          {choosesItem && (
            <ScheduleRequestChoice proposalId={p.id} scope={executionScope} onState={setItem} reloadKey={executionReload} />
          )}
          {choice !== null && canDecide && !ownsChoice && (
            <p className="text-xs text-muted-foreground">{t(choice === 'mailbox' ? 'gmail_ui.monitors.owner_only' : choice === 'schedule_item' ? 'schedule_rule.request.owner_only' : 'gmail_ui.execution.owner_only')}</p>
          )}
          {p.operator_revision
            ? <MemoryRevisionEditor proposal={p} onRevised={(revised) => {
              if (!inScope()) return
              setP(revised)
              if (revised.id !== p.id) navigate(`/proposals/${revised.id}`, { replace: true, state })
            }} />
            : p.file_share ? <FileShareCardDetails card={p.file_share} pending={decisionOpen(p)} superseded={p.status === 'superseded'} />
            : <p className="text-sm whitespace-pre-wrap">{(choosesExecution && execution?.summary) || (choosesMailbox && mailbox?.summary) || (choosesItem && item?.summary) || p.proposed_content}</p>}
          {p.proposal_type === 'retrieval_maintenance_packet' && (
            <div className="rounded-md border border-border bg-muted/30 p-3 text-sm">
              <p className="font-medium">Maintenance packet</p>
              <p className="mt-1 text-xs text-muted-foreground">
                Accepting this packet creates child Knowledge relation proposals where supported. Review the linked maintenance report artifact on the Artifacts page for full findings.
              </p>
            </div>
          )}
          <p className="text-xs text-muted-foreground italic">Rationale: {p.rationale}</p>
          <p className="text-xs text-muted-foreground">{formatDateTime(p.created_at)}</p>
          {p.status === 'accepted' && acceptedAsset?.proposalId === p.id && (
            <div className="pt-2 border-t border-border">
              <Button size="sm" variant="outline" asChild>
                <Link to={evolutionAssetPath(acceptedAsset.assetId)}>{t('management_ui.run_workflow_save.open_in_evolution')}</Link>
              </Button>
            </div>
          )}
          {p.status === 'accepted' && p.resulting_memory_id && (
            <div className="pt-2 border-t border-border">
              <Link
                to={`/memory/${p.resulting_memory_id}`}
                className="text-xs text-accent-foreground hover:underline"
              >
                View created memory →
              </Link>
            </div>
          )}
        </Card>
      )}
    </div>
  )
}
