import { useCallback, useEffect, useRef, useState } from 'react'
import { FileSearch, Highlighter, NotebookPen } from 'lucide-react'
import { Link } from 'react-router-dom'
import { READER_SEARCH, type InformationLibrarySearchList, type ReaderSearchAnnotation, type ReaderSearchPage } from '@rainver/protocol'
import { informationCenterApi } from '../../api/informationCenter'
import { readingNotesApi } from '../../api/readingNotes'
import { annotationColor } from '../../components/editor/ReadingExcerpt'
import { Button } from '../../components/ui/button'
import { useSpace } from '../../contexts/SpaceContext'
import { spacePath } from '../../core/spacePath'
import { useSpaceLabel } from '../../core/useSpaceLabel'
import { useAppTranslation } from '../../i18n'
import { readFailure } from './readFailure'
import { withWords } from './readerWords'
import { SearchableTexts } from './SearchableTexts'

/**
 * The words of a search among documents in the text of documents, in annotations and in Notes, and the way to make more
 * PDFs searchable by their text. It stands below the documents and never holds them up: in Reading, in a Project's search
 * and in My library, whose own list already searches the texts (`texts` false).
 */
export function ReaderSearchResults({ q, spaceId, projectId, texts = true }: { q: string; spaceId?: string; projectId: string | null; texts?: boolean }) {
  const { spaces } = useSpace()
  const words = q.trim(), shown = spaceId ? [spaceId] : spaces.map(space => space.id)
  if (words.length < READER_SEARCH.min || words.length > READER_SEARCH.max) return null
  return <div className="space-y-4">
    {texts && <TextResults key={`${spaceId} ${projectId} ${words}`} q={words} spaceId={spaceId} projectId={projectId} />}
    {shown.map(id => <SpaceResults key={`${id} ${projectId} ${words}`} spaceId={id} named={shown.length > 1} q={words} projectId={projectId} />)}
    <SearchableTexts spaceIds={shown} projectId={projectId} />
  </div>
}

/** One search, page by page. `join` adds a later page to what is shown. */
function usePages<Page extends { next_cursor: string | null }>(read: (cursor: string | null, signal: AbortSignal) => Promise<Page>, join: (shown: Page, next: Page) => Page) {
  const [page, setPage] = useState<Page | null>(null), [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const active = useRef<AbortController>(undefined), latest = useRef({ read, join })
  latest.current = { read, join }
  const load = useCallback(async (cursor: string | null) => {
    active.current?.abort()
    const request = active.current = new AbortController()
    setState('loading')
    try {
      const next = await latest.current.read(cursor, request.signal)
      if (request.signal.aborted) return
      setPage(shown => cursor && shown ? latest.current.join(shown, next) : next)
      setState('ready')
    } catch (error) {
      if (request.signal.aborted) return
      // A refusal drops what was shown; an ordinary failure of a later page keeps it.
      if (readFailure(error) === 'refused') setPage(null)
      setState('failed')
    }
  }, [])
  useEffect(() => { void load(null); return () => active.current?.abort() }, [load])
  return { page, state, more: () => void load(page?.next_cursor ?? null) }
}

function Failed({ text, retry }: { text: string; retry: () => void }) {
  const { t } = useAppTranslation()
  return <div role="alert" className="reading-touch flex flex-wrap items-center gap-3 rounded-lg border border-destructive/40 p-3 text-sm">
    <span>{text}</span>
    <Button variant="outline" size="sm" onClick={retry}>{t('information_center.library.found.retry')}</Button>
  </div>
}
function More({ state, more }: { state: string; more: () => void }) {
  const { t } = useAppTranslation()
  return <div className="flex justify-center"><Button variant="outline" size="sm" disabled={state === 'loading'} onClick={more}>{t('information_center.library.found.more')}</Button></div>
}
const ROW = 'block rounded-sm p-4 hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring', LIST = 'divide-y divide-border rounded-xl border border-border bg-card'

/** The documents whose extracted text has the words, by My library's own search. Without a Space, those of every Space of the person. */
function TextResults({ q, spaceId, projectId }: { q: string; spaceId?: string; projectId: string | null }) {
  const { t } = useAppTranslation(), label = useSpaceLabel()
  const { page, state, more } = usePages<InformationLibrarySearchList>(
    (cursor, signal) => informationCenterApi.librarySearch({ q, match: 'text', space_id: spaceId, project_id: projectId ?? undefined, cursor: cursor ?? undefined }, signal),
    (shown, next) => ({ ...next, results: [...shown.results, ...next.results.filter(each => !shown.results.some(known => known.key === each.key))] }))
  const failed = state === 'failed' && <Failed text={t('information_center.library.found.texts_failed')} retry={more} />
  if (!page) return failed || null
  const rows = page.results.flatMap(result => { const copy = result.live.find(each => each.reader_path); return copy ? [{ key: result.key, title: result.title, copy }] : [] })
  if (!rows.length && !page.next_cursor) return null
  return <section className="reading-touch space-y-2" aria-busy={state === 'loading'} aria-label={t('information_center.library.found.texts')}>
    <h4 className="flex items-center gap-2 text-sm font-medium"><FileSearch aria-hidden className="size-4 text-muted-foreground" />{t('information_center.library.found.texts')}</h4>
    <ul className={LIST}>
      {rows.map(({ key, title, copy }) => <li key={key}><Link className={`${ROW} break-words text-sm font-medium`} to={withWords(copy.reader_path!, q)}>{title || t('information_center.library.found.untitled')}
        {!projectId && <span className="mt-1.5 block text-xs font-normal text-muted-foreground empty:hidden">{[!spaceId && (label(copy.space_id) ?? copy.space_name), copy.project?.name].filter(Boolean).join(' · ')}</span>}</Link></li>)}
    </ul>
    {failed || page.next_cursor && <More state={state} more={more} />}
  </section>
}

function SpaceResults({ q, spaceId, projectId, named }: { q: string; spaceId: string; projectId: string | null; named: boolean }) {
  const { t } = useAppTranslation(), label = useSpaceLabel()
  const { page, state, more } = usePages<ReaderSearchPage>((cursor, signal) => readingNotesApi.search(q, projectId, cursor, { spaceId, signal }),
    (shown, next) => ({ ...shown, annotations: [...shown.annotations, ...next.annotations.filter(each => !shown.annotations.some(known => known.id === each.id))], next_cursor: next.next_cursor }))
  const failed = state === 'failed' && <Failed text={t('information_center.library.found.failed')} retry={more} />
  if (!page) return failed || null
  if (!page.annotations.length && !page.notes.length && !page.next_cursor) return null
  return <section className="reading-touch space-y-3" aria-busy={state === 'loading'} aria-label={named ? label(spaceId) ?? undefined : undefined}>
    {named && <h3 className="text-xs font-medium text-muted-foreground">{label(spaceId)}</h3>}
    {(page.annotations.length > 0 || page.next_cursor) && <div className="space-y-2">
      <h4 className="flex items-center gap-2 text-sm font-medium"><Highlighter aria-hidden className="size-4 text-muted-foreground" />{t('information_center.library.found.annotations')}</h4>
      <ul className={LIST}>
        {page.annotations.map(each => <li key={each.id}><Link className={ROW} to={spacePath(spaceId, each.open_path)}><Annotation annotation={each} /></Link></li>)}
      </ul>
      {failed || page.next_cursor && <More state={state} more={more} />}
    </div>}
    {page.notes.length > 0 && <div className="space-y-2">
      <h4 className="flex items-center gap-2 text-sm font-medium"><NotebookPen aria-hidden className="size-4 text-muted-foreground" />{t('information_center.library.found.notes')}</h4>
      <ul className={LIST}>
        {page.notes.map(note => <li key={note.id}><Link className={`${ROW} break-words text-sm font-medium`} to={spacePath(spaceId, note.open_path)}>{note.title || t('information_center.library.found.untitled')}</Link></li>)}
      </ul>
      {page.more_notes && <p className="text-xs text-muted-foreground">{t('information_center.library.found.more_notes')}</p>}
    </div>}
  </section>
}

function Annotation({ annotation }: { annotation: ReaderSearchAnnotation }) {
  const { t } = useAppTranslation()
  const words = annotation.quote || annotation.label || (annotation.annotation_type === 'bookmark' || annotation.annotation_type === 'area' ? t(`information_center.library.found.${annotation.annotation_type}`) : '')
  return <>
    <span className="line-clamp-3 break-words border-s-2 ps-3 text-sm" style={{ borderColor: annotationColor(annotation.color) }}>{words}{annotation.quote_truncated && '…'}</span>
    {annotation.matched_comment !== null && <span className="mt-1.5 line-clamp-3 break-words text-sm text-muted-foreground">{t('information_center.library.found.comment', { text: annotation.matched_comment })}</span>}
    <span className="mt-1.5 block break-words text-xs text-muted-foreground">
      {[annotation.document_title || t('information_center.library.found.untitled'), annotation.page_index !== null && t('information_center.library.found.page', { page: annotation.page_label ?? annotation.page_index + 1 }),
        !annotation.is_mine && annotation.author_name, annotation.origin === 'agent' && t('reading.aiGenerated')].filter(Boolean).join(' · ')}
    </span>
  </>
}
