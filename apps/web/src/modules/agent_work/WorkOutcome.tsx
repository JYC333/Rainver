import { useCallback, useEffect, useState } from 'react'
import type { AgentAttentionReadState, AgentAttentionReason, AgentAttentionRun, AgentWorkItem } from '@rainver/protocol'
import { Button } from '../../components/ui/button'
import { Card } from '../../components/ui/card'
import { useAppTranslation } from '../../i18n'
import { ConversationRunControls } from '../conversation/ConversationRunControls'
import { WorkRun } from './WorkRun'

const at = (run: AgentAttentionRun) => run.ended_at ?? run.started_at ?? ''

/** The execution that says where the work stands: one awaiting the person, else one still going, else the latest. */
function currentRun(runs: readonly AgentAttentionRun[], decisions: ReadonlySet<string>): AgentAttentionRun | undefined {
  const own = runs.filter(run => !run.retry_superseded && !run.delegation_id)
  const eligible = own.length ? own : runs.filter(run => !run.retry_superseded)
  const active = eligible.filter(run => !run.ended_at)
  return eligible.find(run => decisions.has(run.run_id))
    ?? (active.length ? active : eligible).reduce<AgentAttentionRun | undefined>((latest, run) => !latest || at(run) > at(latest) ? run : latest, undefined)
}

/**
 * One work as a whole: everything waiting for the person at its existing
 * controls, then its current result. Retries, delegated steps and earlier
 * turns are not listed; the one shown is the work's latest state.
 */
export function WorkOutcome({ item, childPage, reasons, revision, onDisplayed, onConfirm, onChanged, onMoreChildren }: {
  item: AgentWorkItem; childPage: AgentWorkItem | null; reasons: readonly AgentAttentionReason[]; revision: object
  onDisplayed: (runId: string, authorizationIds?: string[]) => void
  /** Acknowledges earlier results of this same work once its current result has been shown. */
  onConfirm?: (predicate: (state: AgentAttentionReadState) => boolean) => void
  onChanged: () => void; onMoreChildren?: () => void
}) {
  const { t } = useAppTranslation()
  const runs = [...item.runs, ...(childPage?.runs ?? [])]
  const decisions = new Set(reasons.flatMap(reason => reason.kind === 'authorization' || reason.kind === 'run_decision' ? [reason.run_id] : []))
  const primary = currentRun(runs, decisions)
  const others = [...decisions].filter(id => id !== primary?.run_id)
  const [shown, setShown] = useState<string>()
  const displayed = useCallback((id: string, authorizationIds?: string[]) => { onDisplayed(id, authorizationIds); setShown(id) }, [onDisplayed])
  const primaryId = primary?.run_id
  const primaryAt = primary ? at(primary) : ''
  const primaryEnded = Boolean(primary?.ended_at)
  // Earlier results are part of this one and have no row of their own, so
  // showing the ended current result reads them; newer ones stay unread.
  useEffect(() => {
    if (!onConfirm || !primaryEnded || shown !== primaryId) return
    const earlier = new Set(runs.filter(run => run.run_id !== primaryId && run.ended_at && run.ended_at <= primaryAt).map(run => run.run_id))
    onConfirm(state => state.subject.kind === 'run_result' && earlier.has(state.subject.run_id))
  }, [onConfirm, shown, primaryId, primaryAt, primaryEnded, item, childPage]) // eslint-disable-line react-hooks/exhaustive-deps -- runs derives from item and childPage
  if (item.access_level !== 'full') return null
  const cursor = childPage ? childPage.runs_next_cursor : item.runs_next_cursor
  return <div className="space-y-3">
    {others.map(runId => <Card key={runId} className="p-3" data-decision-run={runId}>
      <p className="text-sm font-medium">{t('conversation_ui.run.pending_action')}</p>
      <ConversationRunControls runId={runId} reviewOnly onChanged={onChanged} onAuthorizationDisplayed={ids => onDisplayed(runId, ids)} />
    </Card>)}
    {/* More may need the person than this window lists; nothing else is paged here. */}
    {cursor && onMoreChildren && item.group === 'needs_you' && <Button size="sm" variant="outline" onClick={onMoreChildren}>{t('work_ui.pending_more')}</Button>}
    {primary && <div data-decision-run={primary.run_id}>
      <WorkRun key={primary.run_id} runId={primary.run_id} revision={revision} onChanged={onChanged}
        onDisplayed={displayed} />
    </div>}
  </div>
}
