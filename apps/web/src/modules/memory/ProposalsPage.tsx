import { sourceWorkPath } from '../agent_work/workLinks'
import { useCallback, useState, useEffect } from 'react'
import { useSearchParams } from 'react-router-dom'
import { SpaceLink as Link } from '../../core/spaceNav'
import { FileCheck, FolderKanban, X } from 'lucide-react'
import { toast } from 'sonner'
import type { AllSpacesSource } from '@rainver/protocol'
import { allSpacesApi, proposalsApi } from '../../api/client'
import { PartialSpacesNotice } from '../../components/AllSpaces'
import { SpaceBadge } from '../../components/SpaceBadge'
import { refusalCode } from '../../api/transport'
import { useSpaceLabel } from '../../core/useSpaceLabel'
import { notifyReviewAttentionChanged } from '../../core/reviewAttention'
import { useSpace } from '../../contexts/SpaceContext'
import { sessionEpoch } from '../../lib/sessionResidue'
import { cn, errMsg } from '../../lib/utils'
import type { Proposal, ProposalAcceptOut } from '../../types/api'
import { Card } from '../../components/ui/card'
import { Button } from '../../components/ui/button'
import { Badge } from '../../components/ui/badge'
import { Label } from '../../components/ui/label'
import { Select } from '../../components/ui/select'
import { PreviewBadge, UrgencyBadge } from '../../components/PreviewBadge'
import { ScopeBadge } from '../../components/ScopeBadge'
import { EgressReviewNotice, isGrantDerivedProposal } from './EgressReviewNotice'
import { codePatchAcceptOptions } from './codePatchConfirm'
import { cardChoiceKind } from './cardChoice'
import { acceptRefusalKey, decisionOpen } from './acceptOutcome'
import {
  TYPE_FILTERS,
  apiTypesForFilter,
  proposalMatchesTypeFilter,
} from './proposalFilters'
import { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'
import { proposalTitle } from './proposalTitle'
import { FileShareCardDetails, fileShareRefusal } from '../conversation/FileShareCardDetails'

const PAGE_SIZE = 80

const RISK_VARIANT: Record<string, 'default' | 'secondary' | 'muted' | 'destructive'> = {
  low:      'muted',
  medium:   'secondary',
  high:     'default',
  critical: 'destructive',
}

function SourceActionReviewDetails({ proposal }: { proposal: Proposal }) {
  if (!['source_recipe_activation','source_backfill_start','project_source_bind','source_connection_create'].includes(proposal.proposal_type)) return null
  let payload: Record<string, unknown> = {}
  try { const parsed=JSON.parse(proposal.proposed_content);if(parsed&&typeof parsed==='object')payload=parsed as Record<string,unknown> } catch { /* older proposals may use prose */ }
  const strategy=(payload.strategy_json ?? payload.strategy) as Record<string,unknown>|undefined
  const quota=(payload.quota_policy_json ?? payload.quota_policy) as Record<string,unknown>|undefined
  const fields: Array<[string,unknown]> = proposal.proposal_type==='source_backfill_start'
    ? [['Scope',payload.source_connection_id],['Window',strategy?.window_unit],['From',strategy?.from],['To',strategy?.to],['Maximum items',strategy?.max_items],['Quota',quota ? `${quota.limit_count ?? '?'} / ${quota.window ?? 'window'}` : null]]
    : proposal.proposal_type==='project_source_bind'
      ? [['Project',payload.project_id],['Source',payload.source_connection_id],['Delivery',payload.delivery_scope],['Backfill existing',payload.backfill_history]]
      : [['Source',payload.source_connection_id ?? payload.name],['Endpoint',payload.endpoint_url],['Schedule',payload.fetch_frequency],['Capture policy',payload.capture_policy]]
  const shown=fields.filter(([,value])=>value!==undefined&&value!==null&&value!=='')
  if(!shown.length)return null
  return <div className="mb-3 grid gap-2 rounded-md border bg-muted/30 p-3 sm:grid-cols-2">{shown.map(([label,value])=><div key={label}><p className="text-[10px] uppercase tracking-wide text-muted-foreground">{label}</p><p className="text-xs break-all">{String(value)}</p></div>)}</div>
}

export default function ProposalsPage() {
  const { t } = useAppTranslation()
  const { activeSpaceId, activeSpaceName, userId } = useSpace()
  const spaceLabel = useSpaceLabel()
  const [searchParams, setSearchParams] = useSearchParams()
  const projectFilter = searchParams.get('project_id') ?? ''

  const filterStatus = searchParams.get('status') ?? 'pending'
  const filterUrgency = searchParams.get('urgency') ?? ''
  const filterExpired = searchParams.get('expired') ?? ''
  const [approvingId, setApprovingId] = useState<string | null>(null)
  const detailState = { proposalList: { activeSpaceId, allSpaces: !activeSpaceId, userId, epoch: sessionEpoch(), search: searchParams.toString() } }
  const [revision, refresh] = useState(0)
  const [result, setResult] = useState<{ key: string; items: Proposal[]; total: number; failed?: boolean; spaces?: AllSpacesSource[] }>()

  // Proposal type grouping is local to this page; the Review sidebar only switches
  // between real review surfaces (Proposals and Memory).
  const rawUrlType = searchParams.get('type') ?? ''
  const urlType = rawUrlType === 'task_create' ? 'follow_up_task' : rawUrlType
  const filterKey = JSON.stringify([activeSpaceId, userId, filterStatus, urlType, filterUrgency, filterExpired, projectFilter])
  const requestedOffset = Number(searchParams.get('offset'))
  const offset = Number.isSafeInteger(requestedOffset) && requestedOffset >= 0 && requestedOffset % PAGE_SIZE === 0 ? requestedOffset : 0
  const requestKey = JSON.stringify([filterKey, offset, revision])
  const current = result?.key === requestKey ? result : undefined
  const proposals = current?.items ?? []
  const reload = () => refresh(value => value + 1)

  const changeQuery = useCallback((key: string, value: string | null) => {
    setSearchParams(prev => {
      const next = new URLSearchParams(prev)
      next.delete('offset')
      if (value !== null) next.set(key, value)
      else next.delete(key)
      return next
    }, { replace: true })
  }, [setSearchParams])

  useEffect(() => {
    const controller = new AbortController()
    const types = apiTypesForFilter(urlType)
    const filters = {
      status: filterStatus,
      types: types.length > 1 ? types : undefined,
      type: types.length > 1 ? undefined : types[0],
      urgency: filterUrgency || undefined,
      expired: filterExpired === '' ? undefined : filterExpired === 'true',
      project_id: projectFilter || undefined,
      limit: PAGE_SIZE,
      offset,
    }
    void (activeSpaceId
      ? proposalsApi.list(filters, { spaceId: activeSpaceId, signal: controller.signal }).then(page => ({ ...page, spaces: undefined }))
      : allSpacesApi.list<Proposal>('proposals', { ...filters, types: filters.types?.join(','), expired: filters.expired?.toString() }, { signal: controller.signal })
        .then(page => ({ ...page, total: page.total ?? page.items.length }))
    ).then(page => {
      if (controller.signal.aborted) return
      if (offset > 0 && offset >= page.total) {
        changeQuery('offset', String(Math.max(0, Math.floor((page.total - 1) / PAGE_SIZE) * PAGE_SIZE)))
        return
      }
      setResult({ key: requestKey, items: page.items, total: page.total, spaces: page.spaces })
    }).catch(error => {
      if (controller.signal.aborted) return
      setResult({ key: requestKey, items: [], total: 0, failed: true })
      toast.error(errMsg(error))
    })
    return () => controller.abort()
  }, [activeSpaceId, changeQuery, filterExpired, filterKey, filterStatus, filterUrgency, offset, projectFilter, requestKey, urlType])

  async function decide({ id, space_id, file_share }: Proposal, action: 'accept' | 'reject') {
    // A review is decided in the Space it was made in, whichever Spaces the page shows.
    const spaceId = space_id
    try {
      if (action === 'accept') {
        const proposal = proposals.find(p => p.id === id && p.space_id === spaceId) ?? await proposalsApi.get(id, { spaceId })
        const options = codePatchAcceptOptions(proposal)
        if (options === null || proposal.chosen_on_card) return
        const out: ProposalAcceptOut = await proposalsApi.accept(id, { ...options, spaceId })
        const refusal = acceptRefusalKey(out)
        if (refusal) toast.error(t(refusal))
        else if(out.result_type==='code_patch_pending'){toast.info(t(`mixed_surfaces.code_patch_${out.result.status === 'pending' ? 'queued' : out.result.status}`));}
        else if (out.result_type === 'memory_entry') {
          toast.success('Accepted — memory entry created.')
        } else if (out.result_type === 'code_patch_apply') {
          const n = out.result.updated_paths.length
          toast.success(`Accepted — ${n} file${n === 1 ? '' : 's'} updated.`)
        } else if (out.result_type === 'knowledge_item') {
          toast.success('Accepted — knowledge item created.')
        } else if (out.result_type === 'retrieval_maintenance_packet') {
          const count = out.result.generated_child_proposal_count ?? out.result.generated_child_proposal_ids?.length ?? 0
          toast.success(`Accepted — ${count} child proposal${count === 1 ? '' : 's'} created.`)
        } else if (out.result_type === 'claim_candidate_packet') {
          const count = out.result.generated_child_proposal_count ?? out.result.generated_child_proposal_ids?.length ?? 0
          const skipped = out.result.skipped_child_proposal_count ?? 0
          toast.success(`Accepted — ${count} child proposal${count === 1 ? '' : 's'} created${skipped ? `, ${skipped} skipped` : ''}.`)
        } else if (out.result_type === 'agent_version') {
          toast.success('Accepted — agent version updated.')
        } else {
          toast.success('Proposal accepted.')
        }
      } else {
        await proposalsApi.reject(id, { spaceId })
        toast.success('Proposal rejected.')
      }
      notifyReviewAttentionChanged()
      reload()
    } catch (e) {
      const message = errMsg(e), shareRefusal = file_share ? fileShareRefusal(refusalCode(e), t) : null
      if (shareRefusal) {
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
      // A refused decision (e.g. 404 after expiry) shows the live list rather than stale buttons.
      reload()
    }
  }

  async function approveEgress(p: Proposal) {
    setApprovingId(p.id)
    try {
      await proposalsApi.approveEgressGrantingUserProposal(p.id, { grant_id: p.grant_id ?? undefined }, { spaceId: p.space_id })
      toast.success('Egress review approval recorded')
      notifyReviewAttentionChanged()
      reload()
    } catch (e) {
      toast.error(errMsg(e))
    } finally {
      setApprovingId(null)
    }
  }

  const canDecide = (p: Proposal) => decisionOpen(p)
  // A maintenance update the person has not revised yet is accepted only
  // after the revision, which is made on its own page.
  const awaitingRevision = (p: Proposal) => Boolean(p.operator_revision && !p.operator_revision.edited_by_user_id)

  return (
    <div className="p-6 space-y-6">
      <div className="flex flex-col gap-4 pb-4 border-b border-border lg:flex-row lg:items-start lg:justify-between">
        <div className="flex items-center gap-4">
          <div
            className="w-11 h-11 rounded-xl flex items-center justify-center shrink-0"
            style={{
              background: 'color-mix(in oklch, var(--primary) 12%, transparent)',
              border: '1px solid color-mix(in oklch, var(--primary) 35%, transparent)',
            }}
          >
            <FileCheck className="size-5 text-accent-foreground" />
          </div>
          <div>
            <h1 className="text-xl font-semibold tracking-tight">Proposals</h1>
            <p className="text-sm text-muted-foreground">
              {t('mixed_surfaces.proposals_intro')}
            </p>
            <p className="text-xs text-muted-foreground">{t('space.viewing', { name: activeSpaceId ? activeSpaceName ?? activeSpaceId : t('space.all') })}</p>
            {projectFilter && (
              <span className="inline-flex items-center gap-1 mt-0.5 px-2 py-0.5 rounded-full bg-accent/40 text-xs text-accent-foreground">
                <FolderKanban className="size-3" />
                Filtered by project
                <button onClick={() => changeQuery('project_id', null)} className="ml-0.5 hover:text-foreground" aria-label="Clear project filter">
                  <X className="size-3" />
                </button>
              </span>
            )}
          </div>
        </div>
        <div className="flex flex-wrap gap-2 items-end">
          <div className="min-w-[120px]">
            <Label className="text-xs">status</Label>
            <Select
              value={filterStatus}
              options={[
                { value: 'pending', label: 'pending' },
                { value: 'accepted', label: 'accepted' },
                { value: 'rejected', label: 'rejected' },
                { value: 'all', label: 'all statuses' },
              ]}
              onChange={value => changeQuery('status', value)}
            />
          </div>
          <div className="min-w-[120px]">
            <Label className="text-xs">urgency</Label>
            <Select
              value={filterUrgency}
              options={[
                { value: '', label: 'any' },
                { value: 'low', label: 'low' },
                { value: 'normal', label: 'normal' },
                { value: 'high', label: 'high' },
                { value: 'critical', label: 'critical' },
              ]}
              onChange={value => changeQuery('urgency', value || null)}
            />
          </div>
          <div className="min-w-[100px]">
            <Label className="text-xs">expired</Label>
            <Select
              value={filterExpired}
              options={[
                { value: '', label: 'any' },
                { value: 'true', label: 'true' },
                { value: 'false', label: 'false' },
              ]}
              onChange={value => changeQuery('expired', value || null)}
            />
          </div>
        </div>
      </div>

      <div className="flex flex-wrap gap-1 rounded-md border border-border bg-card p-1 w-fit max-w-full">
        {TYPE_FILTERS.map(filter => {
          const active = urlType === filter.value || (
            filter.value !== '' && proposalMatchesTypeFilter({ proposal_type: urlType }, filter.value)
          )
          return (
            <button
              key={filter.label}
              type="button"
              aria-pressed={active}
              onClick={() => changeQuery('type', filter.value || null)}
              className={cn(
                'h-8 rounded px-3 text-xs font-medium transition-colors',
                active
                  ? 'bg-primary/10 text-accent-foreground'
                  : 'text-muted-foreground hover:bg-accent hover:text-foreground',
              )}
            >
              {filter.label}
            </button>
          )
        })}
      </div>

      <PartialSpacesNotice sources={current?.spaces} onRetry={reload} />

      {current?.failed ? (
        <Button size="sm" variant="outline" onClick={reload}>{t('pagination.retry')}</Button>
      ) : !current ? (
        <p role="status" className="text-sm text-muted-foreground">{t('pagination.loading')}</p>
      ) : proposals.length === 0
        ? <Card><p className="text-muted-foreground text-center py-10 text-sm">
            No proposals for these filters.
          </p></Card>
        : proposals.map(p => (
          <Card key={p.id}>
            <div className="flex items-start justify-between gap-4 mb-3 flex-wrap">
              <Link spaceId={p.space_id} to={`/proposals/${p.id}`} state={detailState} className="font-medium text-sm text-accent-foreground hover:underline">
                {proposalTitle(p.proposed_title, p.title_parts)}
              </Link>
              {canDecide(p) && (
                <div className="flex gap-1.5 shrink-0">
                  {awaitingRevision(p)
                    ? <Button size="sm" variant="outline" asChild><Link spaceId={p.space_id} to={`/proposals/${p.id}`} state={detailState}>{t('knowledge_ui.memory_revision.revise_link')}</Link></Button>
                    // Something is chosen on the card (ADR 0036) — a monitor's mailbox, or an Agent and model: accepted
                    // on its detail, where that choice is shown.
                    : cardChoiceKind(p)
                      ? <Button size="sm" variant="outline" asChild><Link spaceId={p.space_id} to={`/proposals/${p.id}`} state={detailState}>{t(cardChoiceKind(p) === 'mailbox' ? 'gmail_ui.monitors.choose_link' : 'gmail_ui.execution.choose_link')}</Link></Button>
                      : <Button size="sm" variant="success" onClick={() => decide(p, 'accept')}>Accept</Button>}
                  <Button size="sm" variant="destructive" onClick={() => decide(p, 'reject')}>Reject</Button>
                </div>
              )}
            </div>
            <div className="flex gap-1.5 mb-3 flex-wrap items-center">
              {!activeSpaceId && <SpaceBadge spaceId={p.space_id} />}
              <Badge variant="secondary">{p.proposal_type}</Badge>
              <Badge variant="outline">{p.status}</Badge>
              <Badge variant={RISK_VARIANT[p.risk_level] ?? 'muted'}>{p.risk_level} risk</Badge>
              {isGrantDerivedProposal(p) && (
                <Badge variant={p.egress_approval_status === 'approved' ? 'success' : 'warning'}>
                  {p.egress_approval_status === 'approved' ? 'egress approved' : 'egress gated'}
                </Badge>
              )}
              <UrgencyBadge urgency={p.urgency} />
              <ScopeBadge visibility={p.visibility} omitShared />
              {p.preview && <PreviewBadge />}
              {p.expired && <Badge variant="destructive">{t('knowledge_ui.proposal_card.expired')}</Badge>}
              {p.created_by_run_id && (
                <Link spaceId={p.space_id} to={sourceWorkPath(p.created_by_run_id)} className="text-xs text-accent-foreground hover:underline">
                  {t('work_ui.view_source')}
                </Link>
              )}
            </div>
            <p className="text-xs text-muted-foreground mb-2">
              {t('knowledge_ui.proposal_card.review_deadline', { time: formatDateTime(p.review_deadline) })} · {t('knowledge_ui.proposal_card.expires_at', { time: formatDateTime(p.expires_at) })}
            </p>
            <EgressReviewNotice
              proposal={p}
              currentUserId={userId}
              targetSpaceName={spaceLabel(p.space_id) ?? activeSpaceName ?? 'this space'}
              approving={approvingId === p.id}
              compact
              onApprove={() => approveEgress(p)}
            />
            <SourceActionReviewDetails proposal={p} />
            {p.file_share ? <div className="mb-2"><FileShareCardDetails card={p.file_share} pending={decisionOpen(p)} superseded={p.status === 'superseded'} /></div> : <p className="text-sm mb-2">{p.proposed_content}</p>}
            <p className="text-xs text-muted-foreground italic">{t('knowledge_ui.proposal_card.rationale', { reason: p.rationale })}</p>
            <p className="text-xs text-muted-foreground mt-2">
              {formatDateTime(p.created_at)}
              {p.decided_at && ` · ${t('knowledge_ui.proposal_card.decided', { time: formatDateTime(p.decided_at) })}`}
            </p>
          </Card>
        ))}
      {current && (offset > 0 || offset + PAGE_SIZE < current.total) && (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={offset === 0} onClick={() => changeQuery('offset', offset === PAGE_SIZE ? null : String(offset - PAGE_SIZE))}>{t('pagination.previous')}</Button>
          <Button size="sm" variant="outline" disabled={offset + PAGE_SIZE >= current.total} onClick={() => changeQuery('offset', String(offset + PAGE_SIZE))}>{t('pagination.next')}</Button>
        </div>
      )}
    </div>
  )
}
