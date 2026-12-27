import { transferKey, useNoteMarkdownExport } from './NoteMarkdownTransfer'
import type { NoteMarkdownKey } from '../../api/noteMarkdown'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Ellipsis, Star } from 'lucide-react'
import type { MyNoteRow, MyNotesChange, MyNotesOrganizer, MyNotesPage } from '@rainver/protocol'
import { notesApi } from '../../api/client'
import { Button } from '../../components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '../../components/ui/dropdown-menu'
import { useAppTranslation } from '../../i18n'
import { cn } from '../../lib/utils'
import { useMediaQuery } from '../../hooks/useMediaQuery'
import { folderOf, noteAddress, placeFolders, wantsNewTab } from './notesPlaces'
import { useRowMenu } from './useRowMenu'
import { NotesMore } from './NotesMore'
import { useNotePages } from './useNotePages'
import { daysSince, noteDate } from './noteDates'
import { NoteRowMenu, type LifecycleAction } from './NoteRowMenu'
import type { NotesView } from './NotesOrganizer'

interface Props {
  filters: string
  catalog: MyNotesOrganizer
  view: NotesView
  selectedId?: string
  revision: number
  open: (note: MyNoteRow) => void
  drag: (note: MyNoteRow | null) => void
  change: (change: MyNotesChange) => void
  manage: (note: MyNoteRow) => void
  lifecycle: (note: MyNoteRow, action: LifecycleAction) => void
  selectExport?: boolean
  readLocal?: (params: URLSearchParams) => MyNotesPage
  newSubnote?: (note: MyNoteRow) => void
  /** Above the notes of a folder: its home and the folders in it. */
  above?: ReactNode
  /** Said where nothing is listed. */
  empty?: ReactNode
  /** How many are listed so far, and whether more follow. */
  counted?: (count: number, more: boolean) => void
}

const noteKey = (note: MyNoteRow) => note.id

function ResultRow({ selected, children }: { selected: boolean; children: (row: ReturnType<typeof useRowMenu>) => ReactNode }) {
  return <li className={cn('group relative mx-2 flex items-center gap-1 rounded-md hover:bg-muted', selected && 'bg-accent hover:bg-accent')}>{children(useRowMenu())}</li>
}

export function NotesWorkbenchResults({ filters, catalog, view, selectedId, revision, open, drag, change, manage, lifecycle, readLocal, selectExport, counted, newSubnote, above, empty }: Props) {
  const { t } = useAppTranslation()
  const [selected, setSelected] = useState<NoteMarkdownKey[]>([])
  const markdown = useNoteMarkdownExport()
  const phone = useMediaQuery('(max-width: 767px)')
  useEffect(() => { if (!selectExport) setSelected([]) }, [selectExport])

  const byTitle = new URLSearchParams(filters).has('sort')
  const source = useRef(readLocal); source.current = readLocal
  const local = Boolean(readLocal)
  const read = useCallback(async (offset: number, signal: AbortSignal, limit?: number) => {
    const params = new URLSearchParams(filters)
    if (offset) params.set('offset', String(offset))
    if (limit) params.set('limit', String(limit))
    const page = local && source.current ? source.current(params) : await notesApi.mine(params, signal)
    return { items: page.items, next_offset: page.has_more && page.items.length ? offset + page.items.length : null }
  }, [filters, local])
  const { rows: notes, offset, loading, moreLoading, error, more, reload } = useNotePages(read, noteKey, true, { every: 30_000, delay: filters.includes('q=') ? 200 : 0, listen: false })
  // Everything loaded is read again in its place, so that the list stays where it was scrolled to.
  const seen = useRef({ revision, readLocal })
  useEffect(() => {
    if (seen.current.revision === revision && seen.current.readLocal === readLocal) return
    seen.current = { revision, readLocal }
    reload()
  }, [revision, readLocal, reload])
  const report = useRef(counted); report.current = counted
  const settled = !loading && !(error && !notes.length)
  useEffect(() => { if (settled) report.current?.(notes.length, offset !== null) }, [settled, notes.length, offset])

  const failure = error && <div role="alert" className="p-4 text-sm">
    {t('knowledge_ui.mine.failed')}
    <Button variant="ghost" size="sm" onClick={reload}>{t('knowledge_ui.mine.retry')}</Button>
  </div>
  if (failure && !notes.length) return <>{above}{failure}</>
  if (loading) return <>{above}<p role="status" className="p-4 text-sm text-muted-foreground">{t('knowledge_ui.mine.loading')}</p></>
  const within = new URLSearchParams(filters).has('subfolders')
  const personalFolder = view.kind === 'personal' && !within ? view.folder : null
  const listedFolder = folderOf(catalog, view)?.id

  // Subsets have different neighbors from the folder's own order.
  const grouped = !personalFolder && !byTitle
  const sortable = personalFolder && new URLSearchParams(filters).size === 1
  function reorder(index: number, direction: -1 | 1) {
    const item = notes[index]
    if (!personalFolder || !item) return
    change({ kind: 'reorder', folder: personalFolder, note: { id: item.id, space_id: item.space_id },
      direction: direction < 0 ? 'up' : 'down' })
  }

  const row = (note: MyNoteRow, index: number) => {
    const title = note.title.trim() || t('knowledge_ui.mine.untitled')
    const space = catalog.spaces.find(row => row.id === note.space_id)?.name ?? note.space_name
    const project = catalog.projects.find(row => row.id === note.project_id)?.name
    // Said only where notes of several places are in one list.
    const place = view.kind === 'project' || view.kind === 'source' ? undefined : project ?? (note.space_id === catalog.personal_space_id || catalog.spaces.length < 2 ? undefined : space)
    // Said where the notes of several folders are in one list, and otherwise where those of several places are.
    const at = note.folder_id && note.folder_id !== listedFolder ? placeFolders(catalog).find(row => row.id === note.folder_id)?.name : undefined
    const target = { id: note.id, space_id: note.space_id }
    const active = !note.status || note.status === 'active'
    const included = selected.some(row => row.id === target.id && row.space_id === target.space_id)
    const from = at ?? place
    return <ResultRow key={note.id} selected={note.id === selectedId}>{({ menu, row }) => <>
      {selectExport && note.status !== 'deleted' && <input type="checkbox" className="ms-2" checked={included} disabled={!included && selected.length >= 100}
        aria-label={title} onChange={event => setSelected(items => event.target.checked ? [...items, target] :
          items.filter(row => row.id !== target.id || row.space_id !== target.space_id))} />}
      <button type="button" {...row} draggable={active && !phone} aria-current={note.id === selectedId || undefined} title={[title, project, space].filter(Boolean).join(' · ')} onDragStart={event => {
        event.dataTransfer.effectAllowed = 'link'
        event.dataTransfer.setData('application/x-rainver-note', note.id)
        drag(note)
      }} onDragEnd={() => drag(null)} onClick={event => { if (wantsNewTab(event)) window.open(noteAddress(note), '_blank', 'noopener'); else open(note) }}
        onAuxClick={event => { if (event.button === 1) window.open(noteAddress(note), '_blank', 'noopener') }}
        className="min-w-0 flex-1 rounded-md px-2.5 py-2 text-start max-md:select-none max-md:[-webkit-touch-callout:none] focus-visible:ring-2 focus-visible:ring-ring">
        <span className="flex items-baseline gap-2">
          <span className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{title}</span>
          <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground pointer-fine:group-focus-within:invisible pointer-fine:group-hover:invisible pointer-fine:group-has-data-[state=open]:invisible">
            {note.favorite && <Star aria-hidden className="size-3 fill-primary text-primary" />}{noteDate(note.updated_at, t('knowledge_ui.workbench.yesterday'))}
          </span>
        </span>
        {(from || note.excerpt) && <span className="mt-0.5 block truncate text-xs text-muted-foreground">
          {from && <span className="text-accent-foreground">{from}{note.excerpt ? ' · ' : ''}</span>}{note.excerpt}
        </span>}
      </button>
      <span className="flex shrink-0 items-center pointer-fine:absolute pointer-fine:end-1 pointer-fine:top-1 pointer-fine:opacity-0 pointer-fine:focus-within:opacity-100 pointer-fine:group-hover:opacity-100 pointer-fine:has-data-[state=open]:opacity-100">
        {active && <Button variant="ghost" size="icon-sm" className="pointer-coarse:hidden"
          aria-pressed={note.favorite === true} aria-label={t(note.favorite ? 'knowledge_ui.mine.remove' : 'knowledge_ui.mine.star', { title })}
          onClick={() => change({ kind: 'favorite', enabled: !note.favorite, note: target })}>
          <Star className={cn('size-4', note.favorite && 'fill-primary text-primary')} />
        </Button>}
        <DropdownMenu {...menu}>
          <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" className="pointer-coarse:size-[44px]"
            aria-label={t('knowledge_ui.workbench.noteActions', { title })}><Ellipsis className="size-4" /></Button></DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <NoteRowMenu {...{ note, catalog, change, manage, lifecycle, personalFolder, newSubnote }} local={Boolean(readLocal)} move={sortable ? {
              up: index === 0 ? undefined : () => reorder(index, -1),
              down: index === notes.length - 1 && offset === null ? undefined : () => reorder(index, 1),
            } : undefined} />
          </DropdownMenuContent>
        </DropdownMenu>
      </span>
    </>}</ResultRow>
  }
  // By day only where the newest come first.
  const groups: { label?: string; rows: [MyNoteRow, number][] }[] = []
  notes.forEach((note, index) => {
    const label = grouped ? t(daysSince(note.updated_at) === 0 ? 'knowledge_ui.workbench.today' : 'knowledge_ui.workbench.earlier') : undefined
    const group = groups.at(-1)
    if (group && group.label === label) group.rows.push([note, index])
    else groups.push({ label, rows: [[note, index]] })
  })

  return <>
    {above}
    {!notes.length && (empty ?? <p className="p-4 text-sm text-muted-foreground">{t('knowledge_ui.mine.noMatch')}</p>)}
    {selectExport && <Button className="m-2" size="sm" variant="outline" disabled={!selected.length || markdown.busy}
      onClick={() => void markdown.download({ notes: selected })}>{t(transferKey('exportSelected'), { count: selected.length })}</Button>}
    {groups.map(({ label, rows }, at) => <section key={at} aria-label={label}>
      {label && <h3 className="px-5 pb-1 pt-2 text-xs text-muted-foreground">{label}</h3>}
      <ul className="space-y-0.5">{rows.map(([note, index]) => row(note, index))}</ul>
    </section>)}
    {failure || offset !== null && <NotesMore more={more} busy={moreLoading} shown={notes.length} />}
  </>
}
