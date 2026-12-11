import { useCallback, useEffect, useRef, useState } from 'react'
import { ExternalLink } from 'lucide-react'
import type { AgentAttentionResultPage, AgentAttentionRun } from '@rainver/protocol'
import { runsApi } from '../../api/client'
import type { Run } from '../../types/api'
import { Button } from '../../components/ui/button'
import { StatusBadge } from '../../components/ui/badge'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog'
import { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'
import { ConversationLink, useConversationScope } from '../conversation/ConversationScope'
import { WorkspaceChangesCard } from '../runs/WorkspaceChangesCard'
import { workspaceEnabled } from '../runs/useRunWorkspaceChanges'
import { failureKind } from './useAgentWorkList'

/** Results per server page. */
export const RESULTS_PAGE = 5

/** Where a drawer reads its results: one server keyset page per call, newest first. */
export type ResultsSource = {
  /** Changes when the subject changes; the drawer then starts again from the first page. */
  key: string
  load: (cursor: string | null, signal: AbortSignal) => Promise<AgentAttentionResultPage>
}

/**
 * On-demand execution results beside the open item: each Run's recorded
 * status, its workspace changes and verification through the existing
 * WorkspaceChangesCard, and its Run detail link. Runs come from the server in
 * its stable newest-first order, one page at a time; a refusal or failure is
 * said as such, never shown as "no results".
 */
export function ResultsDrawer({ open, onOpenChange, title, source }: {
  open: boolean; onOpenChange: (open: boolean) => void; title: string; source: ResultsSource
}) {
  const { t } = useAppTranslation()
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent slideFromCenter={false} data-results-drawer
      className="inset-0 flex h-[100dvh] max-w-none translate-x-0 translate-y-0 flex-col gap-3 overflow-hidden rounded-none p-4 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,var(--app-safe-bottom))] md:inset-y-0 md:left-auto md:right-0 md:w-[min(32rem,100vw)] md:border-l md:border-border">
      <div className="shrink-0 pr-8">
        <DialogTitle className="text-base font-semibold">{t('agent_work.results_title')}</DialogTitle>
        <DialogDescription className="truncate text-xs text-muted-foreground" title={title}>{title}</DialogDescription>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {open && <RunResults key={source.key} source={source} />}
      </div>
    </DialogContent>
  </Dialog>
}

type ResultsState = { runs: AgentAttentionRun[]; cursor: string | null; loaded: boolean; loading: boolean; error: string | null }

function RunResults({ source }: { source: ResultsSource }) {
  const { t } = useAppTranslation()
  const [state, setState] = useState<ResultsState>({ runs: [], cursor: null, loaded: false, loading: false, error: null })
  const busy = useRef<AbortController | null>(null)
  const loadRef = useRef(source.load)
  loadRef.current = source.load
  const read = useCallback((cursor: string | null) => {
    // One page request at a time: a second Load more is ignored until it settles.
    if (busy.current) return
    const controller = new AbortController()
    busy.current = controller
    setState(value => ({ ...value, loading: true, error: null }))
    loadRef.current(cursor, controller.signal).then(page => {
      if (controller.signal.aborted) return
      setState(value => {
        const seen = new Set(value.runs.map(run => run.run_id))
        return { runs: [...value.runs, ...page.runs.filter(run => !seen.has(run.run_id))], cursor: page.next_cursor, loaded: true, loading: false, error: null }
      })
    }, cause => {
      if (controller.signal.aborted) return
      const kind = failureKind(cause)
      // A refusal removes what was read under the old access.
      setState(value => kind === 'denied' ? { runs: [], cursor: null, loaded: false, loading: false, error: kind } : { ...value, loading: false, error: kind })
    }).finally(() => { if (busy.current === controller) busy.current = null })
  }, [])
  useEffect(() => {
    read(null)
    return () => { busy.current?.abort(); busy.current = null }
  }, [read])
  const retry = () => read(state.loaded ? state.cursor : null)
  if (!state.loaded && !state.error) return <p role="status" className="text-sm text-muted-foreground">{t('agent_work.loading')}</p>
  if (!state.loaded) return <p role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
    {t(`agent_work.${state.error}`)}
    {state.error !== 'denied' && <Button size="sm" variant="outline" onClick={retry}>{t('agent_work.retry')}</Button>}
  </p>
  if (!state.runs.length && !state.cursor) return <p className="text-sm text-muted-foreground">{t('agent_work.results_empty')}</p>
  return <div className="space-y-3">
    {state.runs.map(run => <RunResult key={run.run_id} summary={run} />)}
    {state.error && <p role="alert" className="flex flex-wrap items-center gap-2 text-xs text-destructive">
      {t('agent_work.results_failed')}
      <Button size="sm" variant="outline" onClick={retry}>{t('agent_work.retry')}</Button>
    </p>}
    {state.cursor && !state.error && <Button size="sm" variant="outline" disabled={state.loading} aria-busy={state.loading || undefined} onClick={() => read(state.cursor)}>
      {t('agent_work.results_more')}
    </Button>}
  </div>
}

function RunResult({ summary }: { summary: AgentAttentionRun }) {
  const scope = useConversationScope()
  const { t } = useAppTranslation()
  const [run, setRun] = useState<Run | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let active = true
    void runsApi.get(summary.run_id, scope).then(value => { if (active) { setRun(value); setError(null) } })
      .catch(cause => { if (active) setError(failureKind(cause)) })
    return () => { active = false }
  }, [summary.run_id, scope])
  return <section className="space-y-2 rounded-md border border-border p-3" aria-label={summary.agent_name ?? t('agent_work.agent_fallback')}>
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <span className="min-w-0 flex-1 truncate text-sm font-medium">{summary.agent_name ?? t('agent_work.agent_fallback')}</span>
      <StatusBadge status={(run ?? summary).status} label={t(`agent_work.status.${(run ?? summary).status}`)} />
    </div>
    <p className="text-xs text-muted-foreground">{formatDateTime(summary.ended_at ?? summary.started_at ?? null)}</p>
    {error && <p role="alert" className="text-xs text-destructive">{t(`agent_work.${error}`)}</p>}
    {!run && !error && <p role="status" className="text-xs text-muted-foreground">{t('agent_work.loading')}</p>}
    {run && (workspaceEnabled(run) ? <WorkspaceChangesCard run={run} /> : <p className="text-xs text-muted-foreground">{t('agent_work.results_no_workspace')}</p>)}
    <Button asChild size="sm" variant="ghost" className="gap-1.5">
      <ConversationLink to={`/runs/${summary.run_id}`}><ExternalLink className="size-3.5" />{t('agent_work.open_run')}</ConversationLink>
    </Button>
  </section>
}
