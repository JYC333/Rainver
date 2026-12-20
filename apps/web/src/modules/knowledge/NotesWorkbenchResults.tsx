import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, Ellipsis, Star } from 'lucide-react'
import type { MyNoteRow, MyNotesChange, MyNotesOrganizer, MyNotesPage } from '@rainver/protocol'
import { notesApi } from '../../api/client'
import { Button } from '../../components/ui/button'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
  DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger,
} from '../../components/ui/dropdown-menu'
import { usePeriodicRefresh } from '../../hooks/usePeriodicRefresh'
import { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'
import { cn } from '../../lib/utils'
import type { NotesView } from './NotesOrganizer'

export type LifecycleAction = 'archive' | 'restore' | 'trash'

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
  readLocal?: (params: URLSearchParams) => MyNotesPage
}

export function NotesWorkbenchResults({ filters, catalog, view, selectedId, revision, open, drag, change, manage, lifecycle, readLocal }: Props) {
  const { t } = useAppTranslation()
  const [page, setPage] = useState<MyNotesPage | null>(null)
  const [failed, setFailed] = useState(false)
  const [cursors, setCursors] = useState<string[]>([''])
  const sequence = useRef(0)
  const cursor = cursors.at(-1) ?? ''
  const load = useCallback(async (signal?: AbortSignal) => {
    const request = ++sequence.current
    const params = new URLSearchParams(filters)
    for (const [key, value] of new URLSearchParams(cursor)) params.set(key, value)
    try {
      const result = readLocal ? readLocal(params) : await notesApi.mine(params, signal)
      if (request !== sequence.current || signal?.aborted) return
      setFailed(false)
      setPage(result)
    } catch {
      if (request !== sequence.current || signal?.aborted) return
      setPage(null)
      setFailed(true)
    }
  }, [cursor, filters, readLocal])

  useEffect(() => {
    const controller = new AbortController()
    const timer = setTimeout(() => void load(controller.signal), filters.includes('q=') ? 200 : 0)
    return () => { clearTimeout(timer); controller.abort(); sequence.current++ }
  }, [filters, load, revision])
  usePeriodicRefresh(load, 30_000)

  if (failed) return <div role="alert" className="p-4 text-sm">
    {t('knowledge_ui.mine.failed')}
    <Button variant="ghost" size="sm" onClick={() => void load()}>{t('knowledge_ui.mine.retry')}</Button>
  </div>
  if (!page) return <p role="status" className="p-4 text-sm text-muted-foreground">{t('knowledge_ui.mine.loading')}</p>
  const last = page.items.at(-1)
  const personalFolder = view.kind === 'personal' ? view.folder : null

  // Subsets have different neighbors from the folder's own order.
  const sortable = personalFolder && new URLSearchParams(filters).size === 1
  function reorder(index: number, direction: -1 | 1) {
    const item = page?.items[index]
    if (!personalFolder || !item) return
    change({ kind: 'reorder', folder: personalFolder, note: { id: item.id, space_id: item.space_id },
      direction: direction < 0 ? 'up' : 'down' })
  }

  return <>
    {!last && <p className="p-4 text-sm text-muted-foreground">{t('knowledge_ui.mine.noMatch')}</p>}
    <ul className="divide-y divide-border">
      {page.items.map((note, index) => {
        const title = note.title.trim() || t('knowledge_ui.mine.untitled')
        const project = catalog.projects.find(row => row.id === note.project_id)
        const target = { id: note.id, space_id: note.space_id }
        const active = !note.status || note.status === 'active'
        return <li key={note.id} className={cn('flex items-center gap-1 px-2 hover:bg-accent/40', note.id === selectedId && 'bg-accent/60')}>
          <button type="button" draggable={active} onDragStart={event => {
            event.dataTransfer.effectAllowed = 'link'
            event.dataTransfer.setData('application/x-rainver-note', note.id)
            drag(note)
          }} onDragEnd={() => drag(null)} onClick={() => open(note)}
            className="min-w-0 flex-1 rounded-sm py-2 ps-1 text-start focus-visible:ring-2 focus-visible:ring-ring">
            <span className="block truncate text-sm font-medium">{title}</span>
            <span className="mt-0.5 block truncate text-xs text-muted-foreground">
              {[project?.name, note.space_name, noDate(note) ? null : formatDateTime(note.updated_at)].filter(Boolean).join(' · ')}
            </span>
          </button>
          {active && <Button variant="ghost" size="icon" className="size-8 shrink-0 pointer-coarse:size-10"
            aria-pressed={note.favorite === true} aria-label={t(note.favorite ? 'knowledge_ui.mine.remove' : 'knowledge_ui.mine.star', { title })}
            onClick={() => change({ kind: 'favorite', enabled: !note.favorite, note: target })}>
            <Star className={cn('size-4', note.favorite ? 'fill-primary text-primary' : 'text-muted-foreground')} />
          </Button>}
          <DropdownMenu>
            <DropdownMenuTrigger asChild><Button variant="ghost" size="icon" className="size-8 shrink-0 pointer-coarse:size-10"
              aria-label={t('knowledge_ui.workbench.noteActions', { title })}><Ellipsis className="size-4" /></Button></DropdownMenuTrigger>
            <DropdownMenuContent>
              {active && catalog.folders.some(row => !row.project_id) && <DropdownMenuSub>
                <DropdownMenuSubTrigger>{t('knowledge_ui.workbench.addToFolder')}</DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="max-h-72 overflow-auto">
                  {catalog.folders.filter(row => !row.project_id).map(folder =>
                    <DropdownMenuItem key={folder.id} onSelect={() => change({ kind: 'place', note: target, folder: folder.id })}>
                      {folderLabel(folder.id, catalog)}
                    </DropdownMenuItem>)}
                </DropdownMenuSubContent>
              </DropdownMenuSub>}
              {active && note.can_edit && !readLocal && <DropdownMenuItem onSelect={() => manage(note)}>
                {t('knowledge_ui.workbench.fileOriginal')}
              </DropdownMenuItem>}
              {sortable && <>
                <DropdownMenuItem disabled={index === 0 && cursors.length === 1} onSelect={() => reorder(index, -1)}><ArrowUp className="size-4" />{t('knowledge_ui.workbench.moveUp')}</DropdownMenuItem>
                <DropdownMenuItem disabled={index === page.items.length - 1 && !page.has_more} onSelect={() => reorder(index, 1)}><ArrowDown className="size-4" />{t('knowledge_ui.workbench.moveDown')}</DropdownMenuItem>
              </>}
              {personalFolder && <DropdownMenuItem onSelect={() => change({ kind: 'remove', note: target, folder: personalFolder })}>{t('knowledge_ui.workbench.removeFromFolder')}</DropdownMenuItem>}
              {note.can_edit && <DropdownMenuItem onSelect={() => lifecycle(note, active ? 'archive' : 'restore')}>
                {t(active ? 'knowledge_ui.workbench.archiveOriginal' : 'knowledge_ui.workbench.restoreOriginal')}
              </DropdownMenuItem>}
              {note.can_edit && note.status !== 'deleted' && <DropdownMenuItem className="text-destructive" onSelect={() => lifecycle(note, 'trash')}>
                {t('knowledge_ui.workbench.trashOriginal')}
              </DropdownMenuItem>}
              {!active && !note.can_edit && <DropdownMenuItem disabled>{t('knowledge_ui.workbench.readOnly')}</DropdownMenuItem>}
            </DropdownMenuContent>
          </DropdownMenu>
        </li>
      })}
    </ul>
    <div className="flex justify-center gap-2 p-2">
      {cursors.length > 1 && <Button size="sm" variant="outline" onClick={() => {
        setPage(null)
        setCursors(cursors.slice(0, -1))
      }}>{t('knowledge_ui.mine.previous')}</Button>}
      {page.has_more && last && <Button size="sm" variant="outline" onClick={() => {
        setPage(null)
        const next = new URLSearchParams({ before: last.updated_at, after_id: last.id })
        if (personalFolder && last.position != null) next.set('after_rank', String(last.position))
        setCursors([...cursors, next.toString()])
      }}>{t('knowledge_ui.mine.next')}</Button>}
    </div>
  </>
}

function noDate(note: MyNoteRow) {
  return !note.updated_at || !Number.isFinite(Date.parse(note.updated_at))
}

export function folderLabel(id: string, catalog: MyNotesOrganizer) {
  const names: string[] = []
  const visited = new Set<string>()
  let folder = catalog.folders.find(row => row.id === id)
  while (folder && !visited.has(folder.id)) {
    visited.add(folder.id)
    names.unshift(folder.name)
    folder = catalog.folders.find(row => row.id === folder?.parent_id)
  }
  return names.join(' / ')
}
