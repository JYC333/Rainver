import {ReadingMethodEntry} from '../prompts/ReadingMethodEntry'
import {ReadingCard} from './ReadingCard'
import { AddMaterialButton } from './addMaterial/AddMaterialButton'
import {AgentSearchProvenance} from './AgentSearchProvenance'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Outlet, useLocation, useNavigationType, useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import { BookOpen, ExternalLink, Library, RefreshCw, Search } from 'lucide-react'
import { SpaceLink as Link } from '../../core/spaceNav'
import type { AllSpacesSource } from '@rainver/protocol'
import { allSpacesApi, informationDigestsApi, projectsApi, sourcesApi } from '../../api/client'
import { SpaceScope, useSpace } from '../../contexts/SpaceContext'
import { PartialSpacesNotice } from '../../components/AllSpaces'
import { SpaceBadge } from '../../components/SpaceBadge'
import { useSpaceLabel } from '../../core/useSpaceLabel'
import { registerInMemoryResidue, sessionEpoch } from '../../lib/sessionResidue'
import { errMsg } from '../../lib/utils'
import type { InformationDigestLookup, InterestProfileSnapshot, Project, SourceChannel, SourceItem, SourcePostProcessingBriefingDaySummary } from '../../types/api'
import { Card } from '../../components/ui/card'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Skeleton } from '../../components/ui/skeleton'
import { EmptyState } from '../../components/ui/empty-state'
import { SafeExternalLink } from '../../components/SafeExternalLink'
import { safeHttpUrl } from '../../lib/safeHttpUrl'
import { Pagination } from '../../components/ui/pagination'
import { Input } from '../../components/ui/input'
import { Select } from '../../components/ui/select'
import { fmt } from '../sources/sourcePageModel'
import { DeleteItem, useRefreshAfterDeletion } from './ItemDeletion'
import { InformationDigestView } from './InformationDigestView'
import { AnnotationRecoveryNotice, DigestDayError, DigestDayNav, DigestDayPending, DigestMissing, DigestProvenance, formatDigestDate } from './DigestDay'
import { useAppTranslation } from '../../i18n'
import { InterestProfileControls } from './InterestProfileControls'
import { formatCalendarDay } from '../../i18n/format'

const ITEM_PAGE_SIZE = 30
const BRIEF_PAGE_SIZE = 10

type LibraryItemTypeFilter = 'article' | 'email' | 'video' | 'podcast' | 'pdf'

const TYPE_VIEW_COPY: Record<LibraryItemTypeFilter, { title: string; emptyTitle: string; emptyDescription: string }> = {
  article: {
    title: 'Articles',
    emptyTitle: 'No articles',
    emptyDescription: 'Article-like source items appear here when they can be classified from source metadata or URL hints.',
  },
  email: {
    title: 'Emails',
    emptyTitle: 'No emails',
    emptyDescription: 'Email items appear here when a source marks them as mail content.',
  },
  video: {
    title: 'Videos',
    emptyTitle: 'No videos',
    emptyDescription: 'Video items appear here when a source URL or metadata identifies video content.',
  },
  podcast: {
    title: 'Podcasts',
    emptyTitle: 'No podcasts',
    emptyDescription: 'Podcast items appear here when source metadata or URLs identify podcast content.',
  },
  pdf: {
    title: 'PDFs',
    emptyTitle: 'No PDFs',
    emptyDescription: 'PDF items appear here when a source URL or metadata identifies a PDF document.',
  },
}

function fmtDate(date: string): string {
  return formatCalendarDay(date)
}

export default function LibraryPage() {
  const { t } = useAppTranslation()
  const { activeSpaceId, activeSpaceName } = useSpace()
  const spaceLabel = useSpaceLabel()
  const location = useLocation()
  if (location.pathname.endsWith('/reading')) return <div data-launcher-clearance className="p-4 md:p-6"><Outlet /></div>

  return (
    <div className="p-4 md:p-6 space-y-6">
      <div className="flex flex-wrap items-center gap-4 pb-4 border-b border-border">
        <div
          className="w-11 h-11 rounded-xl flex items-center justify-center shrink-0"
          style={{
            background: 'color-mix(in oklch, var(--primary) 12%, transparent)',
            border: '1px solid color-mix(in oklch, var(--primary) 35%, transparent)',
          }}
        >
          <Library className="size-5 text-accent-foreground" />
        </div>
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t(location.pathname.endsWith('/digests') ? 'reading.editions' : 'reading.mine')}</h1>
          <p className="text-xs text-muted-foreground">{activeSpaceId ? spaceLabel(activeSpaceId) ?? activeSpaceName : t('space.all')} · {t('monitoring.readingIntro')}</p>
        </div>
        <AddMaterialButton size="sm" className="ml-auto max-md:min-h-[44px]" />
      </div>

      <Outlet />
    </div>
  )
}

function DecisionCounts({ counts }: { counts: SourcePostProcessingBriefingDaySummary['item_decision_counts'] }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {counts.relevant > 0 && <Badge variant="success">{counts.relevant} relevant</Badge>}
      {counts.maybe > 0 && <Badge variant="warning">{counts.maybe} maybe</Badge>}
      {counts.not_relevant > 0 && <Badge variant="muted">{counts.not_relevant} not relevant</Badge>}
    </div>
  )
}

function BriefingCard({ item, allSpaces }: { item: SourcePostProcessingBriefingDaySummary; allSpaces: boolean }) {
  return (
    <Link to={`/library/digests/${item.source_channel_id}/${item.date}${allSpaces ? '?all=1' : ''}`} className="block">
      <Card className="p-4 space-y-2 hover:bg-accent/40 transition-colors">
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="text-sm font-medium">{item.connection_name}</div>
            <div className="text-xs text-muted-foreground">{fmtDate(item.date)}</div>
          </div>
          {item.run_count > 1 && <Badge variant="outline">{item.run_count} runs</Badge>}
        </div>
        {item.digest_preview && (
          <p className="text-sm text-muted-foreground line-clamp-2">{item.digest_preview}</p>
        )}
        <DecisionCounts counts={item.item_decision_counts} />
      </Card>
    </Link>
  )
}

function SourceItemCard({
  item,
  connectionName,
  returnTo,
}: {
  item: SourceItem
  /** Set in a list over all Spaces: the item says its Space, opens there, and its Reader leads back here. */
  returnTo?: string
  connectionName: string | null
}) {
  const href = `/library/items/${item.id}${returnTo ? `?${new URLSearchParams({ from: 'library', returnTo, all: '1' })}` : ''}`
  const spaceId = returnTo ? item.space_id : undefined
  return (
    <ReadingCard
      title={<Link to={href} spaceId={spaceId} className="hover:underline">{item.title}</Link>}
      summary={item.excerpt ?? null}
      metadata={<>{returnTo&&<SpaceBadge spaceId={item.space_id}/>}<span>{item.item_type}</span>{connectionName&&<span>{connectionName}</span>}{item.source_domain&&<span>{item.source_domain}</span>}<AgentSearchProvenance value={item.metadata_json?.result_provenance}/></>}
      details={<><div className="flex flex-wrap gap-1.5"><Badge variant="muted">{item.content_state}</Badge><Badge variant="muted">{item.read_status}</Badge></div><p>Seen {fmt(item.first_seen_at)}{item.author ? ` · ${item.author}` : ''}</p></>}
      actions={<><Button asChild size="sm">
          <Link to={href} spaceId={spaceId}>
            <BookOpen className="size-3.5" />
            Read
          </Link>
        </Button>
        {safeHttpUrl(item.source_uri) && (
          <Button type="button" size="sm" variant="ghost" asChild>
            <SafeExternalLink href={item.source_uri}>
              <ExternalLink className="size-3.5" />
              Source
            </SafeExternalLink>
          </Button>
        )}
        <DeleteItem id={item.id} title={item.title} spaceId={item.space_id} deletion={item.deletion} />
      </>}
    />
  )
}

export function LibraryItemsPage() {
  return <LibraryItemsRoute />
}

export function LibraryArticlesPage() {
  return <LibraryItemsRoute libraryType="article" />
}

export function LibraryEmailsPage() {
  return <LibraryItemsRoute libraryType="email" />
}

export function LibraryVideosPage() {
  return <LibraryItemsRoute libraryType="video" />
}

export function LibraryPodcastsPage() {
  return <LibraryItemsRoute libraryType="podcast" />
}

export function LibraryPdfsPage() {
  return <LibraryItemsRoute libraryType="pdf" />
}

/** The sources of every Space, for the filter and the names on the rows; a Space that refuses them offers none. */
async function channelsOf(spaceIds: string[]): Promise<SourceChannel[]> {
  const reads = await Promise.allSettled(spaceIds.map(spaceId => sourcesApi.channels({}, { spaceId })))
  return reads.flatMap(read => read.status === 'fulfilled' ? read.value : [])
}

function LibraryItemsRoute({ libraryType }: { libraryType?: LibraryItemTypeFilter }) {
  const { t } = useAppTranslation()
  const { activeSpaceId, spaces } = useSpace()
  const spaceLabel = useSpaceLabel()
  const allSpaces = !activeSpaceId
  const spaceKey = activeSpaceId ?? (spaces ?? []).map(space => space.id).join(' ')
  const { pathname } = useLocation()
  const [params, setParams] = useSearchParams()
  const navigation = useNavigationType()
  const [sources, setSources] = useState<AllSpacesSource[]>()
  const [channels, setChannels] = useState<SourceChannel[]>([])
  const [sourceItems, setSourceItems] = useState<SourceItem[]>([])
  const [itemTotal, setItemTotal] = useState(0)
  const [pageRequest, setPageRequest] = useState({ filter: '', offset: 0 })
  const [loadedItemOffset, setLoadedItemOffset] = useState(0)
  const [pageError, setPageError] = useState<string | null>(null)
  const [itemQuery, setItemQuery] = useState(() => params.get('q') ?? '')
  const [channelFilter, setChannelFilter] = useState('')
  const [loading, setLoading] = useState(false)
  // Every keystroke in the search box is a request; only the latest one's
  // answer may become the list.
  const listRequest = useRef(0)

  // The search is part of the address, so switching Spaces or coming back keeps it. The field writes it (replacing the
  // entry); only another navigation to this page writes the field.
  const address = params.toString()
  useEffect(() => {
    if (navigation === 'REPLACE') return
    setItemQuery(new URLSearchParams(address).get('q') ?? '')
  }, [address, navigation])

  const channelByConnectionId = useMemo(
    () => new Map(channels.map(channel => [channel.source_connection_id, channel])),
    [channels],
  )

  const channelOptions = useMemo(
    () => [
      { value: '', label: 'All sources' },
      ...channels.map(channel => ({ value: channel.id, label: `${channel.name} · ${channel.provider.display_name ?? channel.provider.key ?? 'Provider'}${allSpaces ? ` · ${spaceLabel(channel.space_id) ?? ''}` : ''}` })),
    ],
    [allSpaces, channels, spaceLabel],
  )

  const selectedChannel = channelFilter ? channels.find(channel => channel.id === channelFilter) : undefined
  const selectedConnectionId = selectedChannel?.source_connection_id
  // One Space's page reads that Space; over all of them a chosen source is read in its own.
  const readSpaceId = activeSpaceId ?? selectedChannel?.space_id ?? null

  const searchQuery = itemQuery.trim()
  const filterKey = JSON.stringify([spaceKey, searchQuery, channelFilter, libraryType, selectedConnectionId])
  if (pageRequest.filter !== filterKey) setPageRequest({ filter: filterKey, offset: 0 })
  const requestedOffset = pageRequest.offset
  const changePage = useCallback((offset: number) => setPageRequest({ filter: filterKey, offset }), [filterKey])
  const activeFilter = useRef<string | undefined>(undefined)
  const load = useCallback(async () => {
    setPageError(null)
    if (activeFilter.current !== filterKey) {
      activeFilter.current = filterKey
      setSourceItems([])
      setItemTotal(0)
      setLoadedItemOffset(0)
    }
    const request = ++listRequest.current
    setLoading(true)
    try {
      const query = {
        connection_id: selectedConnectionId,
        q: searchQuery || undefined,
        library_type: libraryType,
        limit: ITEM_PAGE_SIZE,
        offset: requestedOffset,
      }
      const [channelRows, itemPage] = await Promise.all([
        activeSpaceId ? sourcesApi.channels({}, { spaceId: activeSpaceId }) : channelsOf(spaceKey ? spaceKey.split(' ') : []),
        readSpaceId ? sourcesApi.items(query, { spaceId: readSpaceId }) : allSpacesApi.list<SourceItem>('source_items', query),
      ])
      if (request !== listRequest.current) return
      // What was alone on the last page may just have been deleted.
      const last = Math.max(0, Math.ceil((itemPage.total ?? 0) / ITEM_PAGE_SIZE) - 1) * ITEM_PAGE_SIZE
      if (!itemPage.items.length && last < requestedOffset) return changePage(last)
      setChannels(channelRows)
      setSourceItems(itemPage.items)
      setItemTotal(itemPage.total ?? 0)
      setSources('spaces' in itemPage ? itemPage.spaces : undefined)
      setLoadedItemOffset(requestedOffset)
    } catch (e) {
      if (request !== listRequest.current) return
      setPageError(errMsg(e))
      toast.error(errMsg(e))
    } finally {
      if (request === listRequest.current) setLoading(false)
    }
  }, [filterKey, activeSpaceId, readSpaceId, spaceKey, searchQuery, channelFilter, libraryType, pageRequest, requestedOffset, selectedConnectionId, changePage])

  useEffect(() => { void load(); return () => { listRequest.current++ } }, [load])
  useRefreshAfterDeletion(load)

  function changeItemQuery(value: string) {
    setItemQuery(value)
    setParams(current => {
      const next = new URLSearchParams(current)
      if (value.trim()) next.set('q', value.trim()); else next.delete('q')
      return next
    }, { replace: true })
  }

  function changeChannelFilter(value: string) {
    setChannelFilter(value)
  }

  const returnTo = allSpaces ? `${pathname}${searchQuery ? `?${new URLSearchParams({ q: searchQuery })}` : ''}` : undefined
  const firstLoad = loading && sourceItems.length === 0
  const copy = libraryType ? TYPE_VIEW_COPY[libraryType] : null
  const title = copy?.title ?? 'All Items'
  const filtered = Boolean(searchQuery || channelFilter)
  const emptyTitle = filtered ? t('monitoring.noMatchingLibraryItems') : copy?.emptyTitle ?? 'No library items'
  const emptyDescription = filtered ? undefined : copy?.emptyDescription ?? 'New items appear here after a source scans or a URL is saved.'

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">{title}</h2>
          <p className="text-xs text-muted-foreground">{itemTotal} items</p>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
            <Input
              value={itemQuery}
              onChange={event => changeItemQuery(event.target.value)}
              placeholder="Search title, excerpt, URI, domain"
              className="h-9 w-full pl-8 sm:w-72"
            />
          </div>
          <Select
            value={channelFilter}
            options={channelOptions}
            onChange={changeChannelFilter}
          />
          <Button variant="outline" onClick={load} disabled={loading} type="button">
            <RefreshCw className="size-4" />
            {t('reading.refresh')}
          </Button>
        </div>
      </div>

      <PartialSpacesNotice sources={sources} onRetry={() => void load()} />
      {firstLoad ? (
        <div className="space-y-3">
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      ) : sourceItems.length === 0 ? (
        pageError ? null : <EmptyState title={emptyTitle} description={emptyDescription} />
      ) : (
        <div className="grid gap-3">
          {sourceItems.map(item => (
            <SourceItemCard
              key={item.id}
              item={item}
              connectionName={item.connection_id ? channelByConnectionId.get(item.connection_id)?.name ?? null : null}
              returnTo={returnTo}
            />
          ))}
        </div>
      )}

      {pageError && <div className="space-y-2"><p role="alert">{pageError}</p><Button variant="outline" size="sm" onClick={() => changePage(requestedOffset)}>{t('core_ui.error_boundary.retry')}</Button></div>}
      <Pagination total={itemTotal} limit={ITEM_PAGE_SIZE} offset={loadedItemOffset} onChange={changePage} />
    </section>
  )
}

export function LibraryDigestsPage() {
  const { activeSpaceId } = useSpace()
  const [params] = useSearchParams()
  const requested = params.get('briefing_date')
  const briefingDay = requested && /^\d{4}-\d{2}-\d{2}$/.test(requested) ? requested : null
  if (!activeSpaceId) return <AllSpacesDigestsPage key={briefingDay} briefingDay={briefingDay} />
  return <ScopedLibraryDigestsPage key={JSON.stringify([activeSpaceId, briefingDay])} briefingDay={briefingDay} />
}

type DigestFrame = { date: string; timezone: string; latest: string | null }

/** Every Space's own edition of one day, each under its Space's name. One day and one refresh serve them all; an
 * edition loads, fails and is retried alone, and what is done in it stays in its Space. */
function AllSpacesDigestsPage({ briefingDay }: { briefingDay: string | null }) {
  const { t } = useAppTranslation()
  const { spaces, spacesLoading } = useSpace()
  const spaceLabel = useSpaceLabel()
  const [params, setParams] = useSearchParams()
  const [refreshKey, setRefreshKey] = useState(0)
  const [frames, setFrames] = useState<Record<string, DigestFrame>>({})
  const onFrame = useCallback((spaceId: string, frame: DigestFrame) => setFrames(current => {
    const known = current[spaceId]
    return known && known.date === frame.date && known.timezone === frame.timezone && known.latest === frame.latest ? current : { ...current, [spaceId]: frame }
  }), [])
  const shown = spaces.flatMap(space => frames[space.id] ?? [])
  const max = (dates: Array<string | null>) => dates.reduce<string | null>((latest, date) => date && (!latest || date > latest) ? date : latest, null)
  const asked = /^\d{4}-\d{2}-\d{2}$/.test(params.get('date') ?? '') ? params.get('date') : null
  const navDay = asked ?? max(shown.map(frame => frame.date))
  const latest = max(shown.map(frame => frame.latest))
  return <section className="space-y-6">
    {briefingDay ? <BriefingDayHeader day={briefingDay} /> : <>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <p className="text-xs text-muted-foreground">{t('reading.historyHint')}</p>
        <Button variant="outline" onClick={() => setRefreshKey(key => key + 1)} type="button"><RefreshCw className="size-4" />{t('reading.refresh')}</Button>
      </div>
      <Link className="text-sm underline" to="/library/reading">{t('reading.mine')}</Link>
      {navDay && <DigestDayNav date={navDay} timezone={[...new Set(shown.map(frame => frame.timezone))].join(', ')} canGoForward={latest !== null && navDay < latest}
        onSelect={value => { const next = new URLSearchParams(params); next.set('date', value); setParams(next) }} />}
    </>}
    {spacesLoading && !spaces.length && <Skeleton className="h-24 w-full" />}
    {spaces.map(space => <SpaceScope key={space.id} spaceId={space.id}>
      <section className="space-y-4 border-t border-border pt-4" aria-label={spaceLabel(space.id) ?? space.name} data-space-group={space.id}>
        <h2 className="break-words text-base font-semibold">{spaceLabel(space.id)}</h2>
        <ScopedLibraryDigestsPage briefingDay={briefingDay} group={{ refreshKey, onFrame }} />
      </section>
    </SpaceScope>)}
  </section>
}

function BriefingDayHeader({ day }: { day: string }) {
  const { t } = useAppTranslation()
  return <div className="flex flex-wrap items-start justify-between gap-3">
    <div>
      <h2 className="text-lg font-semibold">{t('reading.briefingDateTitle', { date: day })}</h2>
      <p className="text-sm text-muted-foreground">{t('reading.briefingDateHint')}</p>
    </div>
    <Button variant="outline" size="sm" asChild><Link to="/library/digests">{t('reading.allBriefingDates')}</Link></Button>
  </div>
}

function ScopedLibraryDigestsPage({ briefingDay, group }: {
  briefingDay: string | null
  /** One Space among all: the day navigation and refresh above serve every Space. */
  group?: { refreshKey: number; onFrame: (spaceId: string, frame: DigestFrame) => void }
}) {
  const [params, setParams] = useSearchParams()
  const { activeSpaceId } = useSpace()
  const [briefings, setBriefings] = useState<SourcePostProcessingBriefingDaySummary[]>([])
  const [briefingTotal, setBriefingTotal] = useState(0)
  const [briefingOffset, setBriefingOffset] = useState(0)
  // Only the daily edition's read: Refresh, Retry and backfill never wait on the history.
  const [loading, setLoading] = useState(false)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyError, setHistoryError] = useState<string | null>(null)
  const { t, locale } = useAppTranslation()
  // The shown day; null asks for the latest complete day of the digest's timezone.
  const day = /^\d{4}-\d{2}-\d{2}$/.test(params.get('date') ?? '') ? params.get('date') : null
  const setDay = (value: string) => { const next = new URLSearchParams(params); next.set('date', value); setParams(next) }
  const [latestDay, setLatestDay] = useState<string | null>(null)
  const latestDayRef = useRef<string | null>(null)
  const [dailyError, setDailyError] = useState<unknown>(null)
  // What is on screen, with the day it answers. It stays while another day is
  // fetched, so the page keeps its frame, but it is that earlier day's until
  // the new one lands: `stale` from the very render the URL changes.
  const [loaded, setLoaded] = useState<{ day: string | null; lookup: InformationDigestLookup } | null>(null)
  // The day and timezone last known, for the day navigation when no content is shown.
  const [frame, setFrame] = useState<{ date: string; timezone: string } | null>(null)
  const daily = loaded?.lookup ?? null
  const stale = loaded !== null && loaded.day !== day
  const shownDay = daily ? (daily.status === 'available' ? daily.digest.digest_date : daily.digest_date) : null
  // The day asked for steers the navigation, so stepping quickly counts from it.
  const navDay = day ?? shownDay ?? frame?.date ?? null
  const [profile, setProfile] = useState<InterestProfileSnapshot | null>(null)
  const [projects, setProjects] = useState<Project[]>([])

  // Fast prev/next fires overlapping loads: only the latest of this login may
  // land, so the day shown is always the day asked for.
  const loadRequest = useRef(0)
  const historyRequest = useRef(0)
  const epoch = useRef(sessionEpoch())
  // Kept content must not outlive the session it was read in.
  useEffect(() => registerInMemoryResidue(() => { setLoaded(null); setFrame(null); setBriefings([]); setBriefingTotal(0); latestDayRef.current = null; setLatestDay(null) }), [])
  const load = useCallback(async (refreshLatest = false) => {
    const request = ++loadRequest.current
    const live = () => request === loadRequest.current && sessionEpoch() === epoch.current
    if (!activeSpaceId) {
      setProjects([])
      setLoading(false)
      return
    }
    setLoading(true)
    setDailyError(null)
    // Each read lands alone: a slow one holds up none of the others, and the
    // daily edition answers on its own. All of them answer to the same guard.
    const land = <T,>(read: Promise<T>, done: (value: T) => void, failed: (error: unknown) => void) =>
      read.then(value => { if (live()) done(value) }).catch(error => { if (live()) failed(error) })
    await Promise.all([
      land(informationDigestsApi.personal(activeSpaceId, day ?? undefined), lookup => {
        const answered = lookup.status === 'available' ? lookup.digest : lookup
        setLoaded({ day, lookup })
        setFrame({ date: answered.digest_date, timezone: answered.timezone })
        if (day === null) {
          latestDayRef.current = answered.digest_date
          setLatestDay(answered.digest_date)
        }
      }, error => {
        // The day could not be read: say so rather than keep showing the
        // previous day under the newly selected one.
        setLoaded(null)
        setDailyError(error)
        toast.error(errMsg(error))
      }).finally(() => { if (live()) setLoading(false) }),
      ...(day !== null && (refreshLatest || latestDayRef.current === null) ? [
        land(informationDigestsApi.personal(activeSpaceId, undefined), lookup => {
          const latest = lookup.status === 'available' ? lookup.digest : lookup
          latestDayRef.current = latest.digest_date
          setLatestDay(latest.digest_date)
          setFrame(current => current ?? { date: latest.digest_date, timezone: latest.timezone })
        }, () => {}),
      ] : []),
      land(informationDigestsApi.profile(activeSpaceId), setProfile, () => {}),
      land(projectsApi.list({ status: 'active', limit: 200 }, { spaceId: activeSpaceId }), value => setProjects(value.items), () => setProjects([])),
    ])
  }, [activeSpaceId, day])

  const loadHistory = useCallback(async () => {
    if (!activeSpaceId) return
    const request = ++historyRequest.current
    const live = () => request === historyRequest.current && sessionEpoch() === epoch.current
    setHistoryLoading(true)
    try {
      const result = await sourcesApi.briefings({ limit: BRIEF_PAGE_SIZE, offset: briefingOffset, ...(briefingDay ? { date: briefingDay } : {}) }, { spaceId: activeSpaceId })
      if (live()) {
        setBriefings(result.items)
        setBriefingTotal(result.total)
        setHistoryError(null)
      }
    } catch (error) {
      if (live()) {
        setBriefings([])
        setHistoryError(errMsg(error))
      }
    } finally {
      if (live()) setHistoryLoading(false)
    }
  }, [activeSpaceId, briefingDay, briefingOffset])

  useEffect(() => { if (!briefingDay) void load(); return () => { loadRequest.current++ } }, [briefingDay, load])

  useEffect(() => { void loadHistory(); return () => { historyRequest.current++ } }, [briefingDay ?? day, loadHistory])

  const refresh = async () => { await Promise.all([load(true), loadHistory()]) }
  const latestRefresh = useRef(refresh)
  latestRefresh.current = refresh
  const refreshKey = group?.refreshKey ?? 0
  const refreshed = useRef(refreshKey)
  useEffect(() => {
    if (refreshed.current === refreshKey) return
    refreshed.current = refreshKey
    void latestRefresh.current()
  }, [refreshKey])
  const onFrame = group?.onFrame
  useEffect(() => {
    if (onFrame && activeSpaceId && frame) onFrame(activeSpaceId, { ...frame, latest: latestDay })
  }, [onFrame, activeSpaceId, frame, latestDay])

  const firstLoad = historyLoading && briefings.length === 0

  const history = (<>
      {historyError ? (
        <div className="space-y-2">
          <p role="alert">{t('reading.briefingHistoryError', { error: historyError })}</p>
          <Button size="sm" variant="outline" disabled={historyLoading} onClick={() => void loadHistory()}>{t('reading.retry')}</Button>
          {briefingOffset > 0 && (
            <Button size="sm" variant="outline" disabled={historyLoading} onClick={() => setBriefingOffset(Math.max(0, briefingOffset - BRIEF_PAGE_SIZE))}>
              {t('core_ui.pagination.previous')}
            </Button>
          )}
        </div>
      ) : firstLoad ? (
        <div className="space-y-3">
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      ) : briefings.length === 0 ? (
        <EmptyState
          title={briefingDay ? t('reading.briefingDateEmpty') : 'No digests'}
          description={briefingDay ? t('reading.briefingDateEmptyHint') : 'Digests appear here after a source post-processing rule finishes.'}
        />
      ) : (
        <div className="space-y-3">
          {briefings.map(item => (
            <BriefingCard key={`${item.source_channel_id}:${item.date}`} item={item} allSpaces={Boolean(group)} />
          ))}
        </div>
      )}

      {!historyError && <Pagination total={briefingTotal} limit={BRIEF_PAGE_SIZE} offset={briefingOffset} onChange={setBriefingOffset} busy={historyLoading} />}
  </>)

  if (briefingDay) {
    if (group) return <>{history}</>
    return <section className="space-y-4">
      <BriefingDayHeader day={briefingDay} />
      {history}
    </section>
  }

  return (
    <section className="space-y-6">
      {!group && <><div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-xs text-muted-foreground">
            {t('reading.historyHint')}
          </p>
        </div>
        <Button variant="outline" onClick={refresh} disabled={loading} type="button">
          <RefreshCw className="size-4" />
          {t('reading.refresh')}
        </Button>
      </div>

      <Link className="text-sm underline" to="/library/reading">{t('reading.mine')}</Link></>}
      {dailyError != null && <DigestDayError date={navDay} error={dailyError} onRetry={refresh} />}
      {group && daily && shownDay && frame && <p className="text-xs text-muted-foreground">{t('digest_reports.day_label', { date: formatDigestDate(shownDay, locale), timezone: frame.timezone })}</p>}
      {!group && navDay && frame && (
        <DigestDayNav
          date={navDay}
          timezone={frame.timezone}
          canGoForward={latestDay !== null && navDay < latestDay}
          onSelect={setDay}
        />
      )}
      {(stale || (loading && !daily && frame)) && <DigestDayPending date={day} shown={shownDay} />}
      <div inert={stale} aria-busy={stale} className={stale ? 'space-y-6 opacity-50' : 'space-y-6'} data-testid="digest-day-content">
      {daily?.status === 'missing' && (
        <DigestMissing key={daily.digest_date} missing={daily} onBackfill={stale || loading ? undefined : async (date) => {
          if (!activeSpaceId) return
          const request = loadRequest.current
          try {
            const result = await informationDigestsApi.backfillPersonal(activeSpaceId, date)
            if (request !== loadRequest.current || sessionEpoch() !== epoch.current) return
            setLoaded({ day, lookup: { status: 'available', digest: result.digest } })
            toast.success(result.created ? t('digest_reports.backfill_done') : t('digest_reports.backfill_existing'))
          } catch (error) {
            toast.error(errMsg(error))
          }
        }} />
      )}
      {daily?.status === 'available' && <DigestProvenance digest={daily.digest} />}
      {daily?.status === 'available' && <InformationDigestView key={daily.digest.id} reading allSpaces={Boolean(group)} digest={daily.digest} projects={projects} onFileToProject={async (itemId, sourceItemId, projectId) => {
        try {
          await projectsApi.addCorpusItem(projectId, {
            source_item_id: sourceItemId,
            role: 'candidate',
            triage_status: 'new',
            metadata_json: { origin: 'information_digest', digest_item_id: itemId },
          }, undefined, { spaceId: activeSpaceId ?? undefined })
          toast.success('Added to Project Corpus')
        } catch (error) {
          toast.error(errMsg(error))
        }
      }} onSerendipityFeedback={async (itemId, feedback) => {
        if (!activeSpaceId) return
        try {
          const result = await informationDigestsApi.serendipityFeedback(activeSpaceId, itemId, feedback)
          setLoaded(current => current?.lookup.status === 'available' ? {
            ...current,
            lookup: {
              status: 'available',
              digest: {
                ...current.lookup.digest,
                items: current.lookup.digest.items.map(item => item.id === itemId ? { ...item, serendipity_feedback: result.feedback } : item),
              },
            },
          } : current)
          toast.success(result.blocked ? 'Direction blocked' : 'Feedback saved')
        } catch (error) {
          toast.error(errMsg(error))
        }
      }} />}
      </div>

      <details className="rounded-lg border border-border bg-card p-4"><summary className="cursor-pointer text-sm font-medium">{t('monitoring.readingPreferences')}</summary><div className="mt-4 space-y-4">
        {activeSpaceId && <ReadingMethodEntry scopeHint readerHref="/library/reading?settings=reading"/>}
        {activeSpaceId && <AnnotationRecoveryNotice spaceId={activeSpaceId} />}
        {activeSpaceId && profile && <InterestProfileControls spaceId={activeSpaceId} profile={profile} onChanged={refresh} />}
      </div></details>

      <details className="rounded-lg border border-border bg-card p-4">
        <summary className="cursor-pointer text-sm font-medium">{t('monitoring.sourceProcessingHistory')}</summary>
        <div className="mt-4 space-y-3">
          <h3 className="text-sm font-semibold">Source briefings</h3>
          {!historyError && <p className="text-xs text-muted-foreground">{briefingTotal} digests from individual processing rules</p>}
          {history}
        </div>
      </details>
    </section>
  )
}
