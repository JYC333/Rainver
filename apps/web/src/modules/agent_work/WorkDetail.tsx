import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ChevronRight, ExternalLink, ListChecks, MailOpen, MoreHorizontal, RefreshCw } from 'lucide-react'
import type { AgentAttentionReadState, AgentAttentionReason, AgentWorkItem } from '@rainver/protocol'
import { agentAttentionApi } from '../../api/client'
import { Button } from '../../components/ui/button'
import { StatusBadge } from '../../components/ui/badge'
import { formatDateTime } from '../../i18n/format'
import { cn } from '../../lib/utils'
import { useSpace } from '../../contexts/SpaceContext'
import { ConversationLink, ConversationScope, useConversationScope } from '../conversation/ConversationScope'
import { useAppTranslation } from '../../i18n'
import { formatNumber } from '../../i18n/format'
import { useWorkReading } from './useWorkReading'
import { AttentionViewingGroup } from './AgentAttentionProvider'
import { failureKind } from './useAgentWorkList'
import { WorkReasons } from './WorkReasons'
import { WorkConversation, conversationTarget, type LocateRequest, type LocateResult } from './WorkConversation'
import { WorkReasonActions } from './WorkReasonActions'
import { RESULTS_PAGE, ResultsDrawer, type ResultsSource } from './ResultsDrawer'
import { WorkRun } from './WorkRun'
import { ConversationRunControls, PresentedRunDecisions } from '../conversation/ConversationRunControls'
import { Card } from '../../components/ui/card'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../components/ui/dropdown-menu'
import { MobileConversationBack } from '../conversation/mobile/MobileConversationNavigation'
import { focusFirst, useFocusHandoff } from './useFocusHandoff'

type DetailProps = {
  source: AgentWorkItem; revision: number
  /** Incremented by the page's explicit refresh: rereads the item and retries nested content reads. */
  refreshToken: number
  /** Single-pane layout (a phone, or a frame too narrow for list and detail): one compact header with Back, secondary actions in a menu. */
  compact: boolean
  /** List failure to show here when the page header is hidden. */
  listError: string | null
  loading: boolean
  onReadPreviewCancelled: () => void
  onRefresh: () => void; onClose: () => void; onUnread: () => void; onChanged: () => void; onReadState: (state: AgentAttentionReadState) => void
}

export function WorkDetail(props: DetailProps) {
  const { userId, spaces } = useSpace()
  const { source } = props
  return <ConversationScope spaceId={source.space_id} actionUserId={userId} actionRole={spaces.find(space => space.id === source.space_id)?.role ?? 'member'}>
    <DetailLoader {...props} />
  </ConversationScope>
}

export type DetailLink = { key: string; to: string; label: string }
/** The unread action the loaded content's reading lifetime contributes to the persistent header. */
type UnreadAction = { busy: boolean; mark: () => void }

/** Navigation for a loaded work: its conversation, Task and every loaded page's Proposals. */
function detailLinks(item: AgentWorkItem, reasons: AgentAttentionReason[], t: (key: string) => string): DetailLink[] {
  const href = item.access_level === 'full' ? conversationHref(item) : null
  return [
    ...(href ? [{ key: 'conversation', to: href, label: t('agent_work.open_conversation') }] : []),
    ...item.operations.filter(operation => operation.kind === 'open_task').map(operation => ({ key: operation.task_id, to: `/tasks/${operation.task_id}`, label: t('agent_work.open_task') })),
    ...reasons.filter(reason => reason.kind === 'proposal').map(reason => ({ key: reason.proposal_id, to: `/proposals/${reason.proposal_id}`, label: t('agent_work.open_proposal') })),
  ]
}
export function conversationHref(item: AgentWorkItem): string | null {
  const target = item.operations.find(operation => operation.kind === 'open_session')
  if (target?.kind !== 'open_session') return null
  return target.room_id ? `/rooms/${encodeURIComponent(target.room_id)}?conversation=${encodeURIComponent(target.session_id)}`
    : `/agents/${encodeURIComponent(target.agent_id)}/chat?session=${encodeURIComponent(target.session_id)}`
}

/** Detail width (px) from which Mark unread keeps its label and the first link stays inline. */
const WIDE_DETAIL = 640

/** Whether the element is at least `min` wide; true until it has a laid-out width (and without ResizeObserver). */
function useWideElement(min: number) {
  // A callback ref: the measured row remounts when the layout switches between phone and desktop.
  const [element, ref] = useState<HTMLDivElement | null>(null)
  const [wide, setWide] = useState(true)
  useLayoutEffect(() => {
    if (!element || typeof ResizeObserver === 'undefined') return
    const measure = () => {
      const width = element.getBoundingClientRect().width
      if (width > 0) setWide(width >= min)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [element, min])
  return [ref, wide] as const
}

/** Named overflow menu for actions that do not fit the header row; it scrolls within the viewport. */
function MoreActions({ children, className }: { children: ReactNode; className?: string }) {
  const { t } = useAppTranslation()
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button data-detail-action="more" size="sm" variant="ghost" className={cn('shrink-0', className)} aria-label={t('agent_work.more_actions')} title={t('agent_work.more_actions')}><MoreHorizontal className="size-5" /></Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent data-detail-menu align="end" collisionPadding={8} className="max-h-[var(--radix-dropdown-menu-content-available-height)] max-w-[calc(100vw-1rem)] overflow-y-auto">
      {children}
    </DropdownMenuContent>
  </DropdownMenu>
}

/**
 * The detail's only header. On a desktop the list stays beside the detail
 * (hidden and restored from the workspace's own control), so the header has
 * no Back: a wide pane keeps title, the first navigation link and Mark unread
 * in one row, with further links in a named More actions menu; a narrow pane
 * shows Mark unread as a named icon with a tooltip and moves every link into
 * that menu so the title keeps its width. A phone keeps Back and title and
 * moves everything else into the menu.
 *
 * Switching between these layouts (48rem, or a 640px pane) can remove the
 * focused control; focus then moves to the same action in the new layout, or
 * More actions, or Back, or the title. Focus elsewhere is not moved.
 */
export function DetailHeader({ title, compact, loading, onClose, onRefresh, unread, links = [], onResults }: {
  title: string; compact: boolean; loading: boolean; onClose: () => void; onRefresh: () => void
  unread?: { busy: boolean; mark: () => void }; links?: DetailLink[]
  /** Opens the on-demand results drawer; absent when there is nothing the viewer may read there. */
  onResults?: () => void
}) {
  const { t } = useAppTranslation()
  const [row, wide] = useWideElement(WIDE_DETAIL)
  const header = useRef<HTMLElement | null>(null)
  const setHeader = useCallback((element: HTMLDivElement | null) => { header.current = element; row(element) }, [row])
  // Back exists only in the single-pane layout; the page hands its focus to the opened row when it disappears.
  useFocusHandoff(`${compact}:${wide}`, element => {
    const action = element.closest('[data-detail-action]')?.getAttribute('data-detail-action')
    return action === 'back' ? null : action ?? (element.closest('[data-detail-menu]') ? 'more' : null)
  },
    name => { focusFirst([...[name, 'more', 'back'].map(candidate => header.current?.querySelector(`[data-detail-action="${CSS.escape(candidate)}"]`)), header.current?.querySelector('[data-detail-title]')]) })
  // A link keeps one action name inline and in the menu, so a width switch focuses the same link.
  const linkItem = (link: DetailLink) => <DropdownMenuItem key={link.key} data-detail-action={`link:${link.key}`} asChild><ConversationLink to={link.to}><ExternalLink className="size-4" />{link.label}</ConversationLink></DropdownMenuItem>
  if (!compact) {
    const inline = wide ? links.slice(0, 1) : []
    const overflow = links.slice(inline.length)
    return <div ref={setHeader} data-work-detail-header className="flex h-14 shrink-0 items-center gap-2 border-b border-border px-3">
      <h2 data-detail-title tabIndex={-1} className="min-w-0 flex-1 truncate pl-1 text-base font-semibold tracking-tight outline-none" title={title}>{title}</h2>
      <div className="flex shrink-0 items-center justify-end gap-1">
        {inline.map(link => <Button key={link.key} data-detail-action={`link:${link.key}`} asChild size="sm" variant="ghost" className="gap-1.5">
          <ConversationLink to={link.to}><ExternalLink className="size-3.5" />{link.label}</ConversationLink>
        </Button>)}
        {/* A named icon with a tooltip, so the title keeps its width beside the labelled actions. */}
        {onResults && <Button data-detail-action="results" size="sm" variant="ghost" className="px-2" onClick={onResults}
          aria-label={t('agent_work.results')} title={t('agent_work.results')}>
          <ListChecks className="size-3.5" />
        </Button>}
        {unread && <Button data-work-unread data-detail-action="unread" size="sm" variant="outline" className="gap-1.5" disabled={unread.busy} onClick={unread.mark}
          aria-label={wide ? undefined : t('agent_work.mark_unread')} title={wide ? undefined : t('agent_work.mark_unread')}>
          <MailOpen className="size-3.5" />{wide && t('agent_work.mark_unread')}
        </Button>}
        {overflow.length > 0 && <MoreActions className="px-2">{overflow.map(linkItem)}</MoreActions>}
      </div>
    </div>
  }
  return <header ref={header} className="flex shrink-0 items-center gap-1 border-b border-border bg-card p-2" data-mobile-conversation-header>
    <span data-detail-action="back" className="contents"><MobileConversationBack onClick={onClose} label={t('agent_work.back')} /></span>
    <h2 data-detail-title tabIndex={-1} className="min-w-0 flex-1 truncate text-sm font-semibold outline-none" title={title}>{title}</h2>
    <MoreActions className="min-h-11 min-w-11">
      <DropdownMenuItem disabled={loading} onSelect={onRefresh}><RefreshCw className="size-4" />{t('agent_work.refresh')}</DropdownMenuItem>
      {onResults && <DropdownMenuItem onSelect={onResults}><ListChecks className="size-4" />{t('agent_work.results')}</DropdownMenuItem>}
      {unread && <DropdownMenuItem data-work-unread disabled={unread.busy} onSelect={unread.mark}><MailOpen className="size-4" />{t('agent_work.mark_unread')}</DropdownMenuItem>}
      {links.map(linkItem)}
    </MoreActions>
  </header>
}

function appendChildren(previous: AgentWorkItem | null, next: AgentWorkItem): AgentWorkItem {
  return { ...next, runs: [...(previous?.runs ?? []), ...next.runs], reasons: [...(previous?.reasons ?? []), ...next.reasons], read_states: [...(previous?.read_states ?? []), ...next.read_states] }
}

/**
 * Reasons of every loaded child page. The server sends the work's own reasons
 * on the first page and each Run's reasons on that Run's page, so later pages
 * carry reasons the first page does not; each is shown once, as sent.
 */
function loadedReasons(item: AgentWorkItem, childPage: AgentWorkItem | null): AgentAttentionReason[] {
  const seen = new Set<string>()
  return [...item.reasons, ...(childPage?.reasons ?? [])].filter(reason => {
    const key = JSON.stringify(reason)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function DetailLoader({ source, revision, refreshToken, compact, listError, loading: listLoading, onRefresh, onClose, onUnread, onChanged, onReadState, onReadPreviewCancelled }: DetailProps) {
  const { t } = useAppTranslation()
  const [item, setItem] = useState<AgentWorkItem | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [retry, setRetry] = useState(0)
  const loadedRetry = useRef(0)
  const [loading, setLoading] = useState(false)
  const scope = useConversationScope()
  const cursorBusy = useRef(false)
  const childRequest = useRef<AbortController | null>(null)
  const itemRequest = useRef<AbortController | null>(null)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [childPage, setChildPage] = useState<AgentWorkItem | null>(null)
  const childPages = useRef(1)
  /**
   * Failed reauthorization removes everything read under the old access: the
   * item, loaded child pages and which Runs were expanded. The header then
   * shows a generic title, never the list snapshot's title of denied work,
   * until an authorized read succeeds: a later offline or server failure
   * does not prove access and keeps the title generic.
   */
  const [denied, setDenied] = useState(false)
  const removeProtected = useCallback(() => {
    setDenied(true)
    setItem(null)
    setChildPage(null)
    setExpanded(new Set())
    childPages.current = 1
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    itemRequest.current = controller
    childRequest.current?.abort()
    cursorBusy.current = true
    setLoading(true)
    void (async () => {
      const target = { ...source.identity, space_id: source.space_id }
      const next = await agentAttentionApi.item(target, { signal: controller.signal })
      if (!controller.signal.aborted && (next.access_level !== 'full' || next.runs_next_cursor
        || !next.operations.some(operation => operation.kind === 'open_session'))) onReadPreviewCancelled()
      let children: AgentWorkItem | null = null
      let cursor = next.runs_next_cursor, pages = 1
      while (!controller.signal.aborted && pages < childPages.current && cursor) {
        const page = await agentAttentionApi.item({ ...target, runs_cursor: cursor }, { signal: controller.signal })
        children = appendChildren(children, page)
        cursor = page.runs_next_cursor; pages++
      }
      if (controller.signal.aborted) return
      childPages.current = pages
      // Unrelated invalidations preserve content references; an explicit retry
      // must also retry failed nested reads even if the summary did not change.
      const attempt = retry + refreshToken
      const retried = loadedRetry.current !== attempt
      loadedRetry.current = attempt
      setItem(current => !retried && JSON.stringify(current) === JSON.stringify(next) ? current : next)
      setChildPage(current => JSON.stringify(current) === JSON.stringify(children) ? current : children)
      setError(null)
      setDenied(false)
    })().catch(cause => {
      if (!controller.signal.aborted) {
        onReadPreviewCancelled()
        const kind = failureKind(cause)
        setError(kind)
        if (kind === 'denied') removeProtected()
      }
    }).finally(() => { if (!controller.signal.aborted) { cursorBusy.current = false; setLoading(false) } })
    return () => { controller.abort(); childRequest.current?.abort() }
  }, [source.identity, source.space_id, revision, retry, refreshToken, removeProtected, onReadPreviewCancelled])
  const conflict = useCallback(() => setRetry(value => value + 1), [])
  const readError = useCallback((cause: unknown) => {
    onReadPreviewCancelled()
    const kind = failureKind(cause)
    setError(kind)
    if (kind === 'denied') {
      itemRequest.current?.abort()
      childRequest.current?.abort()
      setLoading(false)
      removeProtected()
    }
  }, [removeProtected, onReadPreviewCancelled])
  const moreChildren = async () => {
    const cursor = childPage ? childPage.runs_next_cursor : item?.runs_next_cursor
    if (!cursor || cursorBusy.current) return
    cursorBusy.current = true
    const controller = new AbortController()
    childRequest.current = controller
    try {
      const next = await agentAttentionApi.item({ ...source.identity, space_id: source.space_id, runs_cursor: cursor }, { signal: controller.signal })
      if (scope.signal?.aborted || controller.signal.aborted) return
      childPages.current++
      setChildPage(previous => appendChildren(previous, next))
    } catch (cause) { if (!controller.signal.aborted && !scope.signal?.aborted) readError(cause) }
    finally { if (childRequest.current === controller && !controller.signal.aborted) cursorBusy.current = false }
  }
  // One header for the whole open, so Back keeps focus while the item loads or refreshes.
  const [unreadAction, setUnreadAction] = useState<UnreadAction | null>(null)
  const [resultsOpen, setResultsOpen] = useState(false)
  // The drawer pages this work's results on the server in its own newest-first order, not the loaded child pages.
  const resultsSource = useMemo<ResultsSource>(() => ({
    key: source.work_key,
    load: (cursor, signal) => agentAttentionApi.itemResults({ ...source.identity, space_id: source.space_id }, { cursor, limit: RESULTS_PAGE }, { signal }),
  }), [source.work_key, source.identity, source.space_id])
  const links = useMemo(() => item ? detailLinks(item, loadedReasons(item, childPage), t) : [], [item, childPage, t])
  const alerts = <>
    {listError && listError !== error && <p role="alert" className="shrink-0 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">{t(`agent_work.${listError}`)}</p>}
    {error && <p role="alert" className="shrink-0 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">{t(`agent_work.${error}`)}</p>}
  </>
  return <div className="flex h-full min-h-0 flex-col">
    <DetailHeader title={denied ? t('agent_work.detail') : item?.title ?? source.title} compact={compact} loading={loading || listLoading} onClose={onClose} onRefresh={onRefresh}
      unread={item ? unreadAction ?? undefined : undefined} links={links}
      onResults={item?.access_level === 'full' ? () => setResultsOpen(true) : undefined} />
    {item?.access_level === 'full' && <ResultsDrawer open={resultsOpen} onOpenChange={setResultsOpen} title={item.title} source={resultsSource} />}
    {!item ? <div className="flex min-h-0 flex-1 flex-col gap-3 p-3 md:p-4">
      {alerts}
      {!error && <p role="status" className="text-sm text-muted-foreground">{t('agent_work.loading')}</p>}
    </div> : <ConversationScope spaceId={item.space_id}><DetailContent item={item} childPage={childPage} compact={compact} alerts={alerts} onUnreadAction={setUnreadAction}
      onConflict={conflict} onUnread={onUnread} onChanged={onChanged} onReadState={onReadState} onReadError={readError} onReadPreviewCancelled={onReadPreviewCancelled}
      expanded={expanded} onToggle={id => setExpanded(current => { const next = new Set(current); if (!next.delete(id)) next.add(id); return next })}
      onMoreChildren={() => void moreChildren()} /></ConversationScope>}
  </div>
}

function DetailContent({ item, childPage, compact, alerts, onUnreadAction, onConflict, onUnread, onChanged, onReadState, onReadError, onReadPreviewCancelled, expanded, onToggle, onMoreChildren }: {
  item: AgentWorkItem; childPage: AgentWorkItem | null; compact: boolean; alerts: ReactNode; onUnreadAction: (action: UnreadAction | null) => void; onConflict: () => void; onUnread: () => void; onChanged: () => void;
  onReadState: (state: AgentAttentionReadState) => void; onReadError: (cause: unknown) => void; onReadPreviewCancelled: () => void; expanded: Set<string>; onToggle: (id: string) => void; onMoreChildren: () => void
}) {
  const { t } = useAppTranslation()
  const reading = useWorkReading(item, onConflict, onUnread, onReadState, onReadError, onReadPreviewCancelled, childPage?.read_states)
  const messagesDisplayed = useCallback((ids: string[]) => {
    reading.messagesDisplayed(ids)
    if (item.runs_next_cursor || item.read_states.some(state => state.unread &&
      (state.subject.kind !== 'message' || !ids.includes(state.subject.message_id)))) onReadPreviewCancelled()
  }, [reading.messagesDisplayed, item.read_states, item.runs_next_cursor, onReadPreviewCancelled])
  const reasons = useMemo(() => loadedReasons(item, childPage), [item, childPage])
  useEffect(() => {
    reading.confirm(state => (state.subject.kind === 'task' && item.identity.kind === 'task' && state.subject.task_id === item.identity.source_id)
      || (state.subject.kind === 'task_merge' && reasons.some(reason => reason.kind === 'task_merge' && state.subject.kind === 'task_merge' && reason.merge_id === state.subject.merge_id)))
  }, [reading.confirm, item.identity, reasons])
  const conversation = item.operations.some(operation => operation.kind === 'open_session') && item.access_level === 'full'
  const sessionId = conversation ? conversationTarget(item)?.session_id : undefined
  // An authorized open question is shown in its original message as the detail opens.
  const [locate, setLocate] = useState<LocateRequest | null>(() => {
    const question = sessionId ? reasons.find(reason => reason.kind === 'awaiting_answer' && reason.session_id === sessionId) : undefined
    return question?.kind === 'awaiting_answer' ? { messageId: question.message_id, token: 1 } : null
  })
  const [located, setLocated] = useState<LocateResult | null>(null)
  const locateQuestion = useCallback((messageId: string) => setLocate(current => ({ messageId, token: (current?.token ?? 0) + 1 })), [])
  const contentRoot = useRef<HTMLDivElement>(null)
  const [decisionTarget, setDecisionTarget] = useState<{ runId: string; token: number } | null>(null)
  const decisionRuns = useMemo(() => new Set(conversation ? reasons.flatMap(reason => reason.kind === 'run_decision' || reason.kind === 'authorization' ? [reason.run_id] : []) : []), [reasons, conversation])
  const [historyOpen, setHistoryOpen] = useState(false)
  const allRuns = [...item.runs, ...(childPage?.runs ?? [])]
  // Keep the selected result stable while child windows/background refreshes arrive.
  const [primaryId, setPrimaryId] = useState<string>()
  const eligible = item.runs.filter(run => !run.retry_superseded)
  const primary = allRuns.find(run => run.run_id === primaryId && !run.retry_superseded)
    ?? eligible.find(run => item.reasons.some(reason => 'run_id' in reason && reason.run_id === run.run_id))
    ?? eligible.reduce<(typeof eligible)[number] | undefined>((latest, run) => {
      const time = run.ended_at ?? run.started_at ?? ''
      return !latest || time.localeCompare(latest.ended_at ?? latest.started_at ?? '') > 0 ? run : latest
    }, undefined)
  useEffect(() => setPrimaryId(primary?.run_id), [primary?.run_id])
  const history = allRuns.filter(run => run.run_id !== primary?.run_id)
  const runRevision = useMemo(() => ({ item, childPage }), [item, childPage])
  const pendingControls = decisionRuns.size > 0 ? [...decisionRuns].map(runId => <Card key={runId} className="p-3" data-decision-run={runId}>
    <p className="text-sm font-medium">{t('conversation_ui.run.pending_action')}</p>
    <ConversationRunControls runId={runId} reviewOnly onChanged={onChanged} onAuthorizationDisplayed={ids => reading.runDisplayed(runId, ids)} />
  </Card>) : undefined
  // A decision is shown at its existing controls: the conversation's decision card, the result, or its history entry.
  const locateDecision = useCallback((runId: string) => {
    if (!conversation && history.some(run => run.run_id === runId)) {
      setHistoryOpen(true)
      if (!expanded.has(runId)) onToggle(runId)
    }
    setDecisionTarget(current => ({ runId, token: (current?.token ?? 0) + 1 }))
  }, [conversation, history, expanded, onToggle])
  useEffect(() => {
    if (!decisionTarget) return
    const frame = requestAnimationFrame(() => contentRoot.current?.querySelector(`[data-decision-run="${CSS.escape(decisionTarget.runId)}"]`)?.scrollIntoView?.({ block: 'center' }))
    return () => cancelAnimationFrame(frame)
  }, [decisionTarget])
  const canMarkUnread = item.read_states.length > 0
  const { busy, markUnread } = reading
  useEffect(() => {
    onUnreadAction(canMarkUnread ? { busy, mark: () => void markUnread() } : null)
  }, [onUnreadAction, canMarkUnread, busy, markUnread])
  // Removed content (including denied access) also removes its header command.
  useEffect(() => () => onUnreadAction(null), [onUnreadAction])
  return <PresentedRunDecisions.Provider value={decisionRuns}>
    {/* On a phone the borderless transcript spans the full width and reaches the
        bottom edge, so only the notes around it are inset, never the conversation. */}
    <div ref={contentRoot} className={cn('flex min-h-0 flex-1 flex-col', conversation ? 'gap-2 pt-2' : compact ? 'gap-2 py-2' : 'gap-3 p-3 md:p-4')}>
    <div className={cn('contents', (compact || conversation) && '*:mx-2')}>
      {alerts}
      {reasons.length > 0 && <WorkReasons reasons={reasons} />}
      <WorkReasonActions reasons={reasons} conversationSessionId={sessionId} onLocateQuestion={locateQuestion} onLocateDecision={locateDecision} />
      {located === 'not_loaded' && <p role="status" className="text-xs text-muted-foreground">{t('agent_work.question_not_loaded')}</p>}
      {located === 'located' && <p role="status" className="sr-only">{t('agent_work.question_located')}</p>}
      {reading.error && <p role="alert" className="text-xs text-destructive">{t(`agent_work.${reading.error}`)}</p>}
    </div>
    {conversation && <AttentionViewingGroup value={reading.viewingGroup}><WorkConversation item={item} onMessagesDisplayed={messagesDisplayed} onReadError={onReadError} onChanged={onChanged} pendingControls={pendingControls}
      locate={locate} onLocate={setLocated} /></AttentionViewingGroup>}
    {/* A reply conversation already owns its turns and execution controls. */}
    {!conversation && <div className={cn('contents', (compact || conversation) && '*:mx-2')}>
    {item.access_level !== 'full' && <p className="text-xs text-muted-foreground">{t('agent_work.summary_only')}</p>}
    <section aria-label={t('agent_work.result')} className="min-h-0 flex-1 space-y-3 overflow-auto">
      {primary && item.access_level === 'full' && <div data-decision-run={primary.run_id}><WorkRun key={primary.run_id} runId={primary.run_id} revision={runRevision} onDisplayed={reading.runDisplayed} onChanged={onChanged} /></div>}
      {(history.length > 0 || item.runs_next_cursor || childPage?.runs_next_cursor) && <div className="rounded-md border border-border">
        <Button variant="ghost" size="sm" className="w-full justify-start gap-2" aria-expanded={historyOpen} onClick={() => setHistoryOpen(value => !value)}>
          <ChevronRight className={cn('size-3.5 shrink-0 transition-transform', historyOpen && 'rotate-90')} />
          {t('agent_work.execution_history', { count: formatNumber(Math.max(0, item.visible_run_count - (primary ? 1 : 0))) })}
        </Button>
        {historyOpen && <>
          {history.map(run => <div key={run.run_id} data-decision-run={run.run_id} className="border-t border-border">
            <Button variant="ghost" size="sm" className="h-auto w-full justify-start gap-2 whitespace-normal text-left" aria-expanded={expanded.has(run.run_id)} onClick={() => onToggle(run.run_id)}>
              <ChevronRight className={cn('size-3.5 shrink-0 transition-transform', expanded.has(run.run_id) && 'rotate-90')} />
              <span className="min-w-0 flex-1">
                <span className="block">{t('agent_work.execution_entry', { number: formatNumber(allRuns.indexOf(run) + 1) })} · {run.agent_name ?? t('agent_work.agent_fallback')}</span>
                <span className="block text-xs text-muted-foreground">{formatDateTime(run.started_at ?? run.ended_at)}</span>
              </span>
              <StatusBadge status={run.status} label={t(`agent_work.status.${run.status}`)} />
            </Button>
            {expanded.has(run.run_id) && item.access_level === 'full' && <WorkRun runId={run.run_id} revision={runRevision} onDisplayed={reading.runDisplayed} onChanged={onChanged} />}
          </div>)}
          {(childPage ? childPage.runs_next_cursor : item.runs_next_cursor) && <div className="border-t border-border p-2">
            <Button size="sm" variant="outline" onClick={onMoreChildren}>{t('agent_work.more_children', { count: formatNumber(item.visible_run_count) })}</Button>
          </div>}
        </>}
      </div>}
    </section>
    </div>}
    </div>
  </PresentedRunDecisions.Provider>
}
