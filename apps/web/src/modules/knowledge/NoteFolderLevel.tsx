import { Fragment, useCallback, useEffect, useState } from 'react'
import { ChevronRight, Folder, NotebookText, PenLine } from 'lucide-react'
import type { MyNoteRow, MyNotesFolder, MyNotesOrganizer, MyNotesPage } from '@rainver/protocol'
import { notesApi } from '../../api/client'
import { Button } from '../../components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../components/ui/dropdown-menu'
import { usePeriodicRefresh } from '../../hooks/usePeriodicRefresh'
import { useAppTranslation } from '../../i18n'
import { cn } from '../../lib/utils'
import { NotePlaceMenu, type PlaceActions } from './NotePlaceMenu'
import { AiFolderMark, projectFolderLabel } from './notes-tree/ProjectDocuments'
import { noteAddress, placeName, placeOf, placeParams, wantsNewTab, writePlace, type NotesPlace } from './notesPlaces'
import { useRowMenu } from './useRowMenu'

/** How many folders a phone lists before the notes. */
const FEW = 5

const crumb = 'min-w-0 truncate rounded-sm hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring max-md:py-1.5'

/** The folders above the one shown. A long way up keeps its two ends, with the rest behind the dots. */
export function NoteFolderPath({ path, catalog, enter }: { path: MyNotesFolder[]; catalog: MyNotesOrganizer; enter: (folder: MyNotesFolder) => void }) {
  const { t } = useAppTranslation()
  if (!path.length) return null
  const between = path.length > 3 ? path.slice(1, -1) : []
  const shown = between.length ? [path[0]!, path.at(-1)!] : path
  return <nav aria-label={t('knowledge_ui.workbench.path')} className="flex min-w-0 items-center gap-0.5 text-xs text-muted-foreground">
    {shown.map((folder, index) => <Fragment key={folder.id}>
      {index > 0 && <ChevronRight aria-hidden className="size-3 shrink-0" />}
      {index === 1 && between.length > 0 && <>
        <DropdownMenu>
          <DropdownMenuTrigger className={cn(crumb, 'shrink-0 px-1')} aria-label={t('knowledge_ui.workbench.pathMore')}>…</DropdownMenuTrigger>
          <DropdownMenuContent className="max-h-72 overflow-auto">
            {between.map(row => <DropdownMenuItem key={row.id} onSelect={() => enter(row)}>{placeName(catalog, row)}</DropdownMenuItem>)}
          </DropdownMenuContent>
        </DropdownMenu>
        <ChevronRight aria-hidden className="size-3 shrink-0" />
      </>}
      <button type="button" className={crumb} title={placeName(catalog, folder)} onClick={() => enter(folder)}>{placeName(catalog, folder)}</button>
    </Fragment>)}
  </nav>
}

function FolderRow({ folder, catalog, count, actions }: { folder: MyNotesFolder; catalog: MyNotesOrganizer; count?: number; actions: PlaceActions }) {
  const { t } = useAppTranslation()
  const { menu, row } = useRowMenu()
  const place = placeOf(catalog, folder)
  const name = folder.work_docs ? projectFolderLabel(folder.name, t('work_docs.folder')) : folder.name
  return <li className="group relative mx-2 flex items-center rounded-md hover:bg-muted">
    <button type="button" {...row} onClick={event => actions.openPlace(place, wantsNewTab(event))} onAuxClick={event => { if (event.button === 1) actions.openPlace(place, true) }}
      className="flex min-w-0 flex-1 select-none items-center gap-2 rounded-md px-2.5 py-1.5 text-start text-sm focus-visible:ring-2 focus-visible:ring-ring [-webkit-touch-callout:none] max-md:min-h-[44px]">
      <Folder aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span className="truncate">{name}</span>{folder.work_docs && <AiFolderMark />}
      {count !== undefined && <span className="ms-auto shrink-0 text-xs text-muted-foreground pointer-fine:group-focus-within:invisible pointer-fine:group-hover:invisible pointer-fine:group-has-data-[state=open]:invisible"
        aria-label={t('knowledge_ui.workbench.count', { count })}>{count}</span>}
    </button>
    <span className="flex shrink-0 items-center pointer-fine:absolute pointer-fine:end-1 pointer-fine:opacity-0 pointer-fine:focus-within:opacity-100 pointer-fine:group-hover:opacity-100 pointer-fine:has-data-[state=open]:opacity-100">
      <NotePlaceMenu {...{ place, folder, name, actions, ...menu }} />
    </span>
    <ChevronRight aria-hidden className="me-2 size-4 shrink-0 text-muted-foreground md:hidden" />
  </li>
}

/** What stands above the notes of a folder: its home and the folders directly in it. */
export function NoteFolderLevel({ phone, beside, expanded, place, folder, below, catalog, activeId, revision, readLocal, localCounts, actions, open, write }: {
  phone: boolean
  /** The navigation stands beside the list where there is room, and shows the folders there. */
  beside: boolean
  /** The places whose folders were all asked for, for as long as the page is open. */
  expanded: Set<string>
  place: NotesPlace; folder?: MyNotesFolder; below: MyNotesFolder[]; catalog: MyNotesOrganizer; activeId?: string; revision: number
  readLocal?: (params: URLSearchParams) => MyNotesPage
  localCounts?: (folder: MyNotesFolder) => Record<string, number>
  actions: PlaceActions
  open: (note: MyNoteRow) => void
  /** Begins the home, where the person may. */
  write?: () => void
}) {
  const { t } = useAppTranslation()
  const [home, setHome] = useState<MyNoteRow | null>(null)
  const [counts, setCounts] = useState<Record<string, number>>({})
  const key = writePlace(place)
  const [all, setAll] = useState(() => expanded.has(key))
  function showAll(next: boolean) { setAll(next); if (next) expanded.add(key); else expanded.delete(key) }
  // On a phone a folder is entered here, so the first ones always show. Elsewhere one line stands for them.
  const few = phone && (below.length <= FEW + 1 || all)
  const rows = all || few ? below : phone ? below.slice(0, FEW) : []
  const id = folder?.home_note_id
  const params = JSON.stringify(placeParams(place))
  const some = below.length > 0
  const listed = rows.length > 0
  const load = useCallback(async (signal?: AbortSignal) => {
    const lookup = new URLSearchParams({ starred: id ?? '', lookup: 'all_states' })
    const [row, held] = await Promise.allSettled([
      id ? readLocal ? readLocal(lookup) : notesApi.mine(lookup, signal) : null,
      listed ? localCounts && folder ? { counts: localCounts(folder) } : notesApi.folderCounts(JSON.parse(params) as Record<string, string>, signal) : null,
    ])
    if (signal?.aborted) return
    setHome(row.status === 'fulfilled' && row.value?.items?.find(item => item.id === id) || null)
    if (held.status === 'fulfilled') setCounts(held.value?.counts ?? {})
  }, [id, listed, params, folder, readLocal, localCounts])
  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [load, revision])
  usePeriodicRefresh(load, 30_000, Boolean(id || listed))
  const shown = home?.id === id ? home : null
  const about = shown?.excerpt?.trim()
  return <div className="pb-1">
    {id ? <button type="button" disabled={!shown} aria-current={activeId === id || undefined} onClick={event => {
      if (!shown) return
      if (wantsNewTab(event)) window.open(noteAddress(shown), '_blank', 'noopener')
      else open(shown)
    }} className={cn('mx-2 mb-1 flex w-[calc(100%-1rem)] min-w-0 items-start gap-2 rounded-md px-2.5 py-1.5 text-start hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring',
      'max-md:min-h-[44px] max-md:border max-md:border-border max-md:bg-card max-md:py-2.5', activeId === id && 'bg-accent text-accent-foreground hover:bg-accent')}>
      <NotebookText aria-hidden className={cn('mt-0.5 size-4 shrink-0', activeId !== id && 'text-muted-foreground')} />
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium">{t('knowledge_ui.workbench.home')}</span>
        {about && <span className="block text-xs text-muted-foreground max-md:line-clamp-3 md:truncate">{about}</span>}
      </span>
    </button> : write && <button type="button" onClick={write}
      className="mx-2 mb-1 flex w-[calc(100%-1rem)] items-center gap-2 rounded-md px-2.5 py-1.5 text-start text-sm text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-[44px]">
      <PenLine aria-hidden className="size-4 shrink-0" />{t('knowledge_ui.workbench.writeHome')}
    </button>}
    {some && <div className={cn(beside && '@min-[1100px]:hidden')}>
    {!phone && <button type="button" aria-expanded={all} onClick={() => showAll(!all)}
      className="mx-2 flex w-[calc(100%-1rem)] items-center gap-2 rounded-md px-2.5 py-1.5 text-start text-sm text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
      <Folder aria-hidden className="size-4 shrink-0" />{t('knowledge_ui.workbench.subfolderCount', { count: below.length })}
      <ChevronRight aria-hidden className={cn('ms-auto size-4 shrink-0', all && 'rotate-90')} />
    </button>}
    {rows.length > 0 && <ul aria-label={t('knowledge_ui.workbench.subfolders')}>
      {rows.map(row => <FolderRow key={row.id} folder={row} catalog={catalog} count={counts[row.id]} actions={actions} />)}
    </ul>}
    {phone && !few && <Button variant="ghost" className="mx-2 h-auto min-h-[44px] whitespace-normal w-[calc(100%-1rem)] justify-start px-2.5 text-accent-foreground" onClick={() => showAll(true)}>
      {t('knowledge_ui.workbench.showAllFolders', { count: below.length })}</Button>}
    </div>}
  </div>
}
