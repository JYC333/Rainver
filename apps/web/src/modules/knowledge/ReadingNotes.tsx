import { NotesMore } from './NotesMore'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowUpRight, FileText, Globe, NotebookPen, Plus, Type } from 'lucide-react'
import { Link } from 'react-router-dom'
import { toast } from 'sonner'
import type { ReadingNoteAnnotation, ReadingNoteDocument } from '@rainver/protocol'
import { readingNotesApi } from '../../api/client'
import { annotationColor } from '../../components/editor/ReadingExcerpt'
import { AiGenerated } from '../../components/reader/AiGenerated'
import { subscribeNotePreviewForeground } from '../../components/editor/notePreviewForeground'
import { Button } from '../../components/ui/button'
import { publishNoteChanged } from '../../core/noteEvents'
import { spacePath } from '../../core/spacePath'
import { useMountedSession } from '../../hooks/useMountedSession'
import { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'
import { cn, errMsg } from '../../lib/utils'

export interface ReadingDocument extends ReadingNoteDocument { space_id: string }
export const sameReading = (a: ReadingDocument | null, b: ReadingDocument) =>
  a?.space_id === b.space_id && a.document_type === b.document_type && a.document_id === b.document_id

/** Pages of one list, begun again when `read` changes or the person comes back to the window. */
function usePages<Item extends { id: string } | ReadingNoteDocument>(read: (cursor: string | null, signal: AbortSignal) => Promise<{ items: Item[]; next_cursor: string | null }>, keyOf: (item: Item) => string) {
  const [state, setState] = useState<{ items: Item[]; next: string | null; status: 'loading' | 'ready' | 'more' | 'failed' }>({ items: [], next: null, status: 'loading' })
  const active = useRef<AbortController>(undefined), key = useRef(keyOf); key.current = keyOf
  const load = useCallback(async (cursor: string | null) => {
    active.current?.abort()
    const request = active.current = new AbortController()
    if (cursor) setState(old => ({ ...old, status: 'more' }))
    try {
      const page = await read(cursor, request.signal)
      if (request.signal.aborted) return
      setState(old => {
        const known = new Set(cursor ? old.items.map(key.current) : [])
        return { items: cursor ? [...old.items, ...page.items.filter(item => !known.has(key.current(item)))] : page.items, next: page.next_cursor, status: 'ready' }
      })
    } catch {
      // What could be read before may be closed now.
      if (!request.signal.aborted) setState(old => cursor ? { ...old, status: 'failed' } : { items: [], next: null, status: 'failed' })
    }
  }, [read])
  useEffect(() => {
    setState({ items: [], next: null, status: 'loading' })
    void load(null)
    const stop = subscribeNotePreviewForeground(() => { if (document.visibilityState !== 'hidden') void load(null) })
    return () => { stop(); active.current?.abort() }
  }, [load])
  return { ...state, more: () => void load(state.next), retry: () => void load(state.items.length ? state.next : null) }
}

function More({ next, status, more, retry, shown }: { shown: number; next: string | null; status: string; more: () => void; retry: () => void }) {
  const { t } = useAppTranslation()
  if (status === 'failed') return <div role="alert" className="reading-touch flex flex-wrap items-center gap-2 p-3 text-sm">{t('knowledge_ui.reading_notes.failed')}<Button size="sm" variant="ghost" onClick={retry}>{t('knowledge_ui.mine.retry')}</Button></div>
  if (status === 'loading') return <p role="status" className="p-4 text-sm text-muted-foreground">{t('knowledge_ui.mine.loading')}</p>
  return next ? <NotesMore more={more} busy={status === 'more'} shown={shown} /> : null
}

const DocumentIcon = ({ pdf }: { pdf: boolean }) => pdf
  ? <FileText aria-hidden className="size-4 shrink-0 text-muted-foreground" /> : <Globe aria-hidden className="size-4 shrink-0 text-muted-foreground" />

/** What is marked in a document, in words; empty for one that is listed for its note alone. */
function useCounts() {
  const { t } = useAppTranslation()
  return (of: ReadingNoteDocument) => [of.annotation_count ? t('knowledge_ui.reading_notes.annotations', { count: of.annotation_count }) : null, of.comment_count ? t('knowledge_ui.reading_notes.comments', { count: of.comment_count }) : null].filter(Boolean).join(' · ')
}

type NoteRef = NonNullable<ReadingNoteDocument['note']>
interface Choice {
  selected: ReadingDocument | null
  /** The document last looked at, whose note may be newer than the list. */
  known?: ReadingDocument | null
  /** The note that is open beside the list. */
  openNote?: string
  select: (document: ReadingDocument) => void
  /** Opens the note of a document, without the document. */
  selectNote: (document: ReadingDocument, note: NoteRef) => void
}

/** The documents a person marked or wrote a note about, each Space for itself. */
export function ReadingNotesList({ spaces, ...choice }: Choice & {
  spaces: { id: string; name: string }[]
}) {
  const { t } = useAppTranslation(), [empty, setEmpty] = useState<Record<string, boolean>>({})
  const report = useCallback((space: string, nothing: boolean) => setEmpty(old => old[space] === nothing ? old : { ...old, [space]: nothing }), [])
  return <>
    {spaces.map(space => <SpaceDocuments key={space.id} space={space} named={spaces.length > 1} report={report} {...choice} />)}
    {spaces.every(space => empty[space.id]) && <p className="p-4 text-sm text-muted-foreground">{t('knowledge_ui.reading_notes.empty')}</p>}
  </>
}

function SpaceDocuments({ space, named, selected, known = selected, openNote, select, selectNote, report }: Choice & {
  space: { id: string; name: string }; named: boolean; report: (space: string, nothing: boolean) => void
}) {
  const { t } = useAppTranslation(), counts = useCounts()
  const read = useCallback((cursor: string | null, signal: AbortSignal) => readingNotesApi.documents(cursor, { spaceId: space.id, signal }), [space.id])
  const { items, next, status, more, retry } = usePages(read, (each: ReadingNoteDocument) => `${each.document_type}:${each.document_id}`)
  const nothing = status === 'ready' && !items.length && !next
  useEffect(() => report(space.id, nothing), [nothing, report, space.id])
  if (nothing) return null
  return <section aria-label={named ? space.name : undefined}>
    {named && <h3 className="truncate px-3 pt-3 text-xs font-medium text-muted-foreground">{space.name}</h3>}
    <ul className="divide-y divide-border">
      {items.map(item => {
        const row = { ...item, space_id: space.id }, document = sameReading(known, row) ? { ...row, note: row.note ?? known!.note } : row, active = sameReading(selected, document)
        const { note } = document, title = item.title || t('knowledge_ui.reading_notes.untitled'), noteOpen = Boolean(note && note.id === openNote)
        return <li key={`${item.document_type}:${item.document_id}`} className="reading-touch p-1">
          <button type="button" aria-current={active || undefined} onClick={() => select(document)}
            className={cn('flex w-full min-w-0 items-start gap-2 rounded-sm px-2 py-1.5 text-start hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring', active && 'bg-accent/60')}>
            <span className="pt-0.5"><DocumentIcon pdf={item.is_pdf} /></span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium">{title}</span>
              <span className="mt-0.5 block truncate text-xs text-muted-foreground">{[counts(item), formatDateTime(item.last_activity_at)].filter(Boolean).join(' · ')}</span>
            </span>
          </button>
          {note && <button type="button" aria-label={t('knowledge_ui.reading_notes.note_of', { title })} aria-current={noteOpen || undefined} onClick={() => selectNote(document, note)}
            className={cn('flex w-full items-center gap-2 rounded-sm py-1 pe-2 ps-8 text-start text-sm hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring', noteOpen && 'bg-accent/60')}>
            <NotebookPen aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />{t('reading.documentNote')}
          </button>}
        </li>
      })}
    </ul>
    <More {...{ next, status, more, retry, shown: items.length }} />
  </section>
}

/** One document with everything marked in it, and the way to the note about it. */
export function ReadingNoteDocumentView({ document, back, noted, open }: {
  document: ReadingDocument
  back: () => void
  /** The document has this note from now on. */
  noted: (note: NoteRef) => void
  /** Opens a note beside the list. */
  open: (note: NoteRef) => void
}) {
  const { t } = useAppTranslation(), marks = useCounts()(document), inSession = useMountedSession()
  const { space_id: spaceId, document_type, document_id } = document
  const read = useCallback((cursor: string | null, signal: AbortSignal) => readingNotesApi.annotations({ document_type, document_id }, cursor, { spaceId, signal }), [document_id, document_type, spaceId])
  const { items, next, status, more, retry } = usePages(read, (each: ReadingNoteAnnotation) => each.id)
  const [busy, setBusy] = useState(false)
  const act = async (action: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    try { await action() } catch (error) { if (inSession()) toast.error(errMsg(error)) } finally { if (inSession()) setBusy(false) }
  }
  const add = (annotation: ReadingNoteAnnotation) => act(async () => {
    const note = await readingNotesApi.addToNote(annotation.id, t('reading.documentNoteTitle'), { spaceId })
    publishNoteChanged({ noteId: note.id, projectId: null, reason: 'edit' })
    if (inSession()) noted(note)
    if (inSession()) toast.success(t('reading.addedToNote'), { action: { label: t('knowledge_ui.reading_notes.open_note'), onClick: () => open(note) } })
  })
  return <article className="h-full overflow-y-auto overscroll-contain" aria-labelledby="reading-note-title">
    <div className="mx-auto max-w-3xl px-4 py-4 md:px-8 md:py-6">
      <Button size="sm" variant="ghost" className="mb-2 -ms-2 min-h-[44px] md:hidden" onClick={back}><ArrowLeft className="size-4" />{t('knowledge_ui.reading_notes.title')}</Button>
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
        <div className="min-w-0 flex-1 basis-60">
          <h2 id="reading-note-title" className="flex items-start gap-2 break-words text-lg font-semibold [&>svg]:mt-1"><DocumentIcon pdf={document.is_pdf} /><span className="min-w-0 break-words">{document.title || t('knowledge_ui.reading_notes.untitled')}</span></h2>
          {marks && <p className="mt-1 text-xs text-muted-foreground">{marks}</p>}
        </div>
        <div className="reading-touch flex flex-wrap gap-2">
          <Button size="sm" variant="outline" asChild><Link to={spacePath(spaceId, document.open_path)}>{t('knowledge_ui.reading_notes.open_document')}<ArrowUpRight className="size-4" /></Link></Button>
          <Button size="sm" disabled={busy} onClick={() => void act(async () => {
            const note = document.note ?? await readingNotesApi.startNote(document, t('reading.documentNoteTitle'), { spaceId })
            if (inSession()) { noted(note); open(note) }
          })}><NotebookPen className="size-4" />{t(document.note ? 'knowledge_ui.reading_notes.open_note' : 'knowledge_ui.reading_notes.start_writing')}</Button>
        </div>
      </header>
      <ul className="divide-y divide-border">
        {items.map(annotation => <li key={annotation.id} className="py-4"><Annotation annotation={annotation} spaceId={spaceId} busy={busy} add={() => void add(annotation)} /></li>)}
      </ul>
      {status === 'ready' && !items.length && <p className="py-4 text-sm text-muted-foreground">{t('knowledge_ui.reading_notes.none_left')}</p>}
      <More {...{ next, status, more, retry, shown: items.length }} />
    </div>
  </article>
}

function Annotation({ annotation, spaceId, busy, add }: { annotation: ReadingNoteAnnotation; spaceId: string; busy: boolean; add: () => void }) {
  const { t } = useAppTranslation()
  const { quote, comments } = annotation
  const place = annotation.page_index === null ? t('knowledge_ui.reading_notes.in_text') : t('knowledge_ui.reading_excerpt.page', { page: annotation.page_label || annotation.page_index + 1 })
  const kind = quote ? null : t(annotation.annotation_type === 'bookmark' ? 'knowledge_ui.reading_excerpt.bookmark' : 'knowledge_ui.reading_excerpt.area')
  const details = [annotation.earlier_version && t('knowledge_ui.reading_notes.earlier_version', { version: annotation.earlier_version }), annotation.is_mine ? null : annotation.author_name, annotation.shared ? t('knowledge_ui.reading_notes.shared') : null].filter(Boolean)
  return <div className="border-s-4 ps-3" style={{ borderInlineStartColor: annotationColor(annotation.color) }}>
    <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
      {annotation.page_index === null && <Type aria-hidden className="size-3" />}
      <span className="font-medium text-foreground">{place}</span>{details.map(each => <span key={String(each)}>{each}</span>)}{annotation.origin === 'agent' && <AiGenerated />}
    </p>
    {annotation.label && <p className="mt-1 text-sm font-medium">{annotation.label}</p>}
    {quote ? <blockquote className="mt-1 whitespace-pre-wrap break-words text-base leading-relaxed">{quote}{annotation.quote_truncated && '…'}</blockquote> : <p className="mt-1 text-sm text-muted-foreground">{kind}</p>}
    {comments.first && <div className="mt-2 rounded-md bg-muted px-3 py-2 text-sm">
      <p className="whitespace-pre-wrap break-words">{comments.first}{comments.count > 1 && <span className="text-xs text-muted-foreground"> {t('knowledge_ui.reading_notes.more_comments', { count: comments.count - 1 })}</span>}</p>
      {comments.first_origin === 'agent' && <AiGenerated />}
    </div>}
    <div className="reading-touch mt-2 flex flex-wrap gap-1">
      <Button size="sm" variant="ghost" asChild><Link to={spacePath(spaceId, annotation.open_path)}>{t('knowledge_ui.reading_excerpt.open')}<ArrowUpRight className="size-3.5" /></Link></Button>
      <Button size="sm" variant="ghost" disabled={busy} onClick={add}><Plus className="size-3.5" />{t('reading.addToNote')}</Button>
    </div>
  </div>
}
