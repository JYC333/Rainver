import { useCallback, useEffect, useState } from 'react'
import type { AgentAttentionReason, AgentAttentionRun, AgentWorkItem, RunTurn } from '@rainver/protocol'
import { Button } from '../../components/ui/button'
import { Card } from '../../components/ui/card'
import { useAppTranslation } from '../../i18n'
import { ConversationRunControls } from '../conversation/ConversationRunControls'
import { LazyPart } from '../../core/SuspensePage'
import { turnEnded } from './readingSubjectKey'
import type { useWorkReading } from './useWorkReading'
import { ConversationLink, useConversationScope } from '../conversation/ConversationScope'
import { conversationPath } from './workLinks'
import { WorkRun } from './lazyParts'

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
export function WorkOutcome({ item, childPage, reasons, revision, reading, onChanged, onMoreChildren }: {
  item: AgentWorkItem; childPage: AgentWorkItem | null; reasons: readonly AgentAttentionReason[]; revision: object
  /** This open's reading: only what is shown here is confirmed through it, and by it only once the item was read under the present access. */
  reading: Pick<ReturnType<typeof useWorkReading>, 'turnDisplayed' | 'decisionDisplayed' | 'confirm' | 'isConfirming'>
  onChanged: () => void; onMoreChildren?: () => void
}) {
  const { t } = useAppTranslation()
  const { turnDisplayed, decisionDisplayed, confirm, isConfirming } = reading
  const scope = useConversationScope()
  const runs = [...item.runs, ...(childPage?.runs ?? [])]
  const decisions = new Set(reasons.flatMap(reason => reason.kind === 'authorization' || reason.kind === 'run_decision' ? [reason.run_id] : []))
  const primary = currentRun(runs, decisions)
  const others = [...decisions].filter(id => id !== primary?.run_id)
  const primaryId = primary?.run_id
  const primaryAt = primary ? at(primary) : ''
  const primaryEnded = Boolean(primary?.ended_at)
  /** What reading the current result last came to, and under which access; `null` when it could not be read. */
  const [outcome, setOutcome] = useState<{ runId?: string; revision: object; scope: object; turn: RunTurn | null }>()
  const displayed = useCallback((runId: string, turn: RunTurn) => { turnDisplayed(runId, turn); setOutcome({ runId, revision, scope, turn }) }, [turnDisplayed, revision, scope])
  const unavailable = useCallback(() => setOutcome({ runId: primaryId, revision, scope, turn: null }), [primaryId, revision, scope])
  const resultShown = primaryEnded && outcome?.runId === primaryId && outcome?.revision === revision && outcome.scope === scope && Boolean(outcome.turn && turnEnded(outcome.turn))
  // Earlier results are part of this one and have no row of their own, so
  // showing the ended current result reads them; newer ones stay unread. A result
  // shown under another access, or for another revision, reads nothing.
  useEffect(() => {
    if (!resultShown) return
    const earlier = new Set(runs.filter(run => run.run_id !== primaryId && run.ended_at && run.ended_at <= primaryAt).map(run => run.run_id))
    confirm(state => state.subject.kind === 'run_result' && earlier.has(state.subject.run_id))
  }, [confirm, resultShown, primaryId, primaryAt, item, childPage]) // eslint-disable-line react-hooks/exhaustive-deps -- runs derives from item and childPage
  if (item.access_level !== 'full') return null
  const cursor = childPage ? childPage.runs_next_cursor : item.runs_next_cursor
  const states = [...item.read_states, ...(childPage?.read_states ?? [])]
  // An unread reply this page does not show is read where it was given, never by
  // opening the work. A conversation is left out only while everything unread in
  // it is what this open shows and is confirming, or the current result, which
  // may be just that, is still being read.
  const elsewhere = (item.unread_session_ids ?? []).filter(id => {
    if (primary?.session_id === id && outcome?.runId !== primaryId) return false
    const unread = states.filter(state => state.unread && state.conversation_session_id === id)
    return Boolean(cursor) || !unread.length || !unread.every(isConfirming)
  })
  const speaker = (id: string) => primary?.session_id === id ? primary : runs.find(run => run.session_id === id)
  const links = elsewhere.flatMap(id => {
    const run = speaker(id)
    const to = run && conversationPath({ projectId: item.project_id, roomId: run.room_id, sessionId: id, agentId: run.agent_id })
    return to ? [{ id, agent: run.agent_name ?? t('agent_work.agent_fallback'), to }] : []
  })
  /** Only Runs beyond this window speak in some of these conversations; loading more names them. */
  const more = cursor && elsewhere.some(id => !speaker(id)) ? onMoreChildren : undefined
  return <div className="space-y-3">
    {others.map(runId => <Card key={runId} className="p-3" data-decision-run={runId}>
      <p className="text-sm font-medium">{t('conversation_ui.run.pending_action')}</p>
      <ConversationRunControls runId={runId} reviewOnly onChanged={onChanged} onDecisionDisplayed={decisionDisplayed} />
    </Card>)}
    {/* More may need the person than this window lists; nothing else is paged here. */}
    {cursor && onMoreChildren && item.group === 'needs_you' && <Button size="sm" variant="outline" onClick={onMoreChildren}>{t('work_ui.pending_more')}</Button>}
    {primary && <div data-decision-run={primary.run_id}>
      <LazyPart key={primary.run_id} onFailed={unavailable} fallback={<p role="status" className="border-t border-border px-3 py-2 text-xs text-muted-foreground">{t('agent_work.loading')}</p>}><WorkRun runId={primary.run_id} revision={revision} onChanged={onChanged}
        onTurn={displayed} onUnavailable={unavailable} onDecision={decisionDisplayed} /></LazyPart>
    </div>}
    {(links.length > 0 || more) && <div data-unread-elsewhere className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
      <span>{t('work_ui.unread_elsewhere')}</span>
      {links.map(({ id, agent, to }) => <Button key={id} asChild size="sm" variant="outline" className="max-w-full"><ConversationLink to={to}><span className="truncate">{t('work_ui.open_reply', { agent })}</span></ConversationLink></Button>)}
      {more && <Button size="sm" variant="ghost" onClick={more}>{t('work_ui.more_conversations')}</Button>}
    </div>}
  </div>
}
