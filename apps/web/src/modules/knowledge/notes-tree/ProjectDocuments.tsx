import { createContext, useCallback, useContext, useEffect, type ContextType, type ReactNode } from 'react'
import { ChevronRight, Folder, Lock, MoreHorizontal, TriangleAlert } from 'lucide-react'
import { Badge } from '../../../components/ui/badge'
import { Button } from '../../../components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '../../../components/ui/dropdown-menu'
import { OverflowTooltip } from '../../../components/ui/overflow-tooltip'
import { Spinner } from '../../../components/ui/spinner'
import { useAppTranslation } from '../../../i18n'
import { cn } from '../../../lib/utils'
import type { NoteCollection } from '../../../types/api'

// A view, never a collection id for a query, placement or drop.
export const EMPTY_PROJECT_DOCS = Symbol('empty project docs')
/** A menu taller than the space beside its trigger scrolls instead of leaving the screen. */
export const MENU_SCROLL = 'max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-y-auto'
export type FolderSelection = string | typeof EMPTY_PROJECT_DOCS

/** The Project owns the actions. The tree only decorates its registered collection. */
export const ProjectDocuments = createContext<{
  projectId: string
  folderId: string | null
  /** Folders of the directories of their own (`WorkDocDirectoryDto`): their documents have sections too. */
  directoryFolderIds?: readonly string[]
  /** What stands above the documents of a directory; null for any other folder. */
  directoryOverview?: (folderId: string) => ReactNode
  reviewCount: number
  openReview: () => void
  running: boolean
  /** What keeps the documents from being organised, for the folder's mark; the overview says what to do. */
  attention: string | null
  menu: ReactNode
  emptyPane: ReactNode
  /** Where the Project stands and what waits for the person, above the list. Null while there is nothing to say yet. */
  overview: ReactNode
  /** Null for a note that is not a work document; `deprecate` only where the viewer may. */
  documentState: (noteId: string) => {
    /** The number the system keeps it under, shown beside its name; null for one that has none. */
    number: string | null
    /** What people browse it by, without the number; the note keeps its own title. */
    nameOf: (title: string) => string
    /** What a list says under the name, from the note's excerpt. */
    summaryOf: (excerpt: string | null) => string | null
    section: DocumentSection
    deprecated: boolean
    /** Others read the Project and not this document: it rests on what this person has not allowed them. */
    onlyYou?: boolean
    deprecate?: () => void
  } | null
} | null>(null)

/** One part of the folder: what the Project keeps throughout, a stage, looking back, or what no longer holds (`folded` until opened). */
export interface DocumentSection { key: string; label: string; current: boolean; folded: boolean }

/** How a note is browsed. `number` is null for a work document without one and absent for any other note; `label` is both in one line of text. */
export interface DocumentName { number?: string | null; name: string; label: string }

/** Names a note as it is browsed: a work document by its number and name, any other note by its title. */
export function useDocumentNames(titleFor: (id: string) => string): (id: string) => DocumentName {
  const docs = useContext(ProjectDocuments)
  return useCallback((id: string) => {
    const title = titleFor(id), doc = docs?.documentState(id)
    if (!doc) return { name: title, label: title }
    const name = doc.nameOf(title)
    return { number: doc.number, name, label: doc.number ? `${doc.number} ${name}` : name }
  }, [docs, titleFor])
}

/**
 * The number before a document's name, quieter than it. The column holds three
 * digits and never shrinks, so names start on one line whatever the number, or
 * without one. `hidden`: the name beside it already says the number to
 * assistive technology.
 */
export function DocumentNumber({ value, className, hidden }: { value: string | null; className?: string; hidden?: boolean }) {
  return <span data-document-number="" aria-hidden={hidden} className={cn('w-[2.1em] shrink-0 whitespace-pre text-left font-normal tabular-nums text-muted-foreground', className)}>{value && `${value} `}</span>
}

/**
 * The section each note of the folder belongs to, in the folder's own order. A
 * heading goes above the first note of a run, so nothing is moved. Other notes
 * a person filed here stay where they are, under a heading of their own once a
 * section came before them.
 */
export function documentSections(noteIds: readonly string[], docs: ProjectDocumentsValue, other: string): Array<{ section: DocumentSection | null; starts: boolean }> {
  let last: string | null = null
  return noteIds.map(id => {
    const section = docs.documentState(id)?.section ?? (last === null ? null : { key: `other:${noteIds[0]}`, label: other, current: false, folded: false })
    const starts = section !== null && section.key !== last
    if (section) last = section.key
    return { section, starts }
  })
}

/** Beside a stage: its state as a dot, in words for hover and assistive technology. */
function CurrentStage() {
  const { t } = useAppTranslation()
  return <span className="inline-flex shrink-0 items-center gap-1 text-info"><span className="size-1.5 rounded-full bg-info" aria-hidden />{t('work_docs.stage_current')}</span>
}

/** A stage of the Project as a heading: in the tree it folds its documents, above a list it only names them. */
export function SectionHeading({ section, indent, expanded, onToggle }: { section: DocumentSection; indent?: number; expanded?: boolean; onToggle?: () => void }) {
  if (!onToggle) return <h3 className="flex flex-wrap items-center gap-x-2 gap-y-0.5 bg-muted/40 px-6 py-2 text-xs font-medium text-muted-foreground">
    <span className="min-w-0 break-words">{section.label}</span>{section.current && <CurrentStage />}
  </h3>
  return <OverflowTooltip text={section.label}><button type="button" aria-expanded={expanded} onClick={onToggle} style={{ paddingLeft: indent }}
    className="mx-1 mt-1.5 mb-0.5 flex w-[calc(100%-0.5rem)] items-center gap-1.5 rounded-md py-1 pr-2 text-left text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground pointer-coarse:min-h-[44px]">
    <ChevronRight className={cn('size-3 shrink-0 transition-transform', expanded && 'rotate-90')} aria-hidden />
    <span className="truncate">{section.label}</span>{section.current && <CurrentStage />}
  </button></OverflowTooltip>
}

/** Follow manual or background creation only while this view is still open. */
export function EmptyProjectDocuments({ onReady }: { onReady: (id: string) => void }) {
  const docs = useContext(ProjectDocuments)
  const folderId = docs?.folderId
  useEffect(() => {
    if (folderId) onReady(folderId)
  }, [folderId, onReady])
  return docs?.emptyPane ?? null
}

// Both the former and current default are localized. Preserve user-chosen names.
export function projectFolderLabel(name: string, translated: string) {
  return name === '工作文档' || name === '项目文档' ? translated : name
}

export function AiFolderMark({ running = false, attention = null }: { running?: boolean; attention?: string | null }) {
  const { t } = useAppTranslation()
  return <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-primary"
    title={t(running ? 'work_docs.running' : 'work_docs.managed')}>
    AI
    {running && <><Spinner size="sm" className="size-3 motion-reduce:animate-none" /><span className="sr-only">{t('work_docs.running')}</span></>}
    {!running && attention && <span role="img" aria-label={attention} title={attention}><TriangleAlert className="size-3.5 text-warning" aria-hidden /></span>}
  </span>
}

/** On a document only this person reads while others read the Project. */
export function OnlyYouMark({ label = false }: { label?: boolean }) {
  const { t } = useAppTranslation()
  const text = t('work_docs.held.only_you')
  return label ? <Badge variant="outline"><Lock className="size-3" aria-hidden /> {text}</Badge>
    : <span role="img" aria-label={text} title={text} className="ml-auto shrink-0"><Lock className="size-3 opacity-70" aria-hidden /></span>
}

/** Beside the folder name, not inside its button: it goes straight to what waits for the person. */
export function PendingChanges({ count, open }: { count: number; open: () => void }) {
  const { t } = useAppTranslation()
  if (count === 0) return null
  const label = t('work_docs.review_count', { count })
  return <button type="button" onClick={open} aria-label={label} title={label}
    className="ml-1 inline-flex h-6 min-w-6 shrink-0 items-center justify-center rounded-full bg-warning/15 px-1.5 text-xs font-semibold tabular-nums text-warning hover:bg-warning/25">
    {count}
  </button>
}

type ProjectDocumentsValue = NonNullable<ContextType<typeof ProjectDocuments>>

/**
 * Whether this folder carries the work-document controls: the registered one,
 * or the Project's own folder while the registered one is hidden or deleted.
 */
export function hostsProjectDocuments(docs: ProjectDocumentsValue | null, folder: Pick<NoteCollection, 'id' | 'project_id'>, isVisible: (id: string) => boolean): docs is ProjectDocumentsValue {
  if (!docs?.folderId) return false
  return folder.id === docs.folderId || (folder.project_id === docs.projectId && !isVisible(docs.folderId))
}

/** Every folder whose documents are browsed by section. */
export const documentFolders = (docs: ProjectDocumentsValue): string[] => [...(docs.folderId ? [docs.folderId] : []), ...docs.directoryFolderIds ?? []]

/** Where the Project stands, above its documents and on the first page of its notes. */
export function ProjectDocumentsOverview({ folder }: { folder: NoteCollection | null }) {
  const docs = useContext(ProjectDocuments)
  const directory = folder && docs?.directoryOverview?.(folder.id)
  if (directory) return <div className="border-b border-border px-4 py-3 md:px-6">{directory}</div>
  if (!folder || !docs?.overview || (folder.id !== docs.folderId && folder.project_id !== docs.projectId)) return null
  return <div className="border-b border-border px-4 py-4 md:px-6">{docs.overview}</div>
}

/** No synthetic id in the placement, search, creation or drag/drop paths. */
export function ProjectFolderEntry({ compact = false, indent, folder, select, selected }: {
  compact?: boolean
  /** Where its icon starts, in line with the tree's folder rows. */
  indent?: number
  folder?: NoteCollection
  select: (id: FolderSelection) => void
  selected?: boolean
}) {
  const { t } = useAppTranslation()
  const docs = useContext(ProjectDocuments)
  if (!docs) return null
  if (compact && !folder && docs.folderId) {
    return <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="sm" variant="ghost" className="shrink-0">{t('work_docs.folder')} <MoreHorizontal className="size-4" /></Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className={MENU_SCROLL}>{docs.menu}</DropdownMenuContent>
    </DropdownMenu>
  }
  const name = folder ? projectFolderLabel(folder.name, t('work_docs.folder')) : t('work_docs.folder')
  const actions = t('knowledge_ui.tree.folder_actions', { name })
  return <div className={cn('flex shrink-0 items-center text-muted-foreground',
    compact ? 'rounded-full border pl-3 pr-1' : 'rounded-md pr-1 hover:bg-accent',
    selected && 'border-primary/30 bg-primary/10 text-accent-foreground')} style={{ paddingLeft: indent }}>
    <OverflowTooltip text={name}><Button variant="ghost" size="sm" className={cn('min-w-0 flex-1 justify-start px-0 hover:bg-transparent', compact ? 'text-xs' : 'text-[13px] font-normal')}
      aria-pressed={selected}
      onClick={() => select(folder?.id ?? EMPTY_PROJECT_DOCS)}>
      <Folder className="size-4 shrink-0" /><span className={cn('truncate', compact && 'max-w-40')}>{name}</span>
      <AiFolderMark running={docs.running} attention={docs.attention} />
    </Button></OverflowTooltip>
    <PendingChanges count={docs.reviewCount} open={docs.openReview} />
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="icon" variant="ghost" className="size-7 shrink-0" aria-label={actions} title={actions}>
          <MoreHorizontal className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className={MENU_SCROLL}>{docs.menu}</DropdownMenuContent>
    </DropdownMenu>
  </div>
}

export function CompactFolders({ collections, selectedId, select }: {
  collections: NoteCollection[]
  selectedId: FolderSelection | null
  select: (id: FolderSelection) => void
}) {
  const docs = useContext(ProjectDocuments)
  const folder = collections.find(row => row.id === docs?.folderId)
  const root = docs && collections.find(row => row.project_id === docs.projectId)
  return <div className="note-folders md:hidden flex gap-1.5 overflow-x-auto border-b border-border px-3 py-2 shrink-0">
    {docs && (folder || root) && <ProjectFolderEntry compact folder={folder} select={select} selected={(folder?.id ?? EMPTY_PROJECT_DOCS) === selectedId} />}
    {collections.filter(c => c !== folder).map(c => (
      <button key={c.id} type="button" onClick={() => select(c.id)}
        className={cn('shrink-0 rounded-full px-3 py-1 text-[12px] border transition-colors',
          c.id === selectedId ? 'bg-primary/10 text-accent-foreground border-primary/30 font-medium' : 'text-muted-foreground border-border hover:text-foreground')}>
        {c.name}
      </button>
    ))}
  </div>
}
