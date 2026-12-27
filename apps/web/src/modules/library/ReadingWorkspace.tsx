import {TopicMaterialFeedback} from '../sources/topics/TopicMaterialFeedback'
import {ReadingMethodEntry} from '../prompts/ReadingMethodEntry'
import { toast } from 'sonner'
import { sessionEpoch } from '../../lib/sessionResidue'
import { ReadingItemPreview } from './ReadingItemPreview'
import {ReadingItemCard,nextReadingStatus} from './ReadingItemCard'
import { DeleteItem, useRefreshAfterDeletion } from './ItemDeletion'
import {useReadingDensity,ReadingDensityControls} from './readingDensity'
import {topicTitle} from '../sources/topics/topicTitle'
import {ReadingGoals,useScopeTopics} from './ReadingGoals'
import {Select} from '../../components/ui/select'
import {TopicSelectionToggle} from '../sources/topics/TopicSelectionToggle'
import { BookOpen, RefreshCw, Search, Settings2 } from 'lucide-react'
import { EmptyState } from '../../components/ui/empty-state'
import { Skeleton } from '../../components/ui/skeleton'
import { readingHref, readingHrefReturning } from './readingLinks'
import { ReadingStart } from './ReadingStart'
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useSearchParams } from 'react-router-dom'
import { clearReadingReturn, isReadingReturnFresh, readingReturnFor, readingRowKey, saveReadingReturn, saveReadingSequence, sequenceEntry } from './readingSequence'
import { scrollBehavior } from '../../lib/motion'
import { SpaceScope, useSpace } from '../../contexts/SpaceContext'
import { PartialSpacesNotice } from '../../components/AllSpaces'
import { SpaceBadge } from '../../components/SpaceBadge'
import { ALL_SPACES, spaceOnlyHref, spacePath } from '../../core/spacePath'
import { useSpaceLabel } from '../../core/useSpaceLabel'
import { useAppTranslation } from '../../i18n'
import { SpaceLink } from '../../core/spaceNav'
import { Button } from '../../components/ui/button'
import { Card } from '../../components/ui/card'
import { Input } from '../../components/ui/input'
import { useReading, type ReadingRow } from './useReading'
import { ProjectReadingPreference, ReadingPreferences } from './ReadingPreferences'
import { ReadingError } from './ReadingError'
import { useProjectRight } from '../projects/reading/useProjectRight'
import { AddMaterialButton } from './addMaterial/AddMaterialButton'
import type { Way } from './addMaterial/AddMaterialDialog'
import { ReaderSearchResults } from '../information_center/ReaderSearchResults'
import { PersonalBriefingPanel } from './briefing/PersonalBriefingPanel'

/** Rows a return to the list reloads at most to find the item it left from. */
const RETURN_WINDOW_MAX = 150

export default function ReadingWorkspace({ projectId }: { projectId?: string }) {
  const { activeSpaceId, userId } = useSpace()
  // A Project is always read in its own Space; without a Space the person's own Reading covers all of theirs.
  const spaceId = activeSpaceId ?? (projectId ? null : ALL_SPACES)
  if (!spaceId) return null
  return <ScopedReading key={JSON.stringify([userId, spaceId, projectId])} userId={userId} spaceId={spaceId} projectId={projectId} />
}

/** In a list over all Spaces, what belongs to one of them links and acts there. */
function RowScope({ spaceId, children }: { spaceId: string | undefined; children: ReactNode }) {
  return spaceId ? <SpaceScope spaceId={spaceId}>{children}</SpaceScope> : <>{children}</>
}

/** `spaceId` is one Space, or `ALL_SPACES`: then every row names its own and is opened and changed there. */
function ScopedReading({ userId, spaceId, projectId }: { userId: string; spaceId: string; projectId?: string }) {
  const { t } = useAppTranslation()
  const { spaces } = useSpace()
  const spaceLabel = useSpaceLabel()
  const allSpaces = spaceId === ALL_SPACES
  const [params, setParams] = useSearchParams()
  const requested = params.get('view')
  const view = params.get('tab') === 'materials' ? 'all' : requested === 'read' || requested === 'all' ? requested : 'pending'
  const q = params.get('q') ?? ''
  const [draftQuery, setDraftQuery] = useState(q)
  useEffect(() => { setDraftQuery(q) }, [q])
  const topicSpaces = useMemo(() => allSpaces ? spaces.map(space => space.id) : spaceId, [allSpaces, spaceId, spaces])
  const topics = useScopeTopics(topicSpaces, projectId)
  const { addTo } = useProjectRight(spaceId, projectId)
  // A topic filter shows its important updates by default; All shows every
  // material that topic actually collected. Both are server queries.
  const topic = params.get('topic') ?? ''
  // A topic belongs to one Space, so over all Spaces choosing one reads that Space alone.
  const topicSpace = topics.goals?.find(goal => goal.id === topic)?.space_id
  const readSpace = !allSpaces || !topic ? spaceId : topicSpace ?? null
  const topicUnknown = allSpaces && Boolean(topic) && spaces.length > 0 && topics.goals !== null && !topics.error && !topicSpace
  const topicSelection = params.get('topic_selection') === 'all' ? 'all' : 'important'
  const sort = params.get('sort') === 'oldest' ? 'oldest' : 'newest'
  const feed = useReading(readSpace, projectId, view, q, 30, topic ? { id: topic, selection: topicSelection } : undefined, sort)
  useRefreshAfterDeletion(() => feed.refresh({ retainOnTransientFailure: true }))
  /** The Space of a row over all Spaces; undefined on a page that is one Space already. */
  const spaceOf = (item: ReadingRow) => allSpaces ? item.space_id ?? topicSpace : undefined
  const rowKey = (item: ReadingRow) => readingRowKey({ key: item.key, space_id: spaceOf(item) })
  const [previewKey, setPreviewKey] = useState<string | null>(null)
  const previewItem = !feed.loading && !feed.error ? feed.page?.items.find(item => rowKey(item) === previewKey) ?? null : null
  const [density, chooseDensity] = useReadingDensity()
  const listRef = useRef<HTMLDivElement>(null)
  const [returnNotice, setReturnNotice] = useState<'returnItemGone' | 'returnWindowLimit' | null>(null)
  const [preferencesOpen, setPreferencesOpen] = useState(params.get('settings') === 'reading')
  const [adding, setAdding] = useState<Way | null>(null)
  const [added, setAdded] = useState(0)
  const base = projectId ? `/projects/${projectId}/sources` : '/library/reading'
  const changeParams = (name: string, value: string) => {
    const next = new URLSearchParams(params)
    if (value) next.set(name, value); else next.delete(name)
    if (name === 'view') next.delete('tab')
    if (name === 'topic') next.delete('topic_selection')
    setParams(next, { replace: true })
  }
  useEffect(() => {
    if (topicUnknown) setParams(current => { const next = new URLSearchParams(current); next.delete('topic'); next.delete('topic_selection'); return next }, { replace: true })
  }, [topicUnknown, setParams])
  // Reader returns to this exact scope, read-state view, topic filter and submitted search.
  const returnQuery = new URLSearchParams()
  if (view !== 'pending') returnQuery.set('view', view)
  if (topic) { returnQuery.set('topic', topic); if (topicSelection === 'all') returnQuery.set('topic_selection', 'all') }
  if (q) returnQuery.set('q', q)
  if (sort !== 'newest') returnQuery.set('sort', sort)
  const returnTo = `${base}${returnQuery.size ? `?${returnQuery}` : ''}`
  const itemHref = (item: ReadingRow) => allSpaces ? spacePath(spaceOf(item), readingHrefReturning(item, returnTo, true)) : returnQuery.size ? readingHrefReturning(item, returnTo) : readingHref(item, projectId)
  const currentView = useRef({ key: returnTo, version: 0, live: true })
  if (currentView.current.key !== returnTo) { currentView.current.key = returnTo; currentView.current.version++ }
  useEffect(() => {
    currentView.current.live = true
    return () => { currentView.current.live = false; currentView.current.version++ }
  }, [])
  const latestUndo = useRef(new Map<string, { toastId?: ReturnType<typeof toast.success> }>())
  useEffect(() => {
    const actions = latestUndo.current
    return () => {
      for (const { toastId } of actions.values()) {
        if (toastId != null) toast.dismiss(toastId)
      }
      actions.clear()
    }
  }, [returnTo])
  const changePersonalState = async (item: ReadingRow, field: 'read_status' | 'dismissed') => {
    const previous = item[field]
    const next = field === 'dismissed' ? !item.dismissed : nextReadingStatus(item.read_status)
    const body = item.topic_change ? { topic_change_id: item.topic_change.id } : {}
    const epoch = sessionEpoch()
    const origin = returnTo
    const version = currentView.current.version
    const active = () => currentView.current.live && currentView.current.key === origin && currentView.current.version === version && sessionEpoch() === epoch
    if (await feed.change(item.source_item_id, { ...body, [field]: next }, spaceOf(item)) !== 'applied') return
    if (!active()) return
    const undoKey = JSON.stringify([rowKey(item), field])
    const previousUndo = latestUndo.current.get(undoKey)
    if (previousUndo?.toastId != null) toast.dismiss(previousUndo.toastId)
    const undo: { toastId?: ReturnType<typeof toast.success> } = {}
    latestUndo.current.set(undoKey, undo)
    let used = false
    undo.toastId = toast.success(t(field === 'dismissed' ? next ? 'reading.setAside' : 'reading.restoreQueue' : next === 'read' ? 'reading.markedRead' : 'reading.restoredUnread'), { duration: Infinity, closeButton: true, action: {
      label: t('reading.undo'), onClick: async (event) => {
        event?.preventDefault()
        if (used || !active() || latestUndo.current.get(undoKey) !== undo) return
        used = true
        const outcome = await feed.change(item.source_item_id, { ...body, [field]: previous }, spaceOf(item))
        if (outcome !== 'retry') {
          if (latestUndo.current.get(undoKey) === undo) {
            latestUndo.current.delete(undoKey)
            toast.dismiss(undo.toastId)
          }
        } else used = false
      },
    } })
  }
  // Opening an item keeps this list (for the Reader's previous/next) and where the person was in it.
  const remember = (item: ReadingRow) => {
    if (!feed.page) return
    saveReadingSequence({ userId, spaceId, projectId: projectId ?? null, returnTo, query: { view, q: q || undefined, topic: topic || undefined, topic_selection: topic ? topicSelection : undefined, sort }, entries: feed.page.items.map(entry => sequenceEntry(allSpaces ? { ...entry, space_id: spaceOf(entry) } : entry)), next_cursor: feed.page.next_cursor }, rowKey(item))
    saveReadingReturn({ userId, spaceId, returnTo, key: rowKey(item), loaded: feed.page.items.length })
  }
  const rows = () => [...(listRef.current?.querySelectorAll<HTMLElement>('[data-reading-row]') ?? [])]
  const focusRow = (row: HTMLElement | undefined) => { if (!row) return; row.focus(); row.scrollIntoView?.({ block: 'nearest', behavior: scrollBehavior() }) }
  // ↑/↓ (or k/j) move between rows, Home/End to the ends, Enter opens; keys inside a row's controls stay theirs.
  const onListKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement
    if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return
    const row = target.closest<HTMLElement>('[data-reading-row]')
    if (!row || (row !== target && !['ArrowDown', 'ArrowUp'].includes(event.key))) return
    const all = rows(); const index = all.indexOf(row)
    const move = { ArrowDown: index + 1, j: index + 1, ArrowUp: index - 1, k: index - 1, Home: 0, End: all.length - 1 }[event.key]
    if (move !== undefined) { event.preventDefault(); focusRow(all[Math.max(0, Math.min(all.length - 1, move))]) }
    else if (event.key === 'Enter' && row === target) {
      // The row's own Reader link: the same address and bookkeeping as a click on it.
      const link = row.querySelector<HTMLAnchorElement>('a[data-reader-link]')
      if (link) { event.preventDefault(); link.click() }
    }
  }
  // Back from the Reader: reload as many rows as were open and return to the item, or say it is gone.
  const returnState = useRef(readingReturnFor(userId, spaceId, returnTo))
  const restoring = useRef(false)
  useEffect(() => {
    setReturnNotice(null)
    setPreviewKey(null)
  }, [returnTo])
  useEffect(() => {
    const state = returnState.current
    if (!state) return
    if (state.returnTo !== returnTo) {
      restoring.current = false
      return
    }
    if (!isReadingReturnFresh(state)) {
      setReturnNotice(null)
      return
    }
    if (!feed.page || feed.loading) return
    if (!restoring.current && state.loaded > feed.page.items.length && feed.page.next_cursor) {
      restoring.current = true
      void feed.loadWindow(Math.min(RETURN_WINDOW_MAX, state.loaded))
      return
    }
    const row = rows().find(element => element.dataset.key === state.key)
    if (!row && feed.page.next_cursor) {
      setReturnNotice('returnWindowLimit')
      return
    }
    returnState.current = null
    clearReadingReturn()
    setReturnNotice(row ? null : 'returnItemGone')
    if (row) {
      row.focus({ preventScroll: true })
      row.scrollIntoView?.({ block: 'center' })
    }
  }, [feed.page, feed.loading, returnTo])
  function dismissReturnNotice() {
    if (returnState.current?.returnTo === returnTo) {
      returnState.current = null
      clearReadingReturn()
    }
    setReturnNotice(null)
  }
  function retryReading() {
    const state = returnState.current
    if (restoring.current && state?.returnTo === returnTo && !isReadingReturnFresh(state)) {
      returnState.current = null
      void feed.reload()
      return
    }
    void feed.retry()
  }
  const sourcesPath = allSpaces ? spaceOnlyHref(spaces, '/sources') : '/sources'
  const methodHref = `${returnTo}${returnTo.includes('?')?'&':'?'}settings=reading`
  return <section className="reading-touch reading-with-preview space-y-6" aria-label={t('reading.list')}>
    <header className="flex flex-wrap items-center justify-between gap-4 border-b border-border pb-4">
      <div className="flex min-w-0 items-center gap-4"><div className="flex size-11 shrink-0 items-center justify-center rounded-xl border border-primary/35 bg-primary/12"><BookOpen className="size-5 text-accent-foreground" /></div><div className="space-y-1"><h1 className="text-xl font-semibold tracking-tight">{t(projectId ? 'reading.project' : 'reading.mine')}</h1><p className="max-w-2xl text-xs text-muted-foreground">{t(projectId ? 'reading.projectHint' : 'reading.pendingHint')}</p></div></div>
      <div className="flex flex-wrap gap-2"><AddMaterialButton size="sm" project={projectId ? addTo : undefined} way={adding} onWay={setAdding} onAdded={() => { setAdded(count => count + 1); void feed.refresh() }} /><Button size="sm" variant="outline" disabled={feed.loading || feed.busy} onClick={() => void feed.reload()}><RefreshCw className="size-3.5" />{t('reading.refresh')}</Button><Button size="sm" variant="ghost" onClick={() => setPreferencesOpen(v => !v)} aria-expanded={preferencesOpen}><Settings2 className="size-3.5" />{t('reading.preferences')}</Button></div>
    </header>
    {preferencesOpen && allSpaces && <Card className="space-y-6 p-4">{spaces.map(space => <SpaceScope key={space.id} spaceId={space.id}><section className="space-y-3" aria-label={spaceLabel(space.id) ?? space.name}>
      <h2 className="break-words text-sm font-semibold">{spaceLabel(space.id)}</h2>
      <ReadingPreferences spaceId={space.id} onChanged={() => void feed.reload()} />
      <ReadingMethodEntry scopeHint readerHref="/library/reading?settings=reading" />
    </section></SpaceScope>)}</Card>}
    {preferencesOpen && !allSpaces && <Card className="p-4">{projectId ? <ProjectReadingPreference key={`${spaceId}:${projectId}`} spaceId={spaceId} projectId={projectId} /> : <ReadingPreferences spaceId={spaceId} onChanged={() => void feed.reload()} />}<div className="mt-4 border-t border-border pt-3"><ReadingMethodEntry scopeHint projectId={projectId} readerHref={methodHref}/></div></Card>}
    {!projectId && !allSpaces && <PersonalBriefingPanel key={spaceId} spaceId={spaceId} />}
    {allSpaces && spaces.length > 0 && <details open={spaces.length <= 2 || undefined} className="space-y-3"><summary className="cursor-pointer text-sm font-medium max-md:min-h-[44px]">{t('reading.briefingsBySpace', { count: spaces.length })}</summary>
      {spaces.map(space => <SpaceScope key={space.id} spaceId={space.id}><PersonalBriefingPanel spaceId={space.id} spaceName={spaceLabel(space.id) ?? space.name} /></SpaceScope>)}
    </details>}
    <nav className="flex flex-wrap items-center justify-between gap-3" aria-label={t('reading.views')}><div className="inline-flex flex-wrap items-center gap-1 rounded-lg bg-muted p-1">
      {(['pending','read','all'] as const).map(option => <Button key={option} size="sm" className={view === option ? 'bg-background text-foreground shadow-sm hover:bg-background' : undefined} variant="ghost" aria-current={view === option ? 'page' : undefined} onClick={() => changeParams('view', option)}>{t(`reading.${option}`)}</Button>)}</div><div className="flex flex-wrap gap-2">
      <Button size="sm" variant="ghost" asChild><SpaceLink to={projectId ? `${base}?tab=digest` : '/library/digests'}>{t('reading.editions')}</SpaceLink></Button>
      <ReadingGoals projectId={projectId} topics={topics} to={allSpaces ? '/information?tab=follows' : undefined}/>
      <Button size="sm" variant="ghost" asChild><SpaceLink to={projectId ? `${base}?tab=settings` : sourcesPath}>{t('reading.sources')}</SpaceLink></Button>
      <Button size="sm" variant="ghost" asChild><SpaceLink to={projectId ? `/proposals?project_id=${projectId}` : '/proposals'}>{t('reading.review')}</SpaceLink></Button>
    </div></nav>
    {(topics.goals?.length ?? 0) > 0 && <div className="flex flex-wrap items-center gap-3">
      <div className="w-full min-w-0 sm:w-72"><Select ariaLabel={t('topics.filter')} value={topic} onChange={value => changeParams('topic', value)} options={[{ value: '', label: t('topics.allTopics') }, ...(topics.goals ?? []).map(g => ({ value: g.id, label: `${topicTitle(g).slice(0, 60) || t('topics.untitled')}${allSpaces ? ` · ${spaceLabel(g.space_id) ?? ''}` : ''}` }))]} /></div>
      {topic && <TopicSelectionToggle value={topicSelection} onChange={value => changeParams('topic_selection', value === 'all' ? 'all' : '')} />}
    </div>}
    <p className="text-xs text-muted-foreground">{t(topic ? (topicSelection === 'all' ? 'topics.allHint' : 'topics.importantHint') : view === 'all' ? 'reading.allHint' : 'reading.backlogHint')}</p>
    <div className="flex flex-wrap items-center gap-2">
      <div className="w-40"><Select ariaLabel={t('reading.sort')} value={sort} onChange={value => changeParams('sort', value === 'oldest' ? 'oldest' : '')} options={[{ value: 'newest', label: t('reading.sortNewest') }, { value: 'oldest', label: t('reading.sortOldest') }]} /></div>
      <ReadingDensityControls value={density} onChange={chooseDensity}/>
    </div>
    <div className="space-y-1.5"><form className="flex gap-2" role="search" onSubmit={event => { event.preventDefault(); changeParams('q', draftQuery.trim()) }}>
      <div className="relative min-w-0 flex-1"><Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" /><Input className="pl-8" aria-label={t('reading.search')} aria-describedby="reading-search-scope" placeholder={t('reading.search')} value={draftQuery} maxLength={500} onChange={event => setDraftQuery(event.target.value)} /></div>
      <Button type="submit" variant="outline">{t('reading.searchSubmit')}</Button>
    </form><p id="reading-search-scope" className="text-xs text-muted-foreground">{t('reading.searchScope')}</p></div>
    <PartialSpacesNotice sources={feed.page?.spaces} onRetry={() => void feed.refresh()} />
    {feed.error != null && <ReadingError error={feed.error} retry={retryReading} />}
    {feed.loading && <div role="status" className="space-y-3"><span className="sr-only">{t('reading.loading')}</span>{!feed.page && <><Skeleton className="h-32 w-full" /><Skeleton className="h-32 w-full" /></>}</div>}
    {returnNotice && <p role="status" className="rounded-md border border-border bg-card px-3 py-2 text-xs">{t(`reading.${returnNotice}`)} <button type="button" className="underline" onClick={dismissReturnNotice}>{t('reading.dismissNotice')}</button></p>}
    {feed.page && <>
      <div className="flex flex-wrap gap-x-3 text-xs text-muted-foreground"><p>{t('reading.total', { count: feed.page.total })}</p><p className="hidden md:block">{t('reading.listKeysHint')}</p></div>
      {feed.page.items.length === 0 ? (!q && !topic && view !== 'read' ? <ReadingStart key={`${spaceId}:${projectId ?? ''}:${view}`} spaceId={spaceId} projectId={projectId} view={view} added={added} onAdd={setAdding} /> : <EmptyState title={t(topic && !q ? (topicSelection === 'important' ? 'topics.empty.importantNone' : 'topics.empty.none') : q ? 'reading.noMatches' : 'reading.noRead')} description={topic && !q ? undefined : t(q ? 'reading.searchHint' : 'reading.emptyHint')} />) : <div className="reading-preview-layout"><div ref={listRef} role="list" aria-label={t('reading.list')} onKeyDown={onListKey} className={`grid min-w-0 ${density === 'compact' ? 'gap-1.5' : 'gap-3'}`}>{feed.page.items.map((item, index) => <div key={rowKey(item)} role="listitem" data-reading-row data-key={rowKey(item)}
        tabIndex={index === 0 ? 0 : -1} aria-label={item.title} onFocus={() => setPreviewKey(rowKey(item))} data-preview-selected={previewKey === rowKey(item) || undefined}
        className="rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring"><RowScope spaceId={spaceOf(item)}><ReadingItemCard item={item} visibleBecause={allSpaces ? <SpaceBadge spaceId={spaceOf(item)} /> : undefined} href={itemHref(item)} compact={density==='compact'} topicId={topic||undefined} busy={feed.busy||feed.loading} onOpen={()=>remember(item)} onPreview={()=>setPreviewKey(rowKey(item))} onStateChange={field=>void changePersonalState(item,field)} lastAction={<DeleteItem id={item.source_item_id} title={item.title} spaceId={spaceOf(item) ?? spaceId} deletion={item.deletion}/>} extraDetails={topic&&topics.goals?.some(g=>g.id===topic&&g.owner_user_id===userId)&&<TopicMaterialFeedback key={`${spaceId}:${userId}:${topic}:${item.key}`} spaceId={spaceOf(item) ?? spaceId} goalId={topic} item={item} onSaved={async()=>{await feed.refresh();topics.retry()}}/>}/></RowScope></div>)}</div><RowScope spaceId={previewItem ? spaceOf(previewItem) : undefined}><ReadingItemPreview item={previewItem} href={previewItem ? itemHref(previewItem) : ''} onOpen={() => { if (previewItem) remember(previewItem) }} /></RowScope></div>}
      {feed.page.next_cursor && <Button variant="outline" disabled={feed.loading} onClick={() => void feed.more()}>{t('reading.more')}</Button>}
    </>}
    {q && <ReaderSearchResults q={q} spaceId={allSpaces ? undefined : spaceId} projectId={projectId ?? null} />}
  </section>
}

/** Home's first pending items, over every Space like the rest of Home. */
export function ReadingPreview() {
  const { userId } = useSpace()
  return <ReadingPreviewList key={userId} />
}
function ReadingPreviewList() {
  const { t } = useAppTranslation()
  const feed = useReading(ALL_SPACES, undefined, 'pending', '', 3)
  return <Card className="space-y-3 border-0 p-0 mb-0"><div className="flex flex-wrap justify-between gap-2"><h2 className="text-lg font-semibold">{t('reading.mine')}</h2><SpaceLink to="/library/reading" className="text-sm underline">{t('reading.openAll')}</SpaceLink></div><p className="text-sm text-muted-foreground">{t('reading.previewHint')}</p>{feed.loading && <p role="status">{t('reading.loading')}</p>}{feed.error != null && <ReadingError error={feed.error} retry={() => void feed.retry()} />}<PartialSpacesNotice sources={feed.page?.spaces} onRetry={() => void feed.refresh()} />{feed.page?.items.map(item => <div key={readingRowKey(item)} className="flex flex-wrap items-center gap-2">{item.access_level === 'full' ? <SpaceLink to={spacePath(item.space_id, readingHrefReturning(item, '/library/reading', true))} className="min-w-0 break-words text-base hover:underline">{item.title}</SpaceLink> : <span className="min-w-0 break-words text-base">{item.title}</span>}<SpaceBadge spaceId={item.space_id} /></div>)}{feed.page?.total === 0 && <p className="text-sm text-muted-foreground">{t('reading.noPending')}</p>}</Card>
}
