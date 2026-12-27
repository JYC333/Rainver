import { useEffect, useState, type ReactNode } from 'react'
import { useSearchParams } from 'react-router-dom'
import { BookOpen, File, Loader2 } from 'lucide-react'
import type { ReadingItem } from '@rainver/protocol'
import { projectFoldersApi } from '../../../api/client'
import { Badge } from '../../../components/ui/badge'
import { Button } from '../../../components/ui/button'
import { Select } from '../../../components/ui/select'
import { SpaceLink } from '../../../core/spaceNav'
import { useAppTranslation } from '../../../i18n'
import { formatBytes, formatDate } from '../../../i18n/format'
import { errBody } from '../../../lib/utils'
import type { ProjectFolder, WorkspaceLocation } from '../../../types/api'
import { ReaderSearchResults } from '../../information_center/ReaderSearchResults'
import { projectReadingHref } from '../../library/readingLinks'
import { useReading } from '../../library/useReading'
import { useDescribeFolder } from './folderPlaces'
import { READING_PLACE } from './MaterialsNavigation'

type FileSearch = Awaited<ReturnType<typeof projectFoldersApi.searchFiles>>

export function Group({ title, detail, children }: { title: string; detail?: string; children: ReactNode }) {
  return <section aria-label={title} className="space-y-1.5">
    <h2 className="text-sm font-semibold">{title}</h2>
    {detail && <p className="text-xs [overflow-wrap:anywhere] text-muted-foreground">{detail}</p>}
    {children}
  </section>
}
export const note = 'text-sm text-muted-foreground'
export const list = 'divide-y divide-border overflow-hidden rounded-lg border border-border bg-card'
export const row = 'flex min-h-[44px] items-center gap-3 px-3 py-2 hover:bg-accent/50'

/** Answers place by place, each under its own name: files of the same name stay apart by where they are and their path. */
export function MaterialsSearch({ space, projectId, folders, locations }: {
  space: string; projectId: string; folders: readonly ProjectFolder[]; locations: ReadonlyMap<string, WorkspaceLocation | null>
}) {
  const { t } = useAppTranslation()
  const describe = useDescribeFolder()
  const [params, setParams] = useSearchParams()
  const q = params.get('q')?.trim() ?? '', place = params.get('in') ?? ''
  const chosen = folders.find(folder => folder.id === place)
  const shown = folders.filter(folder => !place || folder.id === place)
  if (!q) return <p className={note}>{t('materials.search_hint')}</p>
  return <div className="space-y-6">
    <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
      <div className="min-w-0 flex-1 basis-40 space-y-1"><p className="break-words text-sm">{t('materials.results_for', { q })}</p><p className="text-xs text-muted-foreground">{t('materials.search_hint')}</p></div>
      <div className="w-60 min-w-0 max-w-full space-y-1 max-md:w-full"><Select size="sm" className="w-full" ariaLabel={t('materials.search_in')} value={place} onChange={value => {
        const next = new URLSearchParams(params)
        if (value) next.set('in', value); else next.delete('in')
        setParams(next, { replace: true })
      }} options={[
        { value: '', label: t('materials.everywhere') },
        { value: READING_PLACE, label: t('materials.reading'), description: t('materials.kept.managed') },
        ...folders.map(folder => ({ value: folder.id, label: folder.name, description: describe(folder, locations.get(folder.id)) })),
      ]} />
      {/* Folders may share a name, so the chosen one also says where it is. */}
      {chosen && <p data-testid="search-place" className="break-all text-xs text-muted-foreground">{describe(chosen, locations.get(chosen.id))}</p>}</div>
    </div>
    {(!place || place === READING_PLACE) && <ReadingResults key={q} space={space} projectId={projectId} q={q} back={`/projects/${projectId}/sources?${params}`} />}
    {(!place || place === READING_PLACE) && <ReaderSearchResults q={q} spaceId={space} projectId={projectId} />}
    {shown.map(folder => <FolderResults key={`${folder.id}:${q}`} projectId={projectId} folder={folder} location={locations.get(folder.id)} q={q} />)}
  </div>
}

/**
 * One reading material. As in `ReadingItemCard`, only full access opens the Reader; a material whose summary alone
 * may be read shows that summary here and says so, instead of a link the Reader would refuse. A topic update is listed
 * beside its original under the same title, so it says what it is and shows the evidence it rests on.
 */
export function ReadingRow({ item, href, detail }: { item: ReadingItem; href: string; detail?: string }) {
  const { t } = useAppTranslation()
  const full = item.access_level === 'full'
  const change = full ? item.topic_change : undefined
  const summary = full ? null : item.summary ?? item.contributions.find(reason => reason.summary)?.summary
  const body = <>
    <BookOpen className={`size-4 shrink-0 text-muted-foreground ${full ? '' : 'mt-0.5'}`} aria-hidden />
    <span className="min-w-0 flex-1"><span className="block break-words text-sm">{item.title}</span>
      {summary && <span className="block whitespace-pre-line text-xs text-muted-foreground [overflow-wrap:anywhere]">{summary}</span>}
      {change && <Badge variant="outline" className="my-1">{t('reading.topicChange')}</Badge>}
      {detail && <span className="block truncate text-xs text-muted-foreground">{detail}</span>}
      {change && <span className="block break-all text-xs text-muted-foreground">{change.evidence_url}</span>}
      {!full && <Badge variant="outline" className="mt-1">{t('reading.summaryOnly')}</Badge>}</span>
  </>
  return <li>{full ? <SpaceLink className={row} to={href}>{body}</SpaceLink>
    : <div className="flex min-h-[44px] items-start gap-3 px-3 py-2">{body}</div>}</li>
}

/** When and where a result is from. An update has its own delivery date and topic, where the original has its publication and address. */
function resultDetail(item: ReadingItem) {
  const change = item.access_level === 'full' ? item.topic_change : undefined
  return (change ? [formatDate(item.available_at), item.topics.find(topic => topic.goal_id === change.goal_id)?.title]
    : [formatDate(item.occurred_at ?? item.available_at), item.source_uri]).filter(Boolean).join(' · ')
}

function ReadingResults({ space, projectId, q, back }: { space: string; projectId: string; q: string; back: string }) {
  const { t } = useAppTranslation()
  const feed = useReading(space, projectId, 'all', q, 10)
  return <Group title={t('materials.reading')} detail={t('materials.kept.managed')}>
    {feed.error ? <Failed text={t('materials.search_failed')} retry={feed.retry} />
      : !feed.page ? <Searching />
      : feed.page.items.length === 0 ? <p className={note}>{t('materials.no_matches')}</p>
      : <ul className={list}>{feed.page.items.map(item => <ReadingRow key={item.key} item={item} href={projectReadingHref(projectId, item, back)}
        detail={resultDetail(item)} />)}</ul>}
    {feed.page?.next_cursor && <Button size="sm" variant="ghost" disabled={feed.loading} onClick={() => void feed.more()}>{t('materials.more')}</Button>}
  </Group>
}

function FolderResults({ projectId, folder, location, q }: { projectId: string; folder: ProjectFolder; location?: WorkspaceLocation | null; q: string }) {
  const { t } = useAppTranslation()
  const describe = useDescribeFolder()
  const [state, setState] = useState<{ result?: FileSearch; failed?: string }>({})
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setState({})
    projectFoldersApi.searchFiles(projectId, folder.id, q, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setState({ result })
    }, error => {
      if (controller.signal.aborted) return
      const body = errBody(error)
      setState({ failed: t(body?.code === 'host_offline' ? 'materials.search_offline' : body?.code === 'host_not_owned' ? 'materials.search_not_owned' : 'materials.search_failed', { host: body?.host_name ?? t('materials.kept.computer') }) })
    })
    return () => controller.abort()
  }, [projectId, folder.id, q, attempt, t])
  return <Group title={folder.name} detail={describe(folder, location)}>
    {state.failed ? <Failed text={state.failed} retry={() => setAttempt(value => value + 1)} />
      : !state.result ? <Searching />
      : <>
        {state.result.items.length === 0 && !state.result.incomplete && <p className={note}>{t('materials.no_matches')}</p>}
        {state.result.items.length > 0 && <ul className={list}>{state.result.items.map(file => <li key={file.path}>
          <SpaceLink className={row} to={`/projects/${projectId}/files?${new URLSearchParams({ folder: folder.id, path: file.path })}`}>
            <File className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span className="min-w-0 flex-1"><span className="block break-words text-sm">{file.name}</span><span className="block break-all font-mono text-xs text-muted-foreground">{file.path}</span></span>
            {file.size !== undefined && <span className="shrink-0 text-xs text-muted-foreground">{formatBytes(file.size)}</span>}
          </SpaceLink></li>)}</ul>}
        {state.result.incomplete && <p role="status" className="text-xs text-muted-foreground">{t('materials.search_incomplete')}</p>}
      </>}
  </Group>
}

export function Searching({ text }: { text?: string } = {}) {
  const { t } = useAppTranslation()
  return <p role="status" className={`flex items-center gap-2 ${note}`}><Loader2 className="size-4 animate-spin" aria-hidden />{text ?? t('materials.searching')}</p>
}
export function Failed({ text, retry }: { text: string; retry: () => void }) {
  const { t } = useAppTranslation()
  return <div role="alert" className={`flex flex-wrap items-center gap-2 ${note}`}>{text}<Button size="sm" variant="ghost" onClick={retry}>{t('pagination.retry')}</Button></div>
}
