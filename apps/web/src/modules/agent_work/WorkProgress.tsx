import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
import { failureKind } from './attentionStore'
import { RESULTS_PAGE, ResultsDrawer, type ResultsSource } from './ResultsDrawer'
import { useWorkReading } from './useWorkReading'
import { conversationHref, workTitle } from './workLinks'
import { WorkOutcome } from './WorkOutcome'
import { WorkReasons } from './WorkReasons'

type Read = { item: AgentWorkItem | null; error: string | null; loaded: boolean }

/**
 * Where one work stands, inside the page that owns it: the same authorized
 * aggregate, decisions and current result as Conversations, for exactly this
 * work. It follows committed changes and never claims the Task is complete.
 */
export function WorkProgress({ spaceId, kind, sourceId, refreshToken = 0, empty, hint }: {
  spaceId: string; kind: AgentWorkIdentity['kind']; sourceId: string
  /** Incremented by the page after a write that may have changed this work. */
  refreshToken?: number
  empty: string; hint?: string
}) {
  const { t } = useAppTranslation()
  const { userId, spaces } = useSpace()
  const store = useOptionalAttention()?.store
  const [read, setRead] = useState<Read>({ item: null, error: null, loaded: false })
  const [revision, setRevision] = useState(0)
  const version = useRef(store?.state.version)
  useEffect(() => {
    version.current = store?.state.version
    return store?.subscribe(() => {
      if (version.current && store.state.version !== version.current) setRevision(value => value + 1)
      version.current = store.state.version
    })
  }, [store])
  useEffect(() => {
    const controller = new AbortController()
    agentAttentionApi.item({ kind, source_id: sourceId, space_id: spaceId }, { signal: controller.signal }).then(item => {
      if (!controller.signal.aborted) setRead(current => JSON.stringify(current.item) === JSON.stringify(item) ? { ...current, error: null, loaded: true } : { item, error: null, loaded: true })
    }, cause => {
      if (controller.signal.aborted) return
      // The owning page is already readable, so no work here means none has started or none is shown to this person.
      const failure = failureKind(cause)
      setRead(current => failure === 'denied' ? { item: null, error: null, loaded: true } : { ...current, error: failure, loaded: true })
    })
    return () => controller.abort()
  }, [spaceId, kind, sourceId, refreshToken, revision])
  const refresh = useCallback(() => setRevision(value => value + 1), [])
  if (!read.loaded) return <p role="status" className="text-sm text-muted-foreground">{t('agent_work.loading')}</p>
  return <ConversationScope spaceId={spaceId} actionUserId={userId} actionRole={spaces.find(space => space.id === spaceId)?.role ?? 'member'}>
    <div className="space-y-3">
      {read.error && <p role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
        {t('work_ui.task.progress_failed')}<Button size="sm" variant="outline" onClick={refresh}>{t('agent_work.retry')}</Button>
      </p>}
      {read.item ? <Progress key={read.item.work_key} item={read.item} hint={hint} onChanged={refresh} />
        : !read.error && <p className="text-sm text-muted-foreground">{empty}</p>}
    </div>
  </ConversationScope>
}

function Progress({ item, hint, onChanged }: { item: AgentWorkItem; hint?: string; onChanged: () => void }) {
  const { t } = useAppTranslation()
  const store = useOptionalAttention()?.store
  const [outputs, setOutputs] = useState(false)
  const [childPage, setChildPage] = useState<AgentWorkItem | null>(null)
  useEffect(() => setChildPage(null), [item])
  const onState = useCallback((state: AgentAttentionReadState) => { store?.update(item.work_key, state) }, [store, item.work_key])
  const reading = useWorkReading(item, onChanged, ignore, onState, onChanged, ignore, childPage?.read_states)
  const reasons = useMemo(() => [...item.reasons, ...(childPage?.reasons ?? [])], [item, childPage])
  const decisions = useMemo(() => new Set(reasons.flatMap(reason => reason.kind === 'authorization' || reason.kind === 'run_decision' ? [reason.run_id] : [])), [reasons])
  const revision = useMemo(() => ({ item, childPage }), [item, childPage])
  const source = useMemo<ResultsSource>(() => ({ key: item.work_key,
    load: (cursor, signal) => agentAttentionApi.itemResults({ ...item.identity, space_id: item.space_id }, { cursor, limit: RESULTS_PAGE }, { signal }),
  }), [item.work_key, item.space_id, item.identity.kind, item.identity.source_id]) // eslint-disable-line react-hooks/exhaustive-deps -- identity is these two values
  const more = () => {
    const cursor = childPage ? childPage.runs_next_cursor : item.runs_next_cursor
    if (cursor) void agentAttentionApi.item({ ...item.identity, space_id: item.space_id, runs_cursor: cursor }).then(next => setChildPage(current => current
      ? { ...next, runs: [...current.runs, ...next.runs], reasons: [...current.reasons, ...next.reasons], read_states: [...current.read_states, ...next.read_states] } : next), onChanged)
  }
  const full = item.access_level === 'full'
  const conversation = full ? conversationHref(item) : null
  const proposals = reasons.filter(reason => reason.kind === 'proposal')
  return <PresentedRunDecisions.Provider value={decisions}>
    <div className="flex flex-wrap items-center gap-2">
      <Badge variant={item.group === 'needs_you' ? 'warning' : 'muted'}>{t(`agent_work.groups.${item.group}`)}</Badge>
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
    <WorkOutcome item={item} childPage={childPage} reasons={reasons} revision={revision} onDisplayed={reading.runDisplayed} onConfirm={reading.confirm} onChanged={onChanged} onMoreChildren={more} />
    {full && <ResultsDrawer open={outputs} onOpenChange={setOutputs} title={workTitle(item, t)} source={source} />}
  </PresentedRunDecisions.Provider>
}

function ignore() {}
