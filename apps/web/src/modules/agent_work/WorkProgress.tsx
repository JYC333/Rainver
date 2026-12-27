import { useCallback, useEffect, useMemo, useState } from 'react'
import type { AgentAttentionReadState, AgentWorkIdentity, AgentWorkItem } from '@rainver/protocol'
import { agentAttentionApi } from '../../api/client'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { useSpace } from '../../contexts/SpaceContext'
import { useAppTranslation } from '../../i18n'
import { formatRelativeTime } from '../../i18n/format'
import { PresentedRunDecisions } from '../conversation/ConversationRunControls'
import { ConversationLink, ConversationScope } from '../conversation/ConversationScope'
import { useOptionalAttention } from './AgentAttentionProvider'
import { useAttentionChange } from './useAttentionChange'
import { useShownWork } from './useAgentWorkList'
import { RESULTS_PAGE, ResultsDrawer, type ResultsSource } from './ResultsDrawer'
import { useWorkPages } from './useWorkPages'
import { useWorkReading } from './useWorkReading'
import { conversationHref, workTitle } from './workLinks'
import { WorkOutcome } from './WorkOutcome'
import { WorkReasons } from './WorkReasons'
import { WorkRun } from './lazyParts'
import { preloadWhenIdle } from '../../core/preload'

/**
 * Where one work stands, inside the page that owns it: the same authorized
 * aggregate, decisions and current result as Conversations, for exactly this
 * work. It follows committed changes and never claims the Task is complete.
 */
export function WorkProgress({ spaceId, ...work }: WorkProgressProps) {
  const { userId, spaces } = useSpace()
  return <ConversationScope spaceId={spaceId} actionUserId={userId} actionRole={spaces.find(space => space.id === spaceId)?.role ?? 'member'}>
    <ReadProgress key={`${work.kind}:${work.sourceId}`} spaceId={spaceId} {...work} />
  </ConversationScope>
}

type WorkProgressProps = {
  spaceId: string; kind: AgentWorkIdentity['kind']; sourceId: string
  /** Incremented by the page after a write that may have changed this work. */
  refreshToken?: number
  empty: string; hint?: string
}

function ReadProgress({ spaceId, kind, sourceId, refreshToken = 0, empty, hint }: WorkProgressProps) {
  const { t } = useAppTranslation()
  const [changes, setChanges] = useState(0)
  const refresh = useCallback(() => setChanges(value => value + 1), [])
  useAttentionChange(refresh)
  // Not every work has a result to show, so its code waits until the page is idle.
  useEffect(() => preloadWhenIdle(WorkRun.preload), [])
  const target = useMemo(() => ({ identity: { kind, source_id: sourceId } as AgentWorkIdentity, space_id: spaceId }), [kind, sourceId, spaceId])
  const { item, childPage, shown, error, more } = useWorkPages(target, { revision: `${refreshToken}:${changes}` })
  if (!item && !error) return <p role="status" className="text-sm text-muted-foreground">{t('agent_work.loading')}</p>
  return <div className="space-y-3">
    {/* The owning page is already readable, so no work here means none has started or none is shown to this person. */}
    {error && error !== 'denied' && <p role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
      {t('work_ui.task.progress_failed')}<Button size="sm" variant="outline" onClick={refresh}>{t('agent_work.retry')}</Button>
    </p>}
    {item ? <Progress key={item.work_key} item={item} childPage={childPage} shown={shown} hint={hint} onChanged={refresh} onMore={() => void more()} />
      : error === 'denied' && <p className="text-sm text-muted-foreground">{empty}</p>}
  </div>
}

function Progress({ item, childPage, shown, hint, onChanged, onMore }: { item: AgentWorkItem; childPage: AgentWorkItem | null; shown: boolean; hint?: string; onChanged: () => void; onMore: () => void }) {
  const { t } = useAppTranslation()
  const store = useOptionalAttention()?.store
  const [outputs, setOutputs] = useState(false)
  const onState = useCallback((state: AgentAttentionReadState) => { store?.update(item.work_key, state, item.space_id) }, [store, item.work_key, item.space_id])
  const { group } = useShownWork(item)
  const reading = useWorkReading(item, shown, onChanged, ignore, onState, onChanged, childPage?.read_states)
  const reasons = useMemo(() => [...item.reasons, ...(childPage?.reasons ?? [])], [item, childPage])
  const decisions = useMemo(() => new Set(reasons.flatMap(reason => reason.kind === 'authorization' || reason.kind === 'run_decision' ? [reason.run_id] : [])), [reasons])
  const revision = useMemo(() => ({ item, childPage }), [item, childPage])
  const source = useMemo<ResultsSource>(() => ({ key: item.work_key,
    load: (cursor, signal) => agentAttentionApi.itemResults({ ...item.identity, space_id: item.space_id }, { cursor, limit: RESULTS_PAGE }, { signal }),
  }), [item.work_key, item.space_id, item.identity.kind, item.identity.source_id]) // eslint-disable-line react-hooks/exhaustive-deps -- identity is these two values
  const full = item.access_level === 'full'
  const conversation = full ? conversationHref(item) : null
  const proposals = reasons.filter(reason => reason.kind === 'proposal')
  return <PresentedRunDecisions.Provider value={decisions}>
    <div className="flex flex-wrap items-center gap-2">
      <Badge variant={group === 'needs_you' ? 'warning' : 'muted'}>{t(`agent_work.groups.${group}`)}</Badge>
      <span className="text-xs text-muted-foreground">{formatRelativeTime(item.last_activity_at)}</span>
      <span className="flex-1" />
      {conversation && <Button asChild size="sm" variant="ghost"><ConversationLink to={conversation}>{t('agent_work.open_conversation')}</ConversationLink></Button>}
      {full && <Button size="sm" variant="outline" onClick={() => setOutputs(true)}>{t('work_ui.outputs_options')}</Button>}
    </div>
    {reasons.length > 0 && <WorkReasons reasons={reasons} />}
    {proposals.map(reason => <Button key={reason.proposal_id} asChild size="sm" variant="outline"><ConversationLink to={`/proposals/${encodeURIComponent(reason.proposal_id)}`}>{t('agent_work.open_proposal')}</ConversationLink></Button>)}
    {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    {!full && <p className="text-xs text-muted-foreground">{t('agent_work.summary_only')}</p>}
    {reading.error && <p role="alert" className="text-xs text-destructive">{t(`agent_work.${reading.error}`)}</p>}
    <WorkOutcome item={item} childPage={childPage} reasons={reasons} revision={revision} reading={reading} onChanged={onChanged} onMoreChildren={onMore} />
    {full && <ResultsDrawer open={outputs} onOpenChange={setOutputs} title={workTitle(item, t)} source={source} />}
  </PresentedRunDecisions.Provider>
}

function ignore() {}
