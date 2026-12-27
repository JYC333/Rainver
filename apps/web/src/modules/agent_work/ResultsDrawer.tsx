import { useCallback, useEffect, useRef, useState } from 'react'
import type { AgentAttentionResultPage, AgentAttentionRun } from '@rainver/protocol'
import { Button } from '../../components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog'
import { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'
import { useConversationScope } from '../conversation/ConversationScope'
import { useSpace } from '../../contexts/SpaceContext'
import { RunPluginDataPanel } from '../runs/RunPluginDataPanel'
import { WorkOptions } from '../runs/WorkOptions'
import { WorkOutputs } from '../runs/WorkOutputs'
import { useListedRuns, useRunAccess, useShownRun, useShownRuns, type RunListing } from '../runs/shownRuns'
import { WorkspaceChangesCard } from '../runs/WorkspaceChangesCard'
import { workspaceEnabled } from '../runs/useRunWorkspaceChanges'
import { listedRuns } from './listedRuns'
import { nextOrder } from './localActivity'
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
 * On-demand outputs and options of the open item: saved files, code changes
 * with their existing review and merge commands, the data consents behind them,
 * and who may see or reuse the work. The current work always has its entry, so
 * its options are reachable without any file; earlier work that left nothing
 * has none, so this is not an execution history. No entry claims the work is
 * complete. The server pages newest first; a refusal or failure is said as
 * such, never shown as "nothing".
 */
export function ResultsDrawer({ open, onOpenChange, title, source }: {
  open: boolean; onOpenChange: (open: boolean) => void; title: string; source: ResultsSource
}) {
  const { t } = useAppTranslation()
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent slideFromCenter={false} data-results-drawer
      className="inset-0 flex h-[100dvh] max-w-none translate-x-0 translate-y-0 flex-col gap-3 overflow-hidden rounded-none p-4 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,var(--app-safe-bottom))] md:inset-y-0 md:left-auto md:right-0 md:w-[min(32rem,100vw)] md:border-l md:border-border">
      <div className="shrink-0 pr-8">
        <DialogTitle className="text-base font-semibold">{t('work_ui.outputs_options')}</DialogTitle>
        <DialogDescription className="truncate text-xs text-muted-foreground" title={title}>{title}</DialogDescription>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {open && <RunResults key={source.key} source={source} />}
      </div>
    </DialogContent>
  </Dialog>
}

type ResultsState = { runs: AgentAttentionRun[]; cursor: string | null; loaded: boolean; loading: boolean; error: string | null }
const UNREAD: ResultsState = { runs: [], cursor: null, loaded: false, loading: false, error: null }

function RunResults({ source }: { source: ResultsSource }) {
  const { t } = useAppTranslation()
  const scope = useConversationScope()
  const [state, setState] = useState(UNREAD)
  const [listings, setListings] = useState<readonly RunListing[]>([])
  useListedRuns(useShownRuns(scope), listings)
  const [presence, setPresence] = useState<Record<string, boolean>>({})
  const reportPresence = useCallback((runId: string, present: boolean) => setPresence(current => current[runId] === present ? current : { ...current, [runId]: present }), [])
  const busy = useRef<AbortController | null>(null)
  const loadRef = useRef(source.load)
  loadRef.current = source.load
  const read = useCallback((cursor: string | null) => {
    // One page request at a time: a second Load more is ignored until it settles.
    if (busy.current) return
    const controller = new AbortController()
    const asked = nextOrder()
    busy.current = controller
    setState(value => ({ ...value, loading: true, error: null }))
    loadRef.current(cursor, controller.signal).then(page => {
      if (controller.signal.aborted) return
      setListings([listedRuns(page, asked)])
      setState(value => {
        const seen = new Set(value.runs.map(run => run.run_id))
        return { runs: [...value.runs, ...page.runs.filter(run => !seen.has(run.run_id))], cursor: page.next_cursor, loaded: true, loading: false, error: null }
      })
    }, cause => {
      if (controller.signal.aborted) return
      const kind = failureKind(cause)
      // A refusal removes what was read under the old access.
      setState(value => kind === 'denied' ? { ...UNREAD, error: kind } : { ...value, loading: false, error: kind })
    }).finally(() => { if (busy.current === controller) busy.current = null })
  }, [])
  // Every page belongs to the access it was read with: another starts again from the first.
  useEffect(() => {
    setState(UNREAD)
    read(null)
    return () => { busy.current?.abort(); busy.current = null }
  }, [read, scope])
  // The current work is the newest of the conversation's own, not a helper it
  // delegated to; one page can be all helpers, so the search goes on.
  const own = state.runs.find(run => !run.delegation_id && !run.retry_superseded)
  const searching = !own && state.loaded && Boolean(state.cursor) && !state.error
  useEffect(() => { if (searching && !state.loading) read(state.cursor) }, [searching, state.loading, state.cursor, read])
  const current = searching ? null : (own ?? state.runs[0])?.run_id ?? null
  const retry = () => read(state.loaded ? state.cursor : null)
  if (!state.loaded && !state.error) return <p role="status" className="text-sm text-muted-foreground">{t('agent_work.loading')}</p>
  if (!state.loaded) return <p role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
    {t(`agent_work.${state.error}`)}
    {state.error !== 'denied' && <Button size="sm" variant="outline" onClick={retry}>{t('agent_work.retry')}</Button>}
  </p>
  if (!state.runs.length && !state.cursor) return <p className="text-sm text-muted-foreground">{t('work_ui.outputs_empty')}</p>
  return <div className="space-y-3">
    {!state.loading && state.runs.every(run => presence[run.run_id] === false) && <p className="text-sm text-muted-foreground">{t(state.cursor ? 'work_ui.outputs_page_empty' : 'work_ui.outputs_empty')}</p>}
    {state.runs.map(run => <WorkResult key={run.run_id} summary={run} current={run.run_id === current} onPresence={reportPresence} />)}
    {state.error && <p role="alert" className="flex flex-wrap items-center gap-2 text-xs text-destructive">
      {t('agent_work.results_failed')}
      <Button size="sm" variant="outline" onClick={retry}>{t('agent_work.retry')}</Button>
    </p>}
    {state.cursor && !state.error && <Button size="sm" variant="outline" disabled={state.loading} aria-busy={state.loading || undefined} onClick={() => read(state.cursor)}>
      {t('work_ui.outputs_more')}
    </Button>}
  </div>
}

/** What one part of the work left behind. Unless it is the current work, it stays mounted but hidden when it left nothing, so the list says so once. */
function WorkResult({ summary, current, onPresence }: { summary: AgentAttentionRun; current: boolean; onPresence: (runId: string, present: boolean) => void }) {
  const scope = useConversationScope()
  const { userId } = useSpace()
  const { t } = useAppTranslation()
  // The page's own Run (`ShownRuns`): one it was refused is neither shown nor asked for here, and one it may ask for again is.
  const runs = useShownRuns(scope)
  const run = useShownRun(runs, summary.run_id)
  const access = useRunAccess(runs, summary.run_id)
  const [failure, setFailure] = useState<string | null>(null)
  const error = access ? failure : 'denied'
  // Unknown until read, so a part still loading is never said to have left nothing.
  const [outputs, setOutputs] = useState<boolean | null>(null)
  const [changes, setChanges] = useState(true)
  const [reads, setReads] = useState(false)
  useEffect(() => {
    if (!access) return
    let active = true
    setFailure(null)
    setOutputs(null)
    void runs.read(summary.run_id, scope).catch(cause => { if (active && !scope.signal?.aborted) setFailure(failureKind(cause)) })
    return () => { active = false }
  }, [runs, summary.run_id, scope, access])
  const loading = !error && (!run || outputs === null)
  const present = loading || Boolean(error) || outputs === true || reads || Boolean(run && workspaceEnabled(run) && changes)
  useEffect(() => onPresence(summary.run_id, present), [onPresence, summary.run_id, present])
  return <section hidden={!present && !current} className="space-y-2 rounded-md border border-border p-3" aria-label={summary.agent_name ?? t('agent_work.agent_fallback')}>
    <div className="flex min-w-0 flex-wrap items-baseline gap-2">
      <span className="min-w-0 flex-1 truncate text-sm font-medium">{summary.agent_name ?? t('agent_work.agent_fallback')}</span>
      <span className="text-xs text-muted-foreground">{formatDateTime(summary.ended_at ?? summary.started_at ?? null)}</span>
    </div>
    {error && <p role="alert" className="text-xs text-destructive">{t(`agent_work.${error}`)}</p>}
    {loading && <p role="status" className="text-xs text-muted-foreground">{t('agent_work.loading')}</p>}
    {run && <>
      <WorkOutputs runId={run.id} refresh={run.status} onPresence={setOutputs} />
      {workspaceEnabled(run) && <WorkspaceChangesCard run={run} onPresence={setChanges} />}
      <RunPluginDataPanel run={run} currentUserId={userId} onPresence={setReads} />
      <WorkOptions run={run} />
    </>}
  </section>
}
