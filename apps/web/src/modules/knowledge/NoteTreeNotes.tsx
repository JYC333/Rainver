import { useCallback, useEffect, useRef, useState } from 'react'
import { Ellipsis, FileText } from 'lucide-react'
import { MY_NOTES_BATCH_LIMIT, MY_NOTES_PAGE_SIZE, type MyNoteRow, type MyNotesChange, type MyNotesFolder, type MyNotesOrganizer, type MyNotesPage } from '@rainver/protocol'
import { notesApi } from '../../api/client'
import { Button } from '../../components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '../../components/ui/dropdown-menu'
import { isNoteText, subscribeNoteChanged } from '../../core/noteEvents'
import { usePeriodicRefresh } from '../../hooks/usePeriodicRefresh'
import { useAppTranslation } from '../../i18n'
import { cn } from '../../lib/utils'
import { NoteRowMenu, type LifecycleAction } from './NoteRowMenu'
import { noteAddress, placeParams, wantsNewTab, type NotesPlace } from './notesPlaces'
import { useRowMenu } from './useRowMenu'

/** What the rows of notes in the tree need, the same for every folder. */
export interface TreeNotes {
  activeId?: string
  /** Moves with everything but the text of one note, which each folder follows for itself. */
  revision: number
  readLocal?: (params: URLSearchParams) => MyNotesPage
  /** The folder it was opened in becomes the one that is shown, so that what is new goes there too. */
  open: (note: MyNoteRow, place: NotesPlace) => void
  drag: (note: MyNoteRow | null) => void
  change: (change: MyNotesChange) => void
  manage: (note: MyNoteRow) => void
  lifecycle: (note: MyNoteRow, action: LifecycleAction) => void
  newSubnote: (note: MyNoteRow) => void
}

const touch = 'pointer-coarse:h-[44px]'
const indent = (level: number) => ({ paddingInlineStart: Math.min(level, 12) * 14 + 20 })

function TreeNote({ note, place, level, active, catalog, personalFolder, move, tree }: {
  note: MyNoteRow; place: NotesPlace; level: number; active: boolean; catalog: MyNotesOrganizer; personalFolder: string | null; move?: { up?: () => void; down?: () => void }; tree: TreeNotes
}) {
  const { t } = useAppTranslation()
  const { menu, row } = useRowMenu()
  const title = note.title.trim() || t('knowledge_ui.mine.untitled')
  const { open, drag, change, manage, lifecycle, newSubnote, readLocal } = tree
  return <li className="group relative flex items-center" style={indent(level)}>
    <button type="button" {...row} draggable aria-current={active || undefined} title={title}
      onDragStart={event => {
        event.dataTransfer.effectAllowed = 'link'
        event.dataTransfer.setData('application/x-rainver-note', note.id)
        drag(note)
      }} onDragEnd={() => drag(null)}
      onClick={event => { if (wantsNewTab(event)) window.open(noteAddress(note), '_blank', 'noopener'); else open(note, place) }}
      onAuxClick={event => { if (event.button === 1) window.open(noteAddress(note), '_blank', 'noopener') }}
      className={cn('flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 pe-9 text-start text-sm hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:pe-12', touch,
        active && 'bg-accent font-medium text-accent-foreground hover:bg-accent')}>
      <FileText aria-hidden className={cn('size-4 shrink-0', !active && 'text-muted-foreground')} /><span className="truncate">{title}</span>
    </button>
    <span className="absolute end-0.5 flex items-center">
      <DropdownMenu {...menu}>
        <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" aria-label={t('knowledge_ui.workbench.noteActions', { title })}
          className="pointer-coarse:size-[44px] opacity-0 focus-visible:opacity-100 group-hover:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100"><Ellipsis className="size-4" /></Button></DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <NoteRowMenu {...{ note, catalog, change, manage, lifecycle, newSubnote, personalFolder, move }} local={Boolean(readLocal)} />
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  </li>
}

const FIRST = 20

/**
 * The notes directly in an open folder of the tree. A personal folder keeps the person's own order. A Project's go by
 * title, because by the last edit they would change places while one is being written.
 */
export function NoteTreeNotes({ place, folder, level, current, bare, catalog, tree }: {
  place: NotesPlace; folder?: MyNotesFolder; level: number; catalog: MyNotesOrganizer; tree: TreeNotes
  /** It is the folder that is shown. */
  current: boolean
  /** No folders stand above the notes, so that there are none is said. */
  bare: boolean
}) {
  const { t } = useAppTranslation()
  const { readLocal, revision, activeId, change } = tree
  const [limit, setLimit] = useState(FIRST)
  const [found, setFound] = useState<{ items: MyNoteRow[]; more: boolean } | null>(null)
  const [failed, setFailed] = useState(false)
  const query = JSON.stringify(placeParams(place))
  const personal = place.kind === 'personal'
  // Only the read begun last says what the folder holds.
  const sequence = useRef(0)
  const load = useCallback(async (signal?: AbortSignal) => {
    const request = ++sequence.current
    const stale = () => request !== sequence.current || signal?.aborted
    try {
      const params = new URLSearchParams({ ...JSON.parse(query) as Record<string, string>, ...(!personal && { sort: 'title' }), limit: String(limit) })
      const page = readLocal ? readLocal(params) : await notesApi.mine(params, signal)
      if (stale()) return
      setFound({ items: page.items, more: page.has_more })
      setFailed(false)
    } catch { if (!stale()) setFailed(true) }
  }, [query, personal, limit, readLocal])
  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => { controller.abort(); sequence.current++ }
  }, [load, revision])
  usePeriodicRefresh(load, 60_000)
  // The open note has its row also where it comes after the ones shown, as a new one does in a long folder.
  const [apart, setApart] = useState<MyNoteRow | null>(null)
  const [written, setWritten] = useState(0)
  const apartId = current && found?.more && !found.items.some(row => row.id === activeId) ? activeId : undefined
  useEffect(() => {
    if (!apartId) return
    const controller = new AbortController()
    const params = new URLSearchParams({ ...JSON.parse(query) as Record<string, string>, starred: apartId })
    void (async () => readLocal ? readLocal(params) : notesApi.mine(params, controller.signal))().then(page => {
      if (!controller.signal.aborted) setApart(page.items.find(row => row.id === apartId) ?? null)
    }, () => { /* Its row is only missing. */ })
    return () => controller.abort()
  }, [apartId, query, readLocal, revision, written])
  const held = useRef(found); held.current = found
  // Each save of what is being written: only the folders that hold the note read again.
  useEffect(() => subscribeNoteChanged(detail => {
    if (!isNoteText(detail)) return
    if (held.current?.items.some(row => row.id === detail.noteId)) void load()
    if (detail.noteId === apartId) setWritten(old => old + 1)
  }), [load, apartId])

  const failure = failed && <li role="alert" className="py-1 text-xs text-muted-foreground" style={indent(level)}>
    <span className="px-1.5">{t('knowledge_ui.mine.failed')}</span>
    <Button variant="ghost" size="sm" className={cn('px-1.5', touch)} onClick={() => void load()}>{t('knowledge_ui.mine.retry')}</Button></li>
  if (!found) return failure || <li role="status" className="py-1 text-xs text-muted-foreground" style={indent(level)}><span className="px-1.5">{t('knowledge_ui.mine.loading')}</span></li>
  const { items, more } = found
  if (!items.length) return failure || (bare ? <li className="py-1 text-xs text-muted-foreground" style={indent(level)}><span className="px-1.5">{t('knowledge_ui.workbench.emptyFolder')}</span></li> : null)
  const row = (note: MyNoteRow, move?: { up?: () => void; down?: () => void }) => <TreeNote key={note.id} note={folder ? { ...note, folder_id: folder.id } : note} place={place} level={level} active={note.id === activeId} catalog={catalog} tree={tree}
    personalFolder={place.kind === 'personal' ? place.folder : null} move={move} />
  return <>
    {items.map((note, index) => {
      const step = (direction: 'up' | 'down') => () => change({ kind: 'reorder', folder: place.kind === 'personal' ? place.folder : '', note: { id: note.id, space_id: note.space_id }, direction })
      return row(note, personal ? { up: index ? step('up') : undefined, down: index < items.length - 1 || more ? step('down') : undefined } : undefined)
    })}
    {apart && apart.id === apartId && row(apart)}
    {more && limit < MY_NOTES_BATCH_LIMIT && <li style={indent(level)}>
      <Button variant="ghost" size="sm" className={cn('h-8 px-1.5 text-muted-foreground', touch)} onClick={() => setLimit(value => Math.min(value + MY_NOTES_PAGE_SIZE, MY_NOTES_BATCH_LIMIT))}>{t('knowledge_ui.workbench.showMore')}</Button></li>}
    {failure}
  </>
}
