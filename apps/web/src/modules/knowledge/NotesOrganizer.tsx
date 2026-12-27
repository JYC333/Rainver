import { useEffect, useMemo, type DragEvent, type ReactNode } from 'react'
import {
  Archive, ArrowLeft, BookOpenText, ChevronDown, ChevronRight, Files, Folder, FolderKanban, FolderPlus, Inbox, ListTodo, Pin, Plus, Search, Star, Tag, Trash2,
  type LucideIcon,
} from 'lucide-react'
import type { MyNotesFolder, MyNotesOrganizer, MyNotesProject, MyNoteTarget } from '@rainver/protocol'
import { Button } from '../../components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../components/ui/dropdown-menu'
import { Input } from '../../components/ui/input'
import { useAppTranslation } from '../../i18n'
import { cn } from '../../lib/utils'
import { compareFolders } from './notes-tree/model'
import { AiFolderMark, projectFolderLabel } from './notes-tree/ProjectDocuments'
import { NotePlaceMenu, type PlaceActions } from './NotePlaceMenu'
import { childFolders, folderOf, folderPath, placeName, placeOf, projectRoot, samePlace, wantsNewTab, type NotesPlace } from './notesPlaces'
import { NoteTreeNotes, type TreeNotes } from './NoteTreeNotes'
import { useRowMenu } from './useRowMenu'

export type NotesView =
  | { kind: 'all' | 'favorites' | 'archive' | 'trash' | 'reading' }
  | { kind: 'source'; space: string; folder: string }
  | { kind: 'personal'; folder: string }
  | { kind: 'project'; project: string; folder?: string }
/** What takes the whole width beside the navigation. */
export type NotesSurface = 'views' | 'tags' | 'todos'

interface Props {
  /** The folders the person opened or closed by hand. */
  tree: Record<string, boolean>
  keep: (tree: Record<string, boolean>) => void
  /** Shows the notes below their folders too. */
  notes?: TreeNotes
  /** Under the search: what can be done with the chosen place while no list says it. */
  toolbar?: ReactNode
  /** Whether the list shows the chosen view, where the tree holds the notes. */
  listed?: boolean
  catalog: MyNotesOrganizer
  view: NotesView
  /** Tags and to-dos are places of their own; the views are another look at `view`. */
  surface: NotesSurface | null
  openSurface?: (surface: 'tags' | 'todos') => void
  counts?: { todos?: string; inbox?: string }
  heading: ReactNode
  search: string
  setSearch: (value: string) => void
  /** What was marked while reading is on the server only. */
  reading?: boolean
  dragNote: () => MyNoteTarget | null
  select: (view: NotesView) => void
  actions: PlaceActions
  /** On a phone the navigation is the top level only: a folder is entered, and shows its own. */
  phone?: boolean
  /** The only place shown, with what is below it. */
  focus: NotesPlace | null
  exitFocus: () => void
}

const rowClass = 'h-8 min-w-0 flex-1 justify-start gap-2 px-2 text-sm font-normal text-foreground hover:bg-muted max-md:h-[44px]'
const hidden = 'opacity-0 focus-visible:opacity-100 group-hover:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100'
/** As wide as the arrow, so that names line up with and without one. */
const arrowClass = 'size-5 shrink-0 p-0 text-muted-foreground max-md:hidden'

function Row({ icon: Icon, label, selected, count, onClick }: {
  icon: LucideIcon; label: string; selected: boolean; count?: string; onClick: () => void
}) {
  return <Button variant="ghost" aria-pressed={selected} onClick={onClick}
    className={cn(rowClass, 'w-full', selected && 'bg-accent font-medium text-accent-foreground hover:bg-accent')}>
    <Icon aria-hidden className={cn('size-4 shrink-0', !selected && 'text-muted-foreground')} />
    <span className="truncate">{label}</span>
    {count && <span className="ms-auto text-xs font-normal text-muted-foreground" aria-hidden>{count}</span>}
  </Button>
}

/** A folder or Project: its arrow only opens and closes it, its name enters it. */
function PlaceRow({ place, folder, project, name, title, level, selected, quiet, open, toggle, actions, phone, accessory, drop }: {
  place: NotesPlace; folder?: MyNotesFolder; project?: MyNotesProject; name: string; title?: string; level: number; selected: boolean
  /** One of its notes is what is open, and stands out more. */
  quiet?: boolean
  /** Undefined where there is nothing below. */
  open?: boolean; toggle: () => void; actions: PlaceActions; phone?: boolean; accessory?: ReactNode
  drop?: { onDragOver: (event: DragEvent) => void; onDrop: (event: DragEvent) => void }
}) {
  const { t } = useAppTranslation()
  const { menu, row } = useRowMenu()
  const Icon = project ? FolderKanban : Folder
  return <div className="group relative flex items-center" style={{ paddingInlineStart: Math.min(level, 12) * 14 }} {...drop}>
    {open === undefined ? <span aria-hidden className={arrowClass} /> : <Button variant="ghost" size="icon-sm" className={arrowClass} aria-expanded={open}
      aria-label={t('knowledge_ui.workbench.toggleProject', { name })} onClick={toggle}>{open ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}</Button>}
    <Button variant="ghost" aria-pressed={selected} title={title} {...row}
      onClick={event => actions.openPlace(place, wantsNewTab(event))} onAuxClick={event => { if (event.button === 1) actions.openPlace(place, true) }}
      className={cn(rowClass, 'select-none gap-1.5 px-1.5 pe-9 [-webkit-touch-callout:none] max-md:px-2 max-md:pe-[72px]', selected && (quiet ? 'font-medium' : 'bg-accent font-medium text-accent-foreground hover:bg-accent'))}>
      <Icon aria-hidden className={cn('size-4 shrink-0', (!selected || quiet) && 'text-muted-foreground')} />
      <span className="truncate">{name}</span>{accessory}
    </Button>
    <span className="absolute end-0.5 flex items-center">
      <NotePlaceMenu {...{ place, folder, project, name, actions, ...menu }} className={hidden} />
      {phone && <ChevronRight aria-hidden className="me-1 size-4 text-muted-foreground" />}
    </span>
  </div>
}

export function NotesOrganizer({ tree, keep, notes, toolbar, listed = true, catalog, view, surface, openSurface, counts, heading, search, setSearch, select, dragNote, reading, actions, phone, focus, exitFocus }: Props) {
  const { t } = useAppTranslation()
  const { change, editFolder, disabled } = actions
  const current = folderOf(catalog, view)
  const path = useMemo(() => folderPath(catalog, current).map(folder => folder.id), [catalog, current])
  const above = path.slice(0, -1).join(',')
  // What was entered is in sight, also when a folder above it had been closed by hand.
  useEffect(() => {
    const closed = above.split(',').filter(id => tree[id] === false)
    if (closed.length) keep(Object.fromEntries(Object.entries(tree).filter(([id]) => !closed.includes(id))))
  }, [above]) // eslint-disable-line react-hooks/exhaustive-deps -- only on the way in, not when one is closed later
  const isOpen = (id: string) => tree[id] ?? path.includes(id)

  const personal = catalog.folders.filter(folder => !folder.project_id && !folder.parent_id)
  const visible = catalog.projects.filter(project => !project.hidden &&
    (project.shortcut || project.pinned || catalog.folders.some(folder => folder.project_id === project.id)))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned))
  const available = catalog.projects.filter(project => !visible.includes(project))
  const here = surface !== 'tags' && surface !== 'todos' && !search.trim()
  // Entering a folder whose notes are in the tree shows them.
  const placeActions: PlaceActions = !notes ? actions : { ...actions, openPlace: (at, newTab) => {
    const id = folderOf(catalog, at)?.id ?? (at.kind === 'project' ? at.project : '')
    if (!newTab && tree[id] === false) keep({ ...tree, [id]: true })
    actions.openPlace(at, newTab)
  } }
  const place = (kind: 'all' | 'favorites' | 'reading' | 'archive' | 'trash', icon: LucideIcon) =>
    <Row icon={icon} label={t(`knowledge_ui.workbench.${kind}`)} selected={here && listed && view.kind === kind} onClick={() => select({ kind })} />

  function branch(folder: MyNotesFolder | undefined, level: number, always = false, project?: MyNotesProject): ReactNode {
    const at: NotesPlace = folder ? placeOf(catalog, folder) : { kind: 'project', project: project!.id }
    // The database does not rule out a folder below itself.
    const below = level > catalog.folders.length ? [] : childFolders(catalog, folder)
    const id = folder?.id ?? project!.id
    const open = (below.length || notes) && !always ? isOpen(id) : undefined
    const drop = at.kind === 'personal' ? {
      onDragOver: (event: DragEvent) => {
        if (!dragNote()) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'link'
      },
      onDrop: (event: DragEvent) => {
        const note = dragNote()
        if (!note) return
        event.preventDefault()
        change({ kind: 'place', note, folder: id })
      },
    } : undefined
    const name = project?.name ?? (folder!.work_docs ? projectFolderLabel(folder!.name, t('work_docs.folder')) : placeName(catalog, folder!))
    return <li key={id}>
      <PlaceRow {...{ place: at, folder, project, name, level, phone, drop, open }} actions={always ? { ...placeActions, focus: undefined } : placeActions} selected={here && samePlace(view, at)}
        quiet={Boolean(notes?.activeId && notes.activeId !== folder?.home_note_id)}
        title={project && [name, catalog.spaces.find(space => space.id === project.space_id)?.name].filter(Boolean).join(' · ')}
        toggle={() => keep({ ...tree, [id]: !open })}
        accessory={project?.pinned ? <Pin aria-hidden className="size-3 shrink-0 text-primary" /> : folder?.work_docs && <AiFolderMark />} />
      {(always || open && !phone) && (below.length > 0 || notes) && <ul>
        {below.map(child => branch(child, level + 1))}
        {notes && <NoteTreeNotes place={at} folder={folder} level={level + 1} current={samePlace(view, at)} bare={!below.length} catalog={catalog} tree={notes} />}
      </ul>}
    </li>
  }
  const focused = focus ? folderOf(catalog, focus) : undefined
  const focusProject = focus?.kind === 'project' && !focus.folder ? catalog.projects.find(row => row.id === focus.project) : undefined
  const focusName = focusProject?.name ?? (focused ? placeName(catalog, focused) : '')
  const searchLabel = focus ? t('knowledge_ui.workbench.searchFocus', { name: focusName }) : t('knowledge_ui.workbench.searchAll')

  return <nav aria-label={t('knowledge_ui.workbench.organizer')} className="flex min-h-full flex-col gap-4 px-2 py-3">
    <div>
      {heading}
      <div className="relative my-2">
        <Search aria-hidden className="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input type="search" value={search} maxLength={200} onChange={event => setSearch(event.target.value)} className="h-8 bg-background ps-8"
          placeholder={searchLabel} aria-label={searchLabel} />
      </div>
      {toolbar}
      {focus && <Button variant="ghost" className={cn(rowClass, 'w-full text-accent-foreground')} onClick={exitFocus}>
        <ArrowLeft aria-hidden className="size-4 shrink-0" /><span className="truncate">{t('knowledge_ui.workbench.exitFocus')}</span></Button>}
      {!focus && place('all', Files)}
      {!focus && place('favorites', Star)}
      {openSurface && <>
        <Row icon={ListTodo} label={t('knowledge_ui.metadata.todos')} selected={surface === 'todos'} count={counts?.todos} onClick={() => openSurface('todos')} />
        <Row icon={Tag} label={t('knowledge_ui.metadata.tags')} selected={surface === 'tags'} onClick={() => openSurface('tags')} />
      </>}
      {!focus && reading && place('reading', BookOpenText)}
    </div>

    {focus ? <section aria-label={t('knowledge_ui.workbench.focused', { name: focusName })}>
      <ul>{(focused || focusProject) && branch(focused, 0, true, focusProject)}</ul>
    </section> : <>
    <section>
      <div className="flex items-center justify-between ps-2">
        <h2 className="text-xs font-medium text-muted-foreground">{t('knowledge_ui.workbench.personalFolders')}</h2>
        <Button variant="ghost" size="icon-sm" disabled={disabled || !catalog.personal_space_id} title={t('knowledge_ui.workbench.newFolder')}
          aria-label={t('knowledge_ui.workbench.newFolder')} onClick={() => editFolder(null)}><FolderPlus className="size-4" /></Button>
      </div>
      {catalog.inbox && <Row icon={Inbox} label={catalog.inbox.name === 'Inbox' ? t('knowledge_ui.workbench.inbox') : catalog.inbox.name} count={counts?.inbox}
        selected={here && view.kind === 'source' && view.folder === catalog.inbox.id}
        onClick={() => select({ kind: 'source', space: catalog.inbox!.space_id, folder: catalog.inbox!.id })} />}
      <ul>{personal.sort(compareFolders).map(folder => branch(folder, 0))}</ul>
    </section>

    <section>
      <div className="flex items-center justify-between ps-2">
        <h2 className="text-xs font-medium text-muted-foreground">{t('knowledge_ui.workbench.projectFolders')}</h2>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon-sm" disabled={!available.length} title={t('knowledge_ui.workbench.addProject')}
              aria-label={t('knowledge_ui.workbench.addProject')}><Plus className="size-4" /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent className="max-h-72 overflow-auto">
            {available.map(project => <DropdownMenuItem key={project.id} onSelect={() => {
              change({ kind: 'project', id: project.id, space_id: project.space_id,
                field: project.hidden ? 'hidden' : 'shortcut', enabled: !project.hidden })
            }}>{project.name}<span className="text-xs text-muted-foreground">{catalog.spaces.find(space => space.id === project.space_id)?.name}</span></DropdownMenuItem>)}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <ul>{visible.map(project => branch(projectRoot(catalog, project.id), 0, false, project))}</ul>
    </section>
    </>}

    {!focus && <div className="mt-auto">
      {place('archive', Archive)}
      {place('trash', Trash2)}
    </div>}
  </nav>
}
