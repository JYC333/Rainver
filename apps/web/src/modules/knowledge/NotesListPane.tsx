import { Fragment, useContext } from 'react'
import { FileX, MoreHorizontal, Plus } from 'lucide-react'
import type { NoteCollection, NoteTreeEntry } from '../../types/api'
import { Button } from '../../components/ui/button'
import { Badge } from '../../components/ui/badge'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../components/ui/dropdown-menu'
import { Skeleton } from '../../components/ui/skeleton'
import { EmptyState } from '../../components/ui/empty-state'
import { useAppTranslation } from '../../i18n'
import { documentFolders, DocumentNumber, documentSections, OnlyYouMark, ProjectDocuments, SectionHeading, useDocumentNames } from './notes-tree/ProjectDocuments'
import { cn } from '../../lib/utils'
import { fmt } from './notesPageModel'

type NoteListRow = NoteTreeEntry & { excerpt?: string | null }

export function NotesListPane({
  loading, hasSpace, hasCollections, collection, notes, searching, creating, canCreateNote,
  onOpen, onNew, titleFor, folderNamesFor,
}: {
  loading: boolean
  hasSpace: boolean
  hasCollections: boolean
  collection: NoteCollection | null
  notes: NoteListRow[]
  /** True while the list is a search result over the whole surface rather than
   * one folder's contents. */
  searching: boolean
  creating: boolean
  canCreateNote: boolean
  onOpen: (id: string) => void
  onNew: () => void
  titleFor: (id: string) => string
  /** Which folders a note lives in — shown on search results, which span them. */
  folderNamesFor: (note: NoteTreeEntry) => string[]
}) {
  const { t } = useAppTranslation()
  const docs = useContext(ProjectDocuments)
  const nameFor = useDocumentNames(titleFor)
  // A search spans folders and orders by relevance to it: no stages there.
  const sections = docs && !searching && collection && documentFolders(docs).includes(collection.id) ? documentSections(notes.map(note => note.id), docs, t('work_docs.section.other')) : null
  if (loading) return <div className="p-6"><Skeleton className="h-32 w-full" /></div>

  if (!hasSpace) {
    return (
      <div className="p-6">
        <EmptyState title="Select an operational space" description="Choose a space to browse and create notes." />
      </div>
    )
  }

  if (!hasCollections || (!collection && !searching)) {
    return (
      <div className="p-6">
        <EmptyState title="No note folders" description="Create a folder to start organizing notes." />
      </div>
    )
  }

  if (notes.length === 0) {
    return (
      <div className="p-6">
        <EmptyState
          title={searching ? 'No matching notes' : `${collection?.name ?? 'This folder'} is empty`}
          description={searching ? 'Try a different search term.' : canCreateNote ? 'Create a note in this folder.' : 'Archived notes appear here after you archive them.'}
          action={!searching && canCreateNote ? (
            <Button size="sm" onClick={onNew} disabled={creating}>
              <Plus className="size-4 mr-1" /> {creating ? 'Creating...' : 'New note'}
            </Button>
          ) : undefined}
        />
      </div>
    )
  }

  return (
    <div className="divide-y divide-border">
      {notes.map((note, index) => {
        const doc = docs?.documentState(note.id)
        const { number, name, label } = nameFor(note.id)
        const actions = t('knowledge_ui.workbench.noteActions', { title: label })
        const section = sections?.[index]
        const summary = doc ? doc.summaryOf(note.excerpt ?? null) : note.excerpt
        return (
          <Fragment key={note.id}>
          {section?.starts && section.section && <SectionHeading section={section.section} />}
          <div className="flex items-start hover:bg-accent/30">
            <button
              type="button"
              onClick={() => onOpen(note.id)}
              className={cn('flex min-w-0 flex-1 items-start gap-1.5 py-4 pl-6 text-left', doc?.deprecate ? 'pr-2' : 'pr-6')}
            >
              {/* Search results mix every kind of note: only a number there is takes room. The heading says it. */}
              {(searching ? number : number !== undefined) && <DocumentNumber value={number ?? null} className="text-sm" hidden />}
              <div className="flex min-w-0 flex-1 flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5 mb-1">
                    <h2 aria-label={number ? label : undefined} className="min-w-0 break-words text-sm font-medium">{name}</h2>
                    {doc?.deprecated && <Badge variant="muted">{t('work_docs.deprecated')}</Badge>}
                    {doc?.onlyYou && <OnlyYouMark label />}
                    {searching && folderNamesFor(note).map(name => (
                      <span key={name} className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                        {name}
                      </span>
                    ))}
                  </div>
                  {summary && <p className="text-sm text-muted-foreground line-clamp-2">{summary}</p>}
                </div>
                <p className="text-xs text-muted-foreground shrink-0">{fmt(note.updated_at)}</p>
              </div>
            </button>
            {doc?.deprecate && <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="icon" variant="ghost" className="mr-2 mt-2 size-8 shrink-0 pointer-coarse:size-10" aria-label={actions} title={actions}>
                  <MoreHorizontal className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={doc.deprecate}><FileX className="size-4" /> {t('work_docs.deprecate')}</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>}
          </div>
          </Fragment>
        )
      })}
    </div>
  )
}
