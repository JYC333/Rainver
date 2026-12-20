import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { RUN_TERMINAL_STATUS_VALUES, type AgentWorkItem } from '@rainver/protocol'
import { agentAttentionApi, runsApi } from '../../api/client'
import type { Run } from '../../types/api'
import { SpaceLink, useSpaceNavigate } from '../../core/spaceNav'
import { useSpace } from '../../contexts/SpaceContext'
import { useAppTranslation } from '../../i18n'
import { Button } from '../../components/ui/button'
import { Card } from '../../components/ui/card'
import { EmptyState } from '../../components/ui/empty-state'
import { Skeleton } from '../../components/ui/skeleton'
import { ConversationScope } from '../conversation/ConversationScope'
import { useOptionalAttention } from '../agent_work/AgentAttentionProvider'
import { failureKind } from '../agent_work/attentionStore'
import { useNarrowViewport } from '../agent_work/useNarrowViewport'
import { WorkDetail } from '../agent_work/WorkDetail'
import { workOwnerHref } from '../agent_work/workLinks'
import { WorkOutputs } from './WorkOutputs'

type Found =
  | { kind: 'work'; item: AgentWorkItem }
  /** A bounded background step with no Agent, so no Agent work of its own. */
  | { kind: 'background'; run: Run }
  | { kind: 'missing' | 'failed' }

/**
 * Where links to one execution lead: its Task, else its conversation, else the
 * work itself. Old bookmarks and notifications arrive here, so a missing or
 * refused target still offers the places work normally lives.
 */
export default function WorkLocatorPage() {
  const { runId = '' } = useParams()
  const { activeSpaceId } = useSpace()
  return activeSpaceId
    ? <WorkLocator key={`${activeSpaceId}:${runId}`} spaceId={activeSpaceId} runId={runId} />
    : <Unavailable kind="missing" />
}

function WorkLocator({ spaceId, runId }: { spaceId: string; runId: string }) {
  const { t } = useAppTranslation()
  const go = useSpaceNavigate()
  const navigate = useNavigate()
  const narrow = useNarrowViewport()
  const { spacesLoading } = useSpace()
  const [found, setFound] = useState<Found | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [revision, setRevision] = useState(0)
  const store = useOptionalAttention()?.store
  const version = useRef(store?.state.version)
  const goRef = useRef(go)
  goRef.current = go
  useEffect(() => {
    const controller = new AbortController()
    const options = { spaceId, signal: controller.signal }
    setFound(null)
    void (async (): Promise<Found | null> => {
      try {
        const item = await agentAttentionApi.item({ kind: 'run', source_id: runId, space_id: spaceId }, { signal: controller.signal })
        const owner = workOwnerHref(item)
        if (!owner) return { kind: 'work', item }
        if (!controller.signal.aborted) goRef.current(owner, { replace: true })
        return null
      } catch (cause) {
        if (failureKind(cause) !== 'denied') return { kind: 'failed' }
      }
      try {
        const run = await runsApi.get(runId, options)
        const task = run.linked_tasks?.[0]
        // Agent work refused above stays refused: only processing without an Agent is background.
        if (!task) return run.execution_kind === 'agent' || run.agent_id ? { kind: 'missing' } : { kind: 'background', run }
        if (!controller.signal.aborted) goRef.current(`/tasks/${encodeURIComponent(task.id)}`, { replace: true })
        return null
      } catch (cause) {
        return { kind: failureKind(cause) === 'denied' ? 'missing' : 'failed' }
      }
    })().then(next => { if (next && !controller.signal.aborted) setFound(next) })
    return () => controller.abort()
  }, [spaceId, runId, attempt])
  // Committed source changes reread the open work, as they do beside the list.
  useEffect(() => store?.subscribe(() => {
    if (version.current && store.state.version !== version.current) setRevision(value => value + 1)
    version.current = store.state.version
  }), [store])
  const retry = useCallback(() => setAttempt(value => value + 1), [])
  const refresh = useCallback(() => setRevision(value => value + 1), [])
  if (!found || spacesLoading) return <div className="max-w-4xl space-y-4 p-3 md:p-6">
    <p role="status" className="text-sm text-muted-foreground">{t('work_ui.finding')}</p>
    <Skeleton className="h-40 w-full" />
  </div>
  if (found.kind === 'work') return <div data-work-page className="h-full min-h-0">
    <WorkDetail source={found.item} revision={revision} refreshToken={0} compact={narrow} listError={null} loading={false}
      onDenied={ignore} onReadPreviewCancelled={ignore} onReadState={ignore} onRefresh={refresh} onChanged={refresh}
      onClose={() => navigate('/agent-work')} onUnread={() => navigate('/agent-work')} />
  </div>
  if (found.kind === 'background') return <BackgroundWork run={found.run} onRefresh={retry} />
  return <Unavailable kind={found.kind} onRetry={found.kind === 'failed' ? retry : undefined} />
}

function ignore() {}

const TERMINAL = new Set<string>(RUN_TERMINAL_STATUS_VALUES)
function backgroundStatus(status: string): string {
  if (status === 'succeeded' || status === 'degraded') return 'finished'
  if (status === 'cancelled') return 'cancelled'
  if (TERMINAL.has(status)) return 'failed'
  return status === 'running' || status === 'cancelling' ? 'active' : 'waiting'
}

function BackgroundWork({ run, onRefresh }: { run: Run; onRefresh: () => void }) {
  const { t } = useAppTranslation()
  return <ConversationScope spaceId={run.space_id}><div className="max-w-4xl space-y-4 p-3 md:p-6">
    <h1 className="text-xl font-semibold tracking-tight">{t('work_ui.background_title')}</h1>
    <Card className="space-y-3 p-4">
      <p role="status" className="text-sm">{t(`work_ui.background_status.${backgroundStatus(run.status)}`)}</p>
      <WorkOutputs runId={run.id} refresh={run.status} />
      <div className="flex flex-wrap gap-2">
        {run.project_id && <Button asChild size="sm" variant="outline"><SpaceLink to={`/projects/${encodeURIComponent(run.project_id)}`}>{t('work_ui.open_project')}</SpaceLink></Button>}
        {!TERMINAL.has(run.status) && <Button size="sm" variant="ghost" onClick={onRefresh}>{t('agent_work.refresh')}</Button>}
      </div>
    </Card>
  </div></ConversationScope>
}

function Unavailable({ kind, onRetry }: { kind: 'missing' | 'failed'; onRetry?: () => void }) {
  const { t } = useAppTranslation()
  return <div className="p-3 md:p-6"><EmptyState
    title={t(kind === 'missing' ? 'work_ui.missing_title' : 'work_ui.failed_title')}
    description={kind === 'missing' ? t('work_ui.missing_description') : t('agent_work.failed')}
    action={<div className="flex flex-wrap justify-center gap-2">
      {onRetry && <Button size="sm" onClick={onRetry}>{t('agent_work.retry')}</Button>}
      <Button asChild size="sm" variant="outline"><SpaceLink to="/agent-work">{t('work_ui.open_conversations')}</SpaceLink></Button>
      <Button asChild size="sm" variant="outline"><SpaceLink to="/tasks">{t('work_ui.open_tasks')}</SpaceLink></Button>
    </div>} /></div>
}
