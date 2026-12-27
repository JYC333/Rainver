import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { Archive, Bell, ExternalLink, Loader2, RefreshCw, ShieldOff, SlidersHorizontal } from 'lucide-react'
import type { InformationFollow, InformationFollowList, InformationItem, InformationItemList } from '@rainver/protocol'
import { informationCenterApi } from '../../api/informationCenter'
import { ApiRequestError, refusalCode } from '../../api/transport'
import { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'
import { useSpace } from '../../contexts/SpaceContext'
import { useSpaceLabel } from '../../core/useSpaceLabel'
import { Button } from '../../components/ui/button'
import { Badge } from '../../components/ui/badge'
import { Select } from '../../components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs'
import { usePeriodicRefresh } from '../../hooks/usePeriodicRefresh'
import { FollowsPanel, NewFollow } from './FollowsPanel'
import { LibraryPanel } from './LibraryPanel'
import { SourcesPanel } from './SourcesPanel'
import { detailParam, FollowDetail, ItemDetail, parseDetail, SourceDetail, type DetailRef } from './InformationDetail'
import { savedPlace, useListPlace } from './listPlace'
import { readFailure, type ReadFailure } from './readFailure'
import { FeedbackButtons, PersonalWhy, useShownRecorder } from './RecommendationFeedback'
import { RecommendationPreferencesDialog } from './RecommendationPreferences'
import { AlertsDialog } from './AlertsDialog'
import { safeHref } from './safeHref'

export type InformationView = 'recommended' | 'all' | 'follows' | 'sources' | 'library'
type View = InformationView
const VIEWS: readonly View[] = ['recommended', 'all', 'follows', 'sources', 'library']
/** A Project's own Information Center: the same interface, every read restricted to this Project on the server. */
export type InformationScope = { spaceId: string; projectId: string }
type ReadState = 'loading' | 'ready' | ReadFailure
type Filters = { space_id: string; project_id: string; goal_id: string; source_connection_id: string }
/** Filters live in the address (`?space=&project=&topic=&source=`), so Back and a shared link return to the same list. */
const FILTER_PARAMS: Record<keyof Filters, string> = { space_id: 'space', project_id: 'project', goal_id: 'topic', source_connection_id: 'source' }
/** Collection finishes in the background; an open page picks it up without a reload. */
const LIVE_REFRESH_MS = 60_000

/**
 * The personal Information Center (`/information`, information-center module guide): one person's followed topics
 * and what they collected, across every Space and Project they read, read through `/me/information-center/*`.
 * Separate from Knowledge: nothing here writes the Knowledge base; reading opens the item's own Reader in its Space.
 */
export default function InformationCenterPage() {
  const { userId, spaces } = useSpace()
  const label = useSpaceLabel()
  const memberships = useMemo(() => spaces.map(space => ({ id: space.id, name: label(space.id) ?? space.name })), [spaces, label])
  // A different account never sees the previous one's results.
  return <InformationCenter key={userId} memberships={memberships} />
}

/**
 * The Information Center, personal (`/information`) or inside one Project (`scope`). In a Project the tabs, filters,
 * details and their side panel are the same, but every read sends the Project's scope and the server returns only that
 * Project's follows, results, Sources and library copies (after the person's own Project read): nothing of the
 * person's other Projects is fetched and filtered here. The view lives in `viewParam` (`tab` on its own page; the
 * Project page keeps `tab` for its own tabs and uses `info`), and `legacyView` maps an older Project link.
 */
export function InformationCenter({ scope, viewParam = 'tab', legacyView, onViewChange, memberships }: {
  memberships?: readonly { id: string; name: string }[]
  scope?: InformationScope; viewParam?: string; legacyView?: View; onViewChange?: (params: URLSearchParams) => void
} = {}) {
  const { t } = useAppTranslation()
  // The tab is part of the address (`?tab=sources`), so All Sources stays one click away and can be linked to.
  const [params, setRouterParams] = useSearchParams()
  // Every change of the address starts from the latest one this page wrote, not from the render it was clicked in: a
  // filter cleared and a tab chosen in quick succession (before the router re-renders) keep both changes, never letting
  // the second restore what the first removed. A render with the router's own newer address takes that address.
  const latestParams = useRef(params)
  const routerSeen = useRef(params.toString())
  if (params.toString() !== routerSeen.current) { routerSeen.current = params.toString(); latestParams.current = params }
  const updateParams = useCallback((change: (copy: URLSearchParams) => void, options: { replace?: boolean; state?: unknown } = { replace: true }) => {
    const copy = new URLSearchParams(latestParams.current)
    change(copy)
    latestParams.current = copy
    setRouterParams(copy, options)
  }, [setRouterParams])
  const requested = (params.get(viewParam) ?? legacyView ?? null) as View | null
  const view: View = requested && VIEWS.includes(requested) ? requested : 'recommended'
  // Switching tabs keeps the filters but closes a detail that belonged to the previous tab.
  const setView = (next: View) => updateParams(copy => { copy.delete('detail'); if (next === 'recommended' && !scope) copy.delete(viewParam); else copy.set(viewParam, next); onViewChange?.(copy) })
  const space = scope?.spaceId ?? params.get('space') ?? '', project = scope?.projectId ?? params.get('project') ?? '', topic = params.get('topic') ?? '', sourceFilter = params.get('source') ?? ''
  const filters = useMemo<Filters>(() => ({ space_id: space, project_id: project, goal_id: topic, source_connection_id: sourceFilter }), [space, project, topic, sourceFilter])
  const [follows, setFollows] = useState<InformationFollowList | null>(null)
  const [followsState, setFollowsState] = useState<ReadState>('loading')
  // A Project is always asked for together with its Space (the server refuses one without the other). An older link
  // naming only the Project takes the Space from the person's follows; until those are read, results wait for it.
  const projectSpace = useMemo(() => {
    if (!project || space) return space
    return follows?.follows.find(follow => follow.project?.id === project)?.space.id ?? ''
  }, [project, space, follows])
  const waitsForSpace = Boolean(project && !projectSpace && followsState === 'loading')
  const query = useMemo<Filters>(() => ({ ...filters, space_id: projectSpace }), [filters, projectSpace])
  const projectScope = useMemo(() => scope ? { spaceId: scope.spaceId, projectId: scope.projectId } : undefined, [scope?.spaceId, scope?.projectId])
  const detail = parseDetail(params.get('detail'))
  const location = useLocation()
  const navigate = useNavigate()
  // A detail opened here is its own history entry, so Back (or closing) returns to the list as it was.
  const openDetail = useCallback((ref: DetailRef) => {
    const inPanel = Boolean((location.state as { informationDetail?: boolean } | null)?.informationDetail)
    updateParams(copy => copy.set('detail', detailParam(ref)), { replace: inPanel, state: { informationDetail: true } })
  }, [updateParams, location.state])
  const closeDetail = useCallback(() => {
    if ((location.state as { informationDetail?: boolean } | null)?.informationDetail) { navigate(-1); return }
    updateParams(copy => copy.delete('detail'))
  }, [location.state, navigate, updateParams])
  // Alerts are the person's own (never a Project's): `?alerts=open` (an Inbox alert's pointer) opens them here.
  const alertsOpen = !scope && params.get('alerts') === 'open'
  const setAlertsOpen = useCallback((next: boolean) => updateParams(copy => { if (next) copy.set('alerts', 'open'); else copy.delete('alerts') }), [updateParams])
  // The list's place (scroll, open pages) belongs to this history entry and its view and filters: Back to it restores
  // the place, while a fresh visit (a new entry) starts at the top.
  const placeKey = useMemo(() => { const copy = new URLSearchParams(params); copy.delete('detail'); copy.delete('alerts'); copy.sort(); return `${location.key}|${location.pathname}?${copy}` }, [params, location.key, location.pathname])
  const root = useRef<HTMLDivElement>(null)

  const [items, setItems] = useState<InformationItemList | null>(null)
  // Which view and filters the verified list on screen was read for. Another view (or a list still loading for new
  // filters) never reuses it: not as a list, and not as a detail's copy that may since have lost access.
  const [itemsFor, setItemsFor] = useState<string | null>(null)
  const itemsScope = `${view}|${query.space_id}|${query.project_id}|${query.goal_id}|${query.source_connection_id}`
  const [itemsState, setItemsState] = useState<ReadState>('loading')
  // Every refresh re-reads an open detail that is not part of the list on screen (its own read by key).
  const [refreshRound, setRefreshRound] = useState(0)
  const [preferencesOpen, setPreferencesOpen] = useState(false)
  // Only the latest request writes: a slower earlier answer never replaces a newer filter's.
  const itemsSeq = useRef(0)
  const followsSeq = useRef(0)

  const loadFollows = useCallback(async (quiet = false, signal?: AbortSignal) => {
    const seq = ++followsSeq.current
    if (!quiet) setFollowsState('loading')
    try {
      const next = await informationCenterApi.follows(signal, scope ? { space_id: scope.spaceId, project_id: scope.projectId } : {})
      if (seq !== followsSeq.current || signal?.aborted) return
      setFollows(next)
      setFollowsState('ready')
    } catch (error) {
      // An abandoned (aborted) read says nothing about access: it writes nothing.
      if (seq !== followsSeq.current || signal?.aborted) return
      // A refused or failed read never keeps showing what it can no longer confirm; it says which it was.
      setFollows(null)
      setFollowsState(readFailure(error))
    }
  }, [scope?.spaceId, scope?.projectId])

  // How many pages the person opened, and which load produced what is on screen.
  const pagesLoaded = useRef(Math.min(savedPlace(placeKey)?.pages ?? 1, 10))
  const firstLoad = useRef(true)
  const shownSeq = useRef(0)
  const [loadingMore, setLoadingMore] = useState(false)
  const [moreFailed, setMoreFailed] = useState(false)
  const dropItems = useCallback((why: ReadFailure) => {
    pagesLoaded.current = 1
    setItems(null)
    setItemsFor(null)
    setItemsState(why)
  }, [])

  /**
   * Loads the first page, or (quiet) re-reads every page already open from the start, so a refresh re-checks each
   * shown item against the person's current access instead of leaving later pages unverified. Only pages this round
   * verified are shown: a later page that fails for an ordinary reason (503, network) ends the list there and offers to
   * try it again; a refusal (401/403/404, another account) or a failed first page drops everything. A superseded or
   * aborted read writes nothing.
   */
  const loadItems = useCallback(async (quiet = false, signal?: AbortSignal) => {
    if ((view !== 'recommended' && view !== 'all') || waitsForSpace) return
    const seq = ++itemsSeq.current
    // Coming back (Back from Read) re-reads as many pages as were open, so the place can be restored.
    const want = quiet || firstLoad.current ? pagesLoaded.current : 1
    firstLoad.current = false
    if (!quiet) setItemsState('loading')
    setLoadingMore(false)
    setMoreFailed(false)
    const current = () => seq === itemsSeq.current && !signal?.aborted
    let list: InformationItemList
    try {
      list = await informationCenterApi.items({ view, ...query }, signal)
    } catch (error) {
      if (current()) dropItems(readFailure(error))
      return
    }
    let loaded = 1
    let laterFailed = false
    while (loaded < want && list.next_cursor) {
      try {
        list = appendPage(list, await informationCenterApi.items({ view, ...query, cursor: list.next_cursor }, signal))
        loaded += 1
      } catch (error) {
        if (!current()) return
        if (readFailure(error) === 'refused') { dropItems('refused'); return }
        laterFailed = true
        break
      }
    }
    if (!current()) return
    pagesLoaded.current = loaded
    shownSeq.current = seq
    setItems(list)
    setItemsFor(itemsScope)
    setItemsState('ready')
    setMoreFailed(laterFailed)
  }, [view, query, waitsForSpace, dropItems, itemsScope])

  // The next page continues the server's stable order. It waits for a running reload, and a newer filter or reload
  // discards its answer. A refused page drops everything (access changed); an ordinary failure keeps the verified
  // pages and offers to try the next page again.
  const loadMore = useCallback(async () => {
    const cursor = items?.next_cursor
    if (!cursor || (view !== 'recommended' && view !== 'all') || loadingMore) return
    const seq = itemsSeq.current
    if (shownSeq.current !== seq) return
    setLoadingMore(true)
    setMoreFailed(false)
    try {
      const next = await informationCenterApi.items({ view, ...query, cursor })
      if (seq !== itemsSeq.current) return
      pagesLoaded.current += 1
      setItems(current => current && appendPage(current, next))
    } catch (error) {
      if (seq !== itemsSeq.current) return
      if (readFailure(error) === 'refused') {
        itemsSeq.current += 1
        dropItems('refused')
      } else setMoreFailed(true)
    } finally {
      if (seq === itemsSeq.current) setLoadingMore(false)
    }
  }, [items, view, query, loadingMore, dropItems])

  useEffect(() => { void loadFollows() }, [loadFollows])
  useEffect(() => { void loadItems() }, [loadItems])
  // Manual and timed refreshes re-read follows and every open page; extra pages stay open.
  const refreshAll = useCallback(
    (signal?: AbortSignal) => { setRefreshRound(round => round + 1); return Promise.all([loadFollows(true, signal), loadItems(true, signal)]).then(() => undefined) },
    [loadFollows, loadItems],
  )
  usePeriodicRefresh(refreshAll, LIVE_REFRESH_MS)

  const shownItems = itemsFor === itemsScope ? items : null
  const options = useMemo(() => filterOptions(follows?.follows ?? [], shownItems?.items ?? [], t, memberships), [follows, shownItems, t, memberships])
  const setFilter = (key: keyof Filters) => (value: string) => updateParams(copy => {
    if (value) copy.set(FILTER_PARAMS[key], value); else copy.delete(FILTER_PARAMS[key])
    // Choosing a Project chooses its Space too; choosing another Space drops a Project that is not in it.
    const owner = (id: string) => follows?.follows.find(follow => follow.project?.id === id)?.space.id
    if (key === 'project_id' && value && owner(value)) copy.set(FILTER_PARAMS.space_id, owner(value)!)
    if (key === 'space_id' && copy.get(FILTER_PARAMS.project_id) && owner(copy.get(FILTER_PARAMS.project_id)!) !== value) copy.delete(FILTER_PARAMS.project_id)
  })
  const followsById = useMemo(() => new Map((follows?.follows ?? []).map(follow => [follow.goal_id, follow])), [follows])
  // My follows can be narrowed to one Space or Project from the same filters (the person's own read; nothing more is
  // fetched). A Project view's follows already come from the server restricted to it.
  const shownFollows = useMemo(() => (follows?.follows ?? []).filter(follow => (!filters.space_id || follow.space.id === filters.space_id) && (!filters.project_id || follow.project?.id === filters.project_id)), [follows, filters.space_id, filters.project_id])
  const ready = view === 'follows' ? followsState === 'ready' : view === 'recommended' || view === 'all' ? itemsState === 'ready' : true
  useListPlace(root, placeKey, ready, () => pagesLoaded.current)
  const changed = () => { setRefreshRound(round => round + 1); void loadFollows(true); void loadItems(true) }

  return (
    <div ref={root} className={scope ? 'flex w-full min-w-0 flex-col gap-4' : 'mx-auto flex w-full max-w-5xl flex-col gap-4 p-4 sm:p-6'}>
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          {scope ? <h2 className="text-base font-semibold">{t('information_center.project.title')}</h2> : <h1 className="text-xl font-semibold">{t('information_center.title')}</h1>}
          <p className="text-sm text-muted-foreground">{t(scope ? 'information_center.project.subtitle' : 'information_center.subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {/* The whole personal Information Center, with this Project chosen as its filter (the same, wider view). */}
          {scope && <Button asChild variant="ghost" size="sm"><Link to={`/information?space=${encodeURIComponent(scope.spaceId)}&project=${encodeURIComponent(scope.projectId)}`}>{t('information_center.project.open_all')}</Link></Button>}
          {!scope && (
            <Button variant="outline" size="sm" onClick={() => setAlertsOpen(true)}>
              <Bell className="h-4 w-4" aria-hidden />{t('information_alerts.open')}
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={() => void refreshAll()}>
            <RefreshCw className="h-4 w-4" aria-hidden />{t('information_center.refresh')}
          </Button>
        </div>
      </header>

      <Tabs value={view} onValueChange={value => setView(value as View)}>
        {/* Five views: on a narrow screen they wrap as separate, spaced 44px touch targets instead of squeezing into one run. */}
        <TabsList className="h-auto w-full flex-wrap justify-start gap-1 sm:w-auto [&>[role=tab]]:min-h-[44px] [&>[role=tab]]:min-w-[44px] sm:[&>[role=tab]]:min-h-0">
          <TabsTrigger value="recommended">{t('information_center.tabs.recommended')}</TabsTrigger>
          <TabsTrigger value="all">{t('information_center.tabs.all')}</TabsTrigger>
          <TabsTrigger value="follows">{t('information_center.tabs.follows')}</TabsTrigger>
          <TabsTrigger value="sources">{t('information_center.tabs.sources')}</TabsTrigger>
          <TabsTrigger value="library">{t('information_center.tabs.library')}</TabsTrigger>
        </TabsList>

        {(['recommended', 'all'] as const).map(tab => (
          <TabsContent key={tab} value={tab} className="mt-4 space-y-3">
            <div className={scope ? 'grid gap-2 sm:grid-cols-2' : 'grid gap-2 sm:grid-cols-2 lg:grid-cols-4'}>
              {!scope && <Select ariaLabel={t('information_center.filters.space')} options={options.spaces} value={filters.space_id} onChange={setFilter('space_id')} size="sm" />}
              {!scope && <Select ariaLabel={t('information_center.filters.project')} options={options.projects} value={filters.project_id} onChange={setFilter('project_id')} size="sm" />}
              <Select ariaLabel={t('information_center.filters.topic')} options={options.topics} value={filters.goal_id} onChange={setFilter('goal_id')} size="sm" />
              <Select ariaLabel={t('information_center.filters.source')} options={options.sources} value={filters.source_connection_id} onChange={setFilter('source_connection_id')} size="sm" />
            </div>
            {/* Recommended adapts to the person's own feedback; its preferences open from here (All results never changes). */}
            {tab === 'recommended' && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="min-w-0 flex-1 basis-60 text-xs text-muted-foreground">{t('information_recommendation.hint')}</p>
                <Button variant="outline" size="sm" className="min-h-[44px] sm:min-h-0" onClick={() => setPreferencesOpen(true)}>
                  <SlidersHorizontal className="h-4 w-4" aria-hidden />{t('information_recommendation.open')}
                </Button>
              </div>
            )}
            <ItemList state={itemsState} list={shownItems} view={tab} onRetry={() => void loadItems()} onMore={() => void loadMore()} loadingMore={loadingMore} moreFailed={moreFailed} follows={followsById} onOpen={openDetail} />
          </TabsContent>
        ))}

        <RecommendationPreferencesDialog open={preferencesOpen} onOpenChange={setPreferencesOpen} onChanged={() => void loadItems(true)} scope={projectScope} />
        {!scope && <AlertsDialog open={alertsOpen} onOpenChange={setAlertsOpen} follows={follows?.follows ?? []} onOpenItem={key => openDetail({ kind: 'item', id: key })} />}

        <TabsContent value="sources" className="mt-4">
          {view === 'sources' && <SourcesPanel projectScope={projectScope} spaceId={filters.space_id} />}
        </TabsContent>

        <TabsContent value="library" className="mt-4">
          {view === 'library' && <LibraryPanel projectScope={projectScope} spaceId={filters.space_id} spaceOptions={options.spaces} onSpaceChange={setFilter('space_id')} />}
        </TabsContent>

        <TabsContent value="follows" className="mt-4 space-y-4">
          <NewFollow />
          {followsState === 'loading' && !follows && <Loading />}
          {(followsState === 'retry' || followsState === 'refused') && <Failed why={followsState} onRetry={() => void loadFollows()} />}
          {follows && (
            <>
              {follows.follows.length > 0 && !scope && (
                <div className="grid gap-2 sm:grid-cols-2">
                  <Select ariaLabel={t('information_center.filters.space')} options={options.spaces} value={filters.space_id} onChange={setFilter('space_id')} size="sm" />
                  <Select ariaLabel={t('information_center.filters.project')} options={options.projects} value={filters.project_id} onChange={setFilter('project_id')} size="sm" />
                </div>
              )}
              <Unavailable count={follows.unavailable_spaces.length} />
              {follows.follows.length > 0 && !shownFollows.length
                ? <p className="text-sm text-muted-foreground">{t('information_center.follows.no_match')}</p>
                : <FollowsPanel follows={shownFollows} onChanged={changed} onDetails={follow => openDetail({ kind: 'follow', id: follow.goal_id })} />}
            </>
          )}
        </TabsContent>
      </Tabs>

      {/* A detail opened from its address works on any tab: a result not in the verified list on screen is read by its
          key (never shown unavailable while loading); a follow waits for the follows read; a refusal shows nothing old. */}
      {detail?.kind === 'item' && <ItemDetail key={detail.id} itemKey={detail.id} listed={itemsState === 'ready' ? shownItems?.items.find(item => item.key === detail.id) : undefined} listRefused={itemsState === 'refused'} refreshRound={refreshRound} scope={projectScope} follows={followsById} onOpen={openDetail} onClose={closeDetail} keep={item => <KeepButton key={item.key} item={item} />} />}
      {detail?.kind === 'follow' && <FollowDetail follow={followsById.get(detail.id)} state={followsState} onRetry={() => void loadFollows()} follows={follows?.follows ?? []} onOpen={openDetail} onClose={closeDetail} onChanged={changed} />}
      {detail?.kind === 'source' && <SourceDetail key={detail.id} sourceId={detail.id} scope={projectScope} refreshRound={refreshRound} onClose={closeDetail} onChanged={changed} />}
    </div>
  )
}

/** Appends a later page, keeping the first copy of an item a page boundary repeated. */
function appendPage(list: InformationItemList, next: InformationItemList): InformationItemList {
  const seen = new Set(list.items.map(item => item.key))
  return { ...next, unavailable_spaces: [...new Set([...list.unavailable_spaces, ...next.unavailable_spaces])], items: [...list.items, ...next.items.filter(item => !seen.has(item.key))] }
}

function filterOptions(follows: InformationFollow[], items: InformationItem[], t: (key: string) => string, memberships: readonly { id: string; name: string }[] = []) {
  const spaces = new Map(memberships.map(space => [space.id, space.name]))
  const projects = new Map<string, string>(), sources = new Map<string, string>()
  for (const follow of follows) {
    if (!spaces.has(follow.space.id)) spaces.set(follow.space.id, follow.space.name)
    if (follow.project) projects.set(follow.project.id, follow.project.name)
  }
  for (const item of items) for (const copy of item.provenance) if (copy.source_name) sources.set(copy.source_connection_id, copy.source_name)
  const sorted = (map: Map<string, string>) => [...map].sort((a, b) => a[1].localeCompare(b[1])).map(([value, label]) => ({ value, label }))
  return {
    spaces: [{ value: '', label: t('information_center.filters.any_space') }, ...sorted(spaces)],
    projects: [{ value: '', label: t('information_center.filters.any_project') }, ...sorted(projects)],
    topics: [{ value: '', label: t('information_center.filters.any_topic') }, ...follows.filter(f => !f.merged).map(f => ({ value: f.goal_id, label: f.title ?? f.summary ?? '—' }))],
    sources: [{ value: '', label: t('information_center.filters.any_source') }, ...sorted(sources)],
  }
}

function Loading() {
  const { t } = useAppTranslation()
  return <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" aria-hidden />{t('information_center.loading')}</p>
}

/** A read that did not answer: an ordinary failure can be tried again; a refusal says access is gone (shows nothing). */
export function Failed({ why = 'retry', onRetry }: { why?: ReadFailure; onRetry: () => void }) {
  const { t } = useAppTranslation()
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-destructive/40 p-3 text-sm">
      <span>{t(why === 'refused' ? 'information_center.refused' : 'information_center.failed')}</span>
      <Button variant="outline" size="sm" onClick={onRetry}>{t('information_center.retry')}</Button>
    </div>
  )
}

function Unavailable({ count }: { count: number }) {
  const { t } = useAppTranslation()
  if (!count) return null
  return <p className="rounded-lg border border-warning/40 p-3 text-sm text-warning">{t('information_center.unavailable_spaces', { count })}</p>
}

function ItemList({ state, list, view, onRetry, onMore, loadingMore, moreFailed, follows, onOpen }: {
  state: ReadState; list: InformationItemList | null; view: 'recommended' | 'all'; onRetry: () => void; onMore: () => void; loadingMore: boolean; moreFailed: boolean
  follows: Map<string, InformationFollow>; onOpen: (ref: DetailRef) => void
}) {
  const { t } = useAppTranslation()
  const shown = useShownRecorder(view === 'recommended')
  if (state === 'retry' || state === 'refused') return <Failed why={state} onRetry={onRetry} />
  if (!list) return <Loading />
  return (
    <div className="space-y-3" aria-busy={state === 'loading'}>
      <Unavailable count={list.unavailable_spaces.length} />
      {!list.items.length && <p className="text-sm text-muted-foreground">{t(view === 'recommended' ? 'information_center.empty_recommended' : 'information_center.empty_all')}</p>}
      <ul className="divide-y divide-border rounded-xl border border-border bg-card">
        {list.items.map(item => <ItemRow key={item.key} item={item} follows={follows} onOpen={onOpen} recommended={view === 'recommended'} shownRef={shown(item.key)} />)}
      </ul>
      {list.next_cursor && moreFailed && (
        <p role="alert" className="text-center text-sm text-destructive">{t('information_center.more_failed')}</p>
      )}
      {list.next_cursor && (
        <div className="flex justify-center">
          <Button variant="outline" size="sm" disabled={loadingMore} onClick={onMore}>
            {loadingMore && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}{t(moreFailed ? 'information_center.more_retry' : 'information_center.more')}
          </Button>
        </div>
      )}
    </div>
  )
}

function ItemRow({ item, follows, onOpen, recommended, shownRef }: {
  item: InformationItem; follows: Map<string, InformationFollow>; onOpen: (ref: DetailRef) => void; recommended: boolean; shownRef: (node: HTMLElement | null) => void
}) {
  const { t } = useAppTranslation()
  const spaceLabel = useSpaceLabel()
  const first = item.provenance[0]!
  const reason = item.reason ? t(`information_center.item.reason_${item.reason.kind}`, { topic: item.reason.topic ?? '—' }) : null
  const why = item.ranking.factors.map(factor => t(`information_center.item.factors.${factor}`)).join(' · ')
  return (
    <li ref={shownRef} className="flex flex-col gap-2 p-4 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0 space-y-1">
        {/* The title opens the result's details in place; the list keeps its filters, pages and scroll. */}
        <p className="text-base font-medium break-words">
          <button type="button" className="text-left underline-offset-2 hover:underline focus-visible:underline" onClick={() => onOpen({ kind: 'item', id: item.key })}>{item.title ?? item.url ?? '—'}</button>
        </p>
        {reason && (
          <p className="text-sm">
            <span className="text-primary">{reason}</span>
            {item.reason?.text && <span className="text-muted-foreground"> — {item.reason.text}</span>}
          </p>
        )}
        {why && <p className="text-xs text-muted-foreground">{t('information_center.item.why', { factors: why })}</p>}
        {recommended && <PersonalWhy item={item} />}
        <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {item.published_at && <span>{t('information_center.item.published', { time: formatDateTime(item.published_at) })}</span>}
          <span>{t('information_center.item.collected', { time: formatDateTime(item.first_collected_at) })}</span>
          {first.source_name && (
            <button type="button" className="text-left underline-offset-2 hover:text-foreground hover:underline" aria-label={t('information_center.detail.open_source', { source: first.source_name })} onClick={() => onOpen({ kind: 'source', id: first.source_connection_id })}>
              {t('information_center.item.source', { source: first.source_name })}
            </button>
          )}
        </p>
        <div className="flex flex-wrap gap-1.5">
          {item.provenance.map(copy => {
            const label = <>{t('information_center.item.in_space', { topic: copy.goal_title ?? '—', space: copy.project ? `${spaceLabel(copy.space_id) ?? copy.space_name} / ${copy.project.name}` : spaceLabel(copy.space_id) ?? copy.space_name })}{!copy.full_access && ` · ${t('information_center.item.summary_only')}`}</>
            const key = `${copy.space_id}:${copy.goal_id}:${copy.source_item_id}`
            // A topic the person reads opens its follow in place; one they no longer read stays a plain label.
            return follows.has(copy.goal_id)
              ? <button key={key} type="button" className="max-w-full rounded-md text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring" aria-label={t('information_center.detail.open_follow', { topic: copy.goal_title ?? '—' })} onClick={() => onOpen({ kind: 'follow', id: copy.goal_id })}><Badge variant="outline" className="hover:bg-accent">{label}</Badge></button>
              : <Badge key={key} variant="outline">{label}</Badge>
          })}
          {!item.external_model_allowed && (
            <Badge variant="muted"><ShieldOff className="mr-1 h-3 w-3" aria-hidden />{t('information_center.item.no_model')}</Badge>
          )}
        </div>
        {/* Keeping sits on its own line: choosing between several origins is wider than the row's actions. */}
        <div className="flex flex-wrap items-center gap-2"><KeepButton item={item} /></div>
        {recommended && <FeedbackButtons item={item} />}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        {item.read_path && <Button asChild variant="outline" size="sm"><Link to={item.read_path}>{t('information_center.item.read')}</Link></Button>}
        {safeHref(item.url) && (
          <Button asChild variant="ghost" size="sm">
            <a href={safeHref(item.url)!} target="_blank" rel="noopener noreferrer"><ExternalLink className="h-4 w-4" aria-hidden />{t('information_center.item.original')}</a>
          </Button>
        )}
      </div>
    </li>
  )
}

/** Keepable origins of a merged item: one per Source item the person reads in full (a copy read only in summary never). */
export function keepableCopies(item: InformationItem): InformationItem['provenance'] {
  const seen = new Set<string>()
  return item.provenance.filter(copy => copy.full_access && !seen.has(`${copy.space_id}:${copy.source_item_id}`) && seen.add(`${copy.space_id}:${copy.source_item_id}`))
}

/** Where a copy came from, as the person chooses between origins: Space / Project · Source · topic. */
function copyLabel(copy: InformationItem['provenance'][number], space: string): string {
  return [copy.project ? `${space} / ${copy.project.name}` : space, copy.source_name, copy.goal_title].filter(Boolean).join(' · ')
}

/**
 * Keeps the person's own copy of a public original they read in full (Information Library); the server decides. A
 * result merged from several origins asks which one to keep (each stays in its own Space, so they are different
 * copies with different eligibility), and a refusal says why in the person's terms.
 */
export function KeepButton({ item }: { item: InformationItem }) {
  const { t } = useAppTranslation()
  const spaceLabel = useSpaceLabel()
  const copies = keepableCopies(item)
  const [chosen, setChosen] = useState(() => copies[0] ? `${copies[0].space_id}:${copies[0].source_item_id}` : '')
  const [state, setState] = useState<{ kind: 'idle' | 'busy' | 'kept' } | { kind: 'refused'; text: string }>({ kind: 'idle' })
  if (!copies.length) return null
  if (state.kind === 'kept') return <span role="status" className="text-xs text-success">{t('information_center.library.kept_done')}</span>
  const copy = copies.find(c => `${c.space_id}:${c.source_item_id}` === chosen) ?? copies[0]!
  const keep = () => {
    setState({ kind: 'busy' })
    informationCenterApi.libraryKeep({ space_id: copy.space_id, source_item_id: copy.source_item_id }).then(() => setState({ kind: 'kept' }), error => {
      const code = refusalCode(error)
      const known = code === 'information_library_not_retainable' || code === 'information_library_blocked'
      const gone = error instanceof ApiRequestError && [403, 404].includes(error.status)
      setState({ kind: 'refused', text: known ? t(`information_center.library.errors.${code!.slice('information_library_'.length)}`) : gone ? t('information_center.library.errors.keep_unavailable') : t('information_center.errors.generic') })
    })
  }
  return (
    <>
      {copies.length > 1 && (
        <div className="w-full min-w-0 max-w-sm"><Select size="sm" ariaLabel={t('information_center.library.keep_origin')} value={chosen} onChange={value => { setChosen(value); setState({ kind: 'idle' }) }}
          options={copies.map(c => ({ value: `${c.space_id}:${c.source_item_id}`, label: copyLabel(c, spaceLabel(c.space_id) ?? c.space_name) }))} /></div>
      )}
      <Button variant="ghost" size="sm" disabled={state.kind === 'busy'} onClick={keep}>
        <Archive className="h-4 w-4" aria-hidden />{t(copies.length > 1 ? 'information_center.library.keep_this' : 'information_center.library.keep')}
      </Button>
      {state.kind === 'refused' && <span role="alert" className="basis-full text-xs text-destructive">{state.text}</span>}
    </>
  )
}
