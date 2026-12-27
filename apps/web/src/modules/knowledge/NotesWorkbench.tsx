import { NoteMarkdownImportDialog, transferKey, useNoteMarkdownExport } from './NoteMarkdownTransfer'
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../../components/ui/dropdown-menu'
import { NoteTemplateDialog } from "./NoteTemplateDialog"
import { NoteViews, type NoteScope } from "./NoteViews"
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Navigate, useLocation, useNavigate } from 'react-router-dom'
import { ArrowDownUp, ChevronLeft, Ellipsis, ListFilter, Columns3, ListTree, PanelLeftClose, PanelLeftOpen, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { MY_NOTES_PAGE_SIZE, MY_NOTES_STAR_LIMIT, NoteTag, type MyNoteRow, type MyNotesChange, type MyNotesFolder, type MyNotesOrganizer, type MyNotesPlace, type MyNoteTarget } from '@rainver/protocol'
import { ApiRequestError, notesApi, notesCollectionsApi } from '../../api/client'
import { NoteDock } from '../../components/editor/NoteDock'
import { emptyRichTextDocument, richTextSnapshotFromDocument } from '../../components/editor/document'
import { Button } from '../../components/ui/button'
import { phoneCompact } from '../../components/ui/phoneCompact'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { DocumentTab } from '../../components/ui/document-tab'
import { Input } from '../../components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover'
import { Select } from '../../components/ui/select'
import { useSpace } from '../../contexts/SpaceContext'
import { isNoteText, subscribeNoteChanged, publishNoteChanged } from '../../core/noteEvents'
import { useNoteOpen } from '../../core/ShellFrame'
import { stripSpacePrefix } from '../../core/navigation'
import { useListSpace } from '../../core/browsingSpace'
import { NOTES_ALL_SPACES, notesOverAllSpaces } from '../../core/navigationScope'
import { useSpaceLabel } from '../../core/useSpaceLabel'
import { useIPhonePwaViewport } from '../../core/useIPhonePwaViewport'
import { spacePath } from '../../core/spacePath'
import { usePeriodicRefresh } from '../../hooks/usePeriodicRefresh'
import { prepareAuthenticatedTranslations, useAppTranslation } from '../../i18n'
import { sessionEpoch } from '../../lib/sessionResidue'
import { cn, errMsg } from '../../lib/utils'
import type { Note } from '../../types/api'
import { BackgroundNoteChecks } from './BackgroundNoteChecks'
import { KnowledgeSectionMenu } from './KnowledgeSectionHeader'
import { NoteBarActions, NoteBarFrame, type NoteBar } from './NoteBar'
import { folderLabel, NoteRowMenu, type LifecycleAction } from './NoteRowMenu'
import { NotesHome } from './NotesHome'
import { NoteModeSwitch, ScopeHeading } from './NotesScopeHeader'
import { useNoteCounts } from './useNoteCounts'
import { useMediaQuery } from '../../hooks/useMediaQuery'
import { PersonalNoteGraph } from './PersonalNoteGraph'
import NoteEditor from './NoteEditor'
import { noteDraftKey, readNoteDraft, writeNoteDraft } from './noteDraft'
import { NotesSourceDialog, type SourceTarget } from './NotesSourceDialog'
import { NotesOrganizer, type NotesSurface, type NotesView } from './NotesOrganizer'
import { NoteFolderLevel, NoteFolderPath } from './NoteFolderLevel'
import type { PlaceActions } from './NotePlaceMenu'
import { childFolders, folderOf, folderPath, isPlace, noteAddress, placeFolders, placeName, placeOf, placeParams, projectRoot, samePlace, readFocus, readPlace, readTree, writeTree, writeFocus, writePlace, type NotesPlace } from './notesPlaces'
import { useFolderHomes } from './useFolderHomes'
import { ReadingNoteDocumentView, ReadingNotesList, sameReading, type ReadingDocument } from './ReadingNotes'
import { NotesWorkbenchResults } from './NotesWorkbenchResults'
import { activeNoteIdFromPath, readTabs, writeTabs } from './notesPageModel'
import { useNotesDevice } from './offline/NotesDeviceProvider'
import { isQuotaError, NotesStorageError, storageFailure } from './offline/storageFailure'
import { LocalNotesStatus, NotesDeviceControls, NotesDeviceUnlock } from './offline/NotesDeviceControls'
import { filterLocalNotes, loadLocalCatalog, localFolderCounts, localGraph, localNotesPage, type LocalCatalog } from './offline/localNotesView'
import { OfflineNoteEditor } from './offline/OfflineNoteEditor'
import type { Intent } from './offline/engine'

const BASE = '/knowledge/notes'
const EMPTY: MyNotesOrganizer = { personal_space_id: null, spaces: [], folders: [], projects: [] }
const FOLDED = 'rainver:notes-folded'
const LAYOUT = 'rainver:notes-layout'
function readLayout() { try { return localStorage.getItem(LAYOUT) === 'tree' } catch { return false } }
function readFolded() { try { return localStorage.getItem(FOLDED) === 'true' } catch { return false } }
type Tab = MyNoteTarget & { restored?: boolean; title?: string; unavailable?: boolean; hash?: string; reopen?: number
  /** Opened by entering its folder: the next folder's home takes its place. */
  passing?: boolean }
type FolderDialog = { parent: string | null; folder?: MyNotesFolder; move?: boolean; offline?: boolean }
const folderVersion = (folder?: MyNotesFolder) =>
  folder && 'updated_at' in folder && typeof folder.updated_at === 'string' ? folder.updated_at : undefined

type TrashDialog = { note: MyNoteRow }

export function LegacyMyNotesRedirect() {
  const { search, hash } = useLocation()
  return <Navigate replace to={BASE + search + hash} />
}

export default function NotesWorkbench() {
  const { userId } = useSpace()
  return userId ? <NoteDock key={userId}>
    <BackgroundNoteChecks><Workbench userId={userId} /></BackgroundNoteChecks>
  </NoteDock> : null
}

export function OfflineNotesWorkbench() {
  useIPhonePwaViewport()
  const session = useNotesDevice()
  const [languageReady, setLanguageReady] = useState(false)
  useEffect(() => { void prepareAuthenticatedTranslations().then(() => setLanguageReady(true), () => setLanguageReady(true)) }, [])
  if (!session?.device || !languageReady) return null
  return <main className="h-dvh min-h-0 bg-background text-foreground">
    <NoteDock><Workbench userId={session.device.account} forceLocal /></NoteDock>
  </main>
}

function Workbench({ userId, forceLocal = false }: { userId: string; forceLocal?: boolean }) {
  const { t } = useAppTranslation()
  const failureText = (error: unknown) => error instanceof NotesStorageError || isQuotaError(error) ?
    t('knowledge_ui.offline.' + storageFailure(error)) : errMsg(error)
  const spaces = useSpace()
  const device = useNotesDevice()
  const localSpace = device?.device?.space
  const engine = device?.runtime?.engine
  const localOnly = forceLocal || Boolean(device?.device?.ready && device.assetsReady && !device.online)
  const activeSpaceId = forceLocal ? localSpace : spaces.activeSpaceId
  const preferredSpaceId = localOnly ? localSpace : spaces.preferredSpaceId
  const navigate = useNavigate()
  const location = useLocation()
  const logicalPath = stripSpacePrefix(location.pathname)
  const activeId = activeNoteIdFromPath(logicalPath.startsWith('/my-notes') ? '/my-notes' : BASE, logicalPath) ?? undefined
  const tabsKey = `workbench:${userId}${forceLocal ? ':offline' : ''}`
  const [tabs, setTabs] = useState<Tab[]>(() => readTabs(tabsKey).slice(-50).flatMap(value => {
    const match = /^([a-zA-Z0-9_-]{1,36})\/([a-zA-Z0-9_-]{1,36})$/.exec(value)
    return match ? [{ restored: true, space_id: match[1], id: match[2] }] : []
  }))
  const drag = useRef<MyNoteTarget | null>(null)
  const [onlineCatalog, setCatalog] = useState<MyNotesOrganizer | null>(null)
  const [local, setLocal] = useState<LocalCatalog | null>(null)
  const [useOnlineEditor, setUseOnlineEditor] = useState<string>()
  const rawCatalog = localOnly ? engine && local?.catalog : onlineCatalog
  const [catalogError, setCatalogError] = useState(false)
  const [view, setView] = useState<NotesView>({ kind: 'all' })
  const [readingDocument, setReadingDocument] = useState<ReadingDocument & { listedIn: string } | null>(null)
  const [search, setSearch] = useState('')
  const [tag, setTag] = useState('')
  const [folder, setFolder] = useState('')
  const [project, setProject] = useState('')
  // Leave the previous editor inert until navigation actually commits.
  const [browseLocation, setBrowseLocation] = useState<string | null>(null)
  const [graph, setGraph] = useState<'global' | 'local' | null>(null)
  const phone = useMediaQuery('(max-width: 767px)')
  const mobileBrowse = phone && browseLocation === location.key
  // Where there is no room for both, the navigation and the list take turns. A phone begins with the navigation.
  const [pane, setPane] = useState<'nav' | 'list' | null>(null)
  const [folded, setFolded] = useState(readFolded)
  // With the notes in the tree the list stands beside it only for what is no folder of the tree.
  const [treeLayout, setTreeLayout] = useState(readLayout)
  const [listAsked, setListAsked] = useState(false)
  const inTree = treeLayout && !phone
  const [tree, setTree] = useState(() => readTree(userId))
  const keepTree = useCallback((next: Record<string, boolean>) => { setTree(next); writeTree(userId, next) }, [userId])
  const expandedLevels = useRef(new Set<string>())
  const [byTitle, setByTitle] = useState(false)
  // A folder shows its own notes, and with this those of the folders below it too.
  const [subfolders, setSubfolders] = useState(false)
  const [focus, setFocus] = useState<NotesPlace | null>(() => readFocus(userId))
  const [outsideFocus, setOutsideFocus] = useState(false)
  const [listed, setListed] = useState<{ filters: string; count: number; more: boolean }>()
  const [deviceOpen, setDeviceOpen] = useState(false)
  const [barSlot, setBarSlot] = useState<HTMLElement | null>(null)
  const [openRow, setOpenRow] = useState<MyNoteRow | null>(null)
  const [revision, setRevision] = useState(0)
  const [creating, setCreating] = useState(false)
  const [templateDialog, setTemplateDialog] = useState(false)
  const [dialogBusy, setDialogBusy] = useState(false)
  const [folderDialog, setFolderDialog] = useState<FolderDialog | null>(null)
  const [trashDialog, setTrashDialog] = useState<TrashDialog | null>(null)
  const [restoreDialog, setRestoreDialog] = useState<{ note: MyNoteRow; owningProjectId: string } | null>(null)
  const [restoreFolder, setRestoreFolder] = useState('')
  const [folderName, setFolderName] = useState('')
  const [moveParent, setMoveParent] = useState('')
  const listSequence = useRef(0)
  const creationKey = useRef<{ selection: string; key: string } | null>(null)
  const creation = useRef<AbortController | null>(null)
  const epoch = useRef(sessionEpoch())
  const usable = useRef(false)
  const commandQueue = useRef(Promise.resolve())
  const live = useRef(true)
  // The Space switcher is the list's source filter: a Space's address lists that Space, `/knowledge/notes` all of
  // them. A note's address names its own Space, so a note opened from the list of all Spaces marks its history entry.
  const listSpace = useListSpace(activeSpaceId ?? null)
  const marked = notesOverAllSpaces(location.pathname, location.state) || (Boolean(activeId) && listSpace === null)
  const unmarked = (location.state as { notesAllSpaces?: boolean } | null)?.notesAllSpaces === undefined
  const wasOverAll = useRef(false)
  // A link inside a note opened from all Spaces leads to another note: the list beside it stays as it was.
  const carried = Boolean(activeId) && unmarked && wasOverAll.current
  const overAll = !localOnly && (!activeSpaceId || marked || carried)
  const source = localOnly || overAll ? '' : activeSpaceId ?? ''
  useEffect(() => {
    wasOverAll.current = overAll
    if (overAll && carried && !marked) navigate({ pathname: location.pathname, search: location.search, hash: location.hash }, { replace: true, state: NOTES_ALL_SPACES })
  }, [overAll, carried, marked, location.pathname, location.search, location.hash, navigate])
  const go = (note: MyNoteTarget, hash?: string) => navigate(noteAddress(note, hash), overAll ? { state: NOTES_ALL_SPACES } : undefined)
  const requested = new URLSearchParams(location.search).get('surface')
  const surface: NotesSurface | null = localOnly || activeId || !requested ? null : requested === 'tags' || requested === 'todos' ? requested : 'views'
  const insideViews = surface !== null
  // A note opened from a board leads back to that board.
  const cameFrom = useRef('')
  if (insideViews) cameFrom.current = location.search
  else if (!activeId) cameFrom.current = ''
  const rootPath = localOnly ? spacePath(preferredSpaceId, BASE) : spacePath(source || null, BASE)
  const spaceLabel = useSpaceLabel()
  const spaceNames = JSON.stringify((rawCatalog ?? EMPTY).spaces.map(row => spaceLabel(row.id) ?? row.name))
  // Same-named Spaces are told apart wherever the workbench names one.
  const catalog = useMemo(() => {
    if (!rawCatalog) return EMPTY
    const names = JSON.parse(spaceNames) as string[]
    return { ...rawCatalog, spaces: rawCatalog.spaces.map((row, index) => ({ ...row, name: names[index] ?? row.name })) }
  }, [rawCatalog, spaceNames])
  // The organizer of one Space offers that Space's folders and Projects, and the person's own folders, which span all.
  const organizer = useMemo(() => !source ? catalog : {
    ...catalog,
    ...(catalog.inbox && catalog.inbox.space_id !== source ? { inbox: undefined } : {}),
    folders: catalog.folders.filter(row => !row.project_id || row.space_id === source),
    projects: catalog.projects.filter(row => row.space_id === source),
  }, [catalog, source])
  const [manager, setManager] = useState<SourceTarget | null>(null)

  useEffect(() => {
    let current = true
    if (!engine || !localSpace) { setLocal(null); return }
    void loadLocalCatalog(engine, localSpace, t('knowledge_ui.offline.personal')).then(result => {
      if (current) setLocal(result)
    }, () => { if (current) setLocal(null) })
    return () => { current = false }
  }, [engine, localSpace, device?.runtime?.revision, t])
  const readLocal = useCallback((params: URLSearchParams) => localNotesPage(local?.rows ?? new Map(), params, local?.catalog.folders), [local])
  const readLocalGraph = useCallback(async (query: string) => localGraph(local?.rows ?? new Map(), new URLSearchParams(query), local?.catalog.folders), [local])
  const readLocalCounts = useCallback((folder: MyNotesFolder) => localFolderCounts(local?.rows ?? new Map(), local?.catalog.folders ?? [], folder), [local])
  const localTarget = (note: MyNoteTarget) => {
    const row = local?.rows.get(note.id)
    return Boolean(engine && localSpace === note.space_id && row && (localOnly || !row.value.server))
  }
  async function queueLocal(note: MyNoteTarget, intent: Intent) {
    const entry = await engine?.get(note.id)
    if (!entry || localSpace !== note.space_id) throw new Error('Unavailable')
    const folder = 'folder' in intent && intent.folder
    await engine!.enqueue(note.id, entry.revision, intent, folder ? folderLabel(folder, catalog) : undefined)
    device?.changed()
  }

  useEffect(() => {
    live.current = true
    return () => { live.current = false; creation.current?.abort() }
  }, [])

  const [treeRevision, setTreeRevision] = useState(0)
  const bump = useCallback(() => { setRevision(old => old + 1); setTreeRevision(old => old + 1) }, [])
  const refreshCatalog = useCallback(async (signal?: AbortSignal) => {
    const sequence = ++listSequence.current
    const current = () => live.current && sessionEpoch() === epoch.current && !signal?.aborted && sequence === listSequence.current
    if (localOnly) return
    try {
      const result = await notesApi.organizer(signal)
      if (current()) {
        setCatalog(result)
        setCatalogError(false)
      }
      return result
    } catch {
      if (current()) {
        setCatalog(null)
        setCatalogError(true)
      }
    }
  }, [localOnly])
  useEffect(() => {
    const controller = new AbortController()
    void refreshCatalog(controller.signal)
    return () => controller.abort()
  }, [refreshCatalog])
  const refreshQuietly = useCallback(async (signal: AbortSignal) => { await refreshCatalog(signal) }, [refreshCatalog])
  usePeriodicRefresh(refreshQuietly, 30_000)
  useEffect(() => subscribeNoteChanged(detail => { if (isNoteText(detail)) setRevision(old => old + 1); else bump() }), [bump])
  useEffect(() => {
    if (sessionEpoch() === epoch.current) writeTabs(tabsKey, tabs.filter(tab => !tab.unavailable).slice(-50).map(tab => `${tab.space_id}/${tab.id}`))
  }, [tabs, tabsKey])

  const change = useCallback((command: MyNotesChange) => {
    const key = crypto.randomUUID()
    commandQueue.current = commandQueue.current.then(async () => {
      if (!live.current || sessionEpoch() !== epoch.current) return
      if (!usable.current && command.kind !== 'import_favorites') return
      try {
        if ('note' in command && localTarget(command.note)) {
          if (command.kind === 'reorder') {
            const siblings = filterLocalNotes(local!.rows, new URLSearchParams({ personal_folder: command.folder }), local!.catalog.folders)
            const index = siblings.findIndex(note => note.id === command.note.id)
            const next = index + (command.direction === 'up' ? -1 : 1)
            const neighbor = siblings[next]
            if (!neighbor) return
            const outer = siblings[next + (command.direction === 'up' ? -1 : 1)]
            const position = outer ? ((outer.position ?? 0) + (neighbor.position ?? 0)) / 2 :
              (neighbor.position ?? 0) + (command.direction === 'up' ? -1 : 1)
            await queueLocal(command.note, { kind: 'place', folder: command.folder, position })
          } else {
            const { note, ...intent } = command
            await queueLocal(note, intent)
          }
        } else if (!localOnly) await notesApi.organize(command, key)
        if (!live.current || sessionEpoch() !== epoch.current) return
        bump()
        if (command.kind === 'project') await refreshCatalog()
      } catch (error) {
        if (live.current && sessionEpoch() === epoch.current) toast.error(failureText(error))
      }
    })
  }, [bump, refreshCatalog, local, engine, localSpace, localOnly, device])

  const imported = useRef(false)
  useEffect(() => {
    if (localOnly || !rawCatalog?.personal_space_id || imported.current) return
    imported.current = true
    try {
      const legacy: unknown = JSON.parse(localStorage.getItem(`rainver:note-stars:${userId}`) ?? '[]')
      if (!Array.isArray(legacy)) return
      const ids = [...new Set(legacy.filter((id): id is string =>
        typeof id === 'string' && /^[a-zA-Z0-9_-]{1,36}$/.test(id)))].slice(0, MY_NOTES_STAR_LIMIT)
      if (ids.length) change({ kind: 'import_favorites', ids })
    } catch { /* The organizer is usable with browser storage disabled. */ }
  }, [change, rawCatalog?.personal_space_id, userId, localOnly])

  useEffect(() => {
    if (!activeId || !activeSpaceId) return
    setTabs(previous => {
      const known = previous.find(tab => tab.id === activeId)
      if (!known) return [...previous, { id: activeId, space_id: activeSpaceId, hash: location.hash }]
      if (!known.unavailable && known.space_id === activeSpaceId && known.hash === location.hash) return previous
      // A legacy href carrying an incorrect source must go through that
      // source's own gate and must not display the previous editor.
      return previous.map(tab => tab.id !== activeId ? tab : tab.space_id === activeSpaceId
        ? { ...tab, hash: location.hash, unavailable: false, reopen: (tab.reopen ?? 0) + Number(Boolean(tab.unavailable)) } : { id: tab.id, space_id: activeSpaceId, hash: location.hash })
    })
  }, [activeId, activeSpaceId, location.hash, location.key])

  function open(note: MyNoteTarget) {
    const title = 'title' in note && typeof note.title === 'string' ? note.title : undefined
    setTabs(previous => previous.some(tab => tab.id === note.id && tab.space_id === note.space_id)
      ? previous.map(tab => tab.id === note.id ? { ...tab, passing: false, title: title ?? tab.title, unavailable: false, reopen: (tab.reopen ?? 0) + Number(Boolean(tab.unavailable)) } : tab)
      : [...previous.filter(tab => tab.id !== note.id), { id: note.id, space_id: note.space_id, title }])
    go(note)
  }

  function openHome(note: MyNoteTarget & { title: string }) {
    setTabs(previous => {
      // One that is being written in stays.
      const rest = previous.flatMap(tab => !tab.passing || tab.id === note.id ? [tab]
        : readNoteDraft(noteDraftKey(userId, tab.space_id, tab.id)) ? [{ ...tab, passing: false }] : [])
      return rest.some(tab => tab.id === note.id) ? rest : [...rest, { ...note, passing: true }]
    })
    go(note)
  }

  const onNoteResolved = useCallback((note: Note) => {
    setTabs(previous => previous.some(tab => tab.id === note.id && tab.space_id === note.space_id &&
      (tab.restored || tab.title !== note.title || tab.unavailable))
      ? previous.map(tab => tab.id === note.id && tab.space_id === note.space_id ? { ...tab, restored: false, title: note.title, unavailable: false } : tab)
      : previous)
  }, [])
  const onRestricted = useCallback((id: string) => {
    setTabs(previous => previous.map(tab => tab.id === id ? { ...tab, title: undefined, restored: false } : tab))
    setGraph(null)
    setManager(null)
    setRestoreDialog(null)
    setTrashDialog(null)
  }, [])
  const onUnavailable = useCallback((id: string) => {
    setTabs(previous => previous.map(tab => tab.id === id ? { ...tab, title: undefined, unavailable: true } : tab))
    setManager(null)
    setGraph(null)
    setRestoreDialog(null)
    setTrashDialog(null)
    bump()
    void refreshCatalog()
  }, [bump, refreshCatalog])

  function placeFor(place: NotesPlace) {
    if (place.kind === 'source') return { space: place.space, collection: place.folder }
    if (place.kind === 'personal') return { space: catalog.personal_space_id, personal: place.folder }
    return { space: catalog.projects.find(row => row.id === place.project)?.space_id, project: place.project, collection: place.folder ?? projectRoot(catalog, place.project)?.id }
  }

  /** Where a new note goes: to what is being looked at. Only its creator sees it, also in a Project, until they share it. */
  function creationPlace(): { space?: string | null; collection?: string; project?: string; personal?: string; favorite?: boolean } {
    if (focus && search.trim()) return placeFor(focus)
    if (search.trim() || view.kind === 'archive' || view.kind === 'trash' || view.kind === 'reading') return { space: source || catalog.personal_space_id }
    if (filteredFolder) return placeFor(placeOf(catalog, filteredFolder))
    if (project) return placeFor({ kind: 'project', project })
    if (isPlace(view)) return placeFor(view)
    return { space: source || catalog.personal_space_id, favorite: view.kind === 'favorites' }
  }

  /** `folder`: filed in it on the server, also a personal one that this device may not know yet. */
  async function create(typeId?: string, templateId?: string, folder?: MyNotesFolder): Promise<MyNoteTarget | undefined> {
    const { space, collection, project: owner, personal, favorite }: ReturnType<typeof creationPlace> = folder
      ? { space: folder.space_id, collection: folder.id, ...(folder.project_id && { project: folder.project_id }) } : creationPlace()
    if (!available || !space || creation.current) return
    const selection = JSON.stringify([space, collection, owner, personal, favorite, typeId, templateId])
    if (creationKey.current?.selection !== selection) creationKey.current = { selection, key: crypto.randomUUID() }
    const controller = new AbortController()
    creation.current = controller
    setCreating(true)
    try {
      // What this device keeps can be written without a connection. A folder of the source is filed by the server.
      if (engine && space === localSpace && !typeId && (localOnly || !collection && !owner)) {
        const id = crypto.randomUUID()
        await engine.enqueue(id, null, {
          kind: 'create', title: t('knowledge_ui.mine.untitled'), ...(owner && { project: owner }),
          body: { type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: crypto.randomUUID() } }] },
        })
        if (personal) await queueLocal({ id, space_id: space }, { kind: 'place', folder: personal })
        if (favorite) await queueLocal({ id, space_id: space }, { kind: 'favorite', enabled: true })
        if (controller.signal.aborted || !live.current || sessionEpoch() !== epoch.current) return
        device?.changed()
        open({ id, space_id: space })
        return { id, space_id: space }
      }
      if (localOnly) return
      const note = await notesApi.createPrivate(space, {
        title: t('knowledge_ui.mine.untitled'),
        ...(templateId ? {} : richTextSnapshotFromDocument(emptyRichTextDocument())),
        ...(collection ? { collection_id: collection } : owner ? { primary_project_id: owner } : {}),
        note_type_id: typeId, template_id: templateId,
      }, creationKey.current.key, controller.signal)
      if (controller.signal.aborted || !live.current || sessionEpoch() !== epoch.current) return
      if (note.space_id !== space) throw new Error('Unexpected Note source')
      creationKey.current = null
      setTemplateDialog(false)
      bump()
      open(note)
      const target = { id: note.id, space_id: note.space_id }
      if (personal) change({ kind: 'place', folder: personal, note: target })
      if (favorite) change({ kind: 'favorite', enabled: true, note: target })
      return target
    } catch (error) {
      if (live.current && sessionEpoch() === epoch.current) toast.error(failureText(error))
    } finally {
      if (creation.current === controller) creation.current = null
      if (live.current) setCreating(false)
    }
  }

  function leaveFocusFor(next: NotesView) {
    if (!focus || samePlace(focus, next) || isPlace(next) && folderPath(catalog, folderOf(catalog, next)).some(row => row.id === folderOf(catalog, focus)?.id)) return
    setFocus(null)
    writeFocus(userId, null)
  }
  /** Looks at a place, without what narrowed the one before. */
  function look(next: NotesView) {
    setView(next)
    setListAsked(true)
    setReadingDocument(null)
    setSearch('')
    setTag('')
    setFolder('')
    setProject('')
  }
  /** Its folder becomes the one shown, so that what is new goes there. */
  function openInTree(note: MyNoteRow, place: NotesPlace) {
    leaveFocusFor(place)
    look(place)
    // The tree it was opened in stays, also where the columns were folded before.
    if (folded) fold(false)
    open(note)
  }
  function select(next: NotesView) {
    // A known place outside the one in focus is not reached without leaving it. A folder just made is not known yet.
    if (isPlace(next) && placeExists(next)) leaveFocusFor(next)
    look(next)
    setPane('list')
    if (activeId) setBrowseLocation(location.key)
    if (source && next.kind === 'source' && next.space !== source) { navigate(spacePath(next.space, BASE)); return }
    cameFrom.current = ''
    if (!insideViews) return
    // A board stays a board for the next place; what has no such views is a list.
    const { mode } = Object.fromEntries(new URLSearchParams(location.search))
    const viewed = surface === 'views' && next.kind !== 'archive' && next.kind !== 'trash' && next.kind !== 'reading'
    navigate(rootPath + (viewed ? '?' + new URLSearchParams({ surface: 'views', ...(mode && { mode }) }) : ''))
  }
  const placeExists = (place: NotesPlace, of: MyNotesOrganizer = catalog) => place.kind === 'project' && !place.folder
    ? of.projects.some(row => row.id === place.project) : Boolean(folderOf(of, place))
  function focusOn(place: NotesPlace | null) {
    setFocus(place)
    writeFocus(userId, place)
    if (place) enter(place)
  }
  /** Into a folder or Project: its notes in the list and, where there is room beside it, its home. */
  function enter(place: NotesPlace, newTab = false) {
    if (newTab) { window.open(rootPath + '?place=' + encodeURIComponent(writePlace(place)), '_blank', 'noopener'); return }
    const folder = folderOf(catalog, place)
    select(place)
    if (!phone && !insideViews && folder?.home_note_id) openHome({ id: folder.home_note_id, space_id: folder.space_id, title: placeName(catalog, folder) })
  }
  const askedPlace = new URLSearchParams(location.search).get('place')
  useEffect(() => {
    if (askedPlace === null || !rawCatalog) return
    const place = readPlace(askedPlace)
    navigate({ pathname: location.pathname }, { replace: true, state: location.state })
    if (place && placeExists(place)) enter(place)
  }, [askedPlace, Boolean(rawCatalog)]) // eslint-disable-line react-hooks/exhaustive-deps -- once for each address
  // The place may go while the workbench is focused on it, or belong to a Space that is no longer chosen.
  const focusGone = Boolean(focus && rawCatalog && (!placeExists(focus) || source && (focus.kind === 'project' ? catalog.projects.find(row => row.id === focus.project)?.space_id !== source : focus.kind === 'source' && focus.space !== source)))
  useEffect(() => { if (focusGone) { setFocus(null); writeFocus(userId, null) } }, [focusGone, userId])
  // A reload keeps the focus but begins at its top.
  useEffect(() => { if (focus && view.kind === 'all') setView(focus) }, [focus, view.kind])
  const focusScope = useMemo<MyNotesPlace | undefined>(() => focus ? placeParams(focus) : undefined, [focus])

  function fold(next: boolean) {
    setFolded(next)
    try { localStorage.setItem(FOLDED, String(next)) } catch { /* Holds until the page closes. */ }
  }
  function chooseLayout(next: boolean) {
    setTreeLayout(next)
    // The tree has no place for the filters of the list.
    if (next && isPlace(view)) look(view)
    if (next && folded) fold(false)
    setListAsked(view.kind !== 'all')
    setPane(next ? null : 'list')
    try { localStorage.setItem(LAYOUT, next ? 'tree' : 'list') } catch { /* Holds until the page closes. */ }
  }
  /** From an open note back to where it was found. */
  function backToList() {
    if (cameFrom.current) navigate(rootPath + cameFrom.current)
    else { setPane('list'); setBrowseLocation(location.key) }
  }

  const viewSpace = view.kind === 'source' ? view.space : view.kind === 'project' ? catalog.projects.find(row => row.id === view.project)?.space_id : undefined
  useEffect(() => {
    // A folder, Project or filter of another Space does not belong to the chosen one.
    setFolder('')
    setProject('')
    if (source && viewSpace && viewSpace !== source) setView({ kind: 'all' })
  }, [source]) // eslint-disable-line react-hooks/exhaustive-deps -- only when the chosen Space changes

  function editFolder(parent: string | null, current?: MyNotesFolder) {
    setFolderName(current?.name ?? '')
    setFolderDialog({ parent, folder: current, offline: localOnly })
  }

  async function saveFolder() {
    if (!available || dialogBusy || !folderDialog || !folderName.trim() || !catalog.personal_space_id) return
    setDialogBusy(true)
    const options = { spaceId: catalog.personal_space_id }
    try {
      const name = folderName.trim()
      if (folderDialog.offline || localOnly) {
        if (!engine || localSpace !== catalog.personal_space_id) return
        const id = folderDialog.folder?.id ?? crypto.randomUUID()
        await engine.enqueueFolder(folderDialog.folder ? { kind: 'update', id,
          changes: folderDialog.move ? { parent_id: moveParent || null } : { name } } :
          { kind: 'create', folder: { id, name, parent_id: folderDialog.parent } }, folderVersion(folderDialog.folder))
        device?.changed()
        select({ kind: 'personal', folder: id })
        setFolderDialog(null)
        return
      }
      const updated = folderDialog.folder
        ? await notesCollectionsApi.update(folderDialog.folder.id, { name }, undefined, options)
        : await notesCollectionsApi.create({ parent_id: folderDialog.parent, name }, undefined, options)
      if (!live.current || sessionEpoch() !== epoch.current) return
      await refreshCatalog()
      select({ kind: 'personal', folder: updated.id })
      setFolderDialog(null)
    } catch (error) {
      if (live.current && sessionEpoch() === epoch.current) toast.error(failureText(error))
    } finally {
      if (live.current) setDialogBusy(false)
    }
  }

  async function updateStatus(note: MyNoteRow, action: LifecycleAction, collection_id?: string) {
    if (!available || dialogBusy) return
    setDialogBusy(true)
    try {
      const options = { spaceId: note.space_id }
      const localNote = local?.rows.get(note.id)?.note
      if (localOnly && action === 'restore' && localNote && !localNote.restoreKnown) {
        toast.error(t('knowledge_ui.offline.restoreNeedsSync'))
        return
      }
      if (localTarget(note) && action === 'restore' && localNote?.project_id && !collection_id &&
          localNote.placements.every(item => !catalog.folders.some(folder => item.collection_id === folder.id && folder.project_id === localNote.project_id))) {
        setRestoreFolder('')
        setRestoreDialog({ note, owningProjectId: localNote.project_id })
        return
      }
      if (localTarget(note)) await queueLocal(note, {
        kind: 'status',
        status: action === 'trash' ? 'deleted' : action === 'archive' ? 'archived' : note.status === 'deleted' ? note.restore_status : 'active',
        ...(collection_id ? { folder: collection_id } : {}),
      })
      else if (localOnly) return
      else if (action === 'trash') await notesApi.trashReceipt(note.id, undefined, options)
      else await notesApi.updateReceipt(note.id, {
        status: action === 'archive' ? 'archived' : note.status === 'deleted' ? note.restore_status : 'active',
        ...(collection_id ? { collection_id } : {}),
      }, crypto.randomUUID(), options)
      if (!live.current || sessionEpoch() !== epoch.current) return
      publishNoteChanged({ noteId: note.id, projectId: note.project_id, reason: 'status' })
      setTrashDialog(null)
      setRestoreDialog(null)
    } catch (error) {
      if (!live.current || sessionEpoch() !== epoch.current) return
      if (action === 'restore' && !collection_id && error instanceof ApiRequestError
        && error.code === 'note_owning_entry_required' && note.project_id) {
        await refreshCatalog()
        setRestoreFolder('')
        setRestoreDialog({ note, owningProjectId: note.project_id })
      } else toast.error(failureText(error))
    } finally {
      if (live.current) setDialogBusy(false)
    }
  }

  const sourceFolder = view.kind === 'source' ? [catalog.inbox, ...(catalog.source_folders ?? [])]
    .find(row => row?.id === view.folder && row.space_id === view.space) : undefined
  const validView = view.kind === 'personal' ? catalog.folders.some(row => !row.project_id && row.id === view.folder)
    : view.kind === 'source' ? Boolean(sourceFolder)
    : view.kind !== 'project' || catalog.projects.some(row => row.id === view.project &&
      (!view.folder || catalog.folders.some(item => item.id === view.folder && item.project_id === row.id && item.space_id === row.space_id)))
  const filteredFolder = catalog.folders.find(row => row.id === folder)
  const available = Boolean(rawCatalog && validView &&
    !(view.kind === 'personal' && filteredFolder && !filteredFolder.project_id && view.folder !== folder) &&
    !((view.kind === 'source' || view.kind === 'project') && view.folder && filteredFolder?.project_id && view.folder !== folder) &&
    !(view.kind === 'project' && !view.folder && project && project !== view.project) &&
    (!source || catalog.spaces.some(row => row.id === source)) &&
    (!project || catalog.projects.some(row => row.id === project)) &&
    (!folder || filteredFolder) &&
    (!tag.trim() || NoteTag.safeParse(tag.trim().replace(/^#/, "")).success))
  useEffect(() => {
    usable.current = available
    if (available) return
    drag.current = null
    setManager(null)
    setFolderDialog(null)
    setRestoreDialog(null)
    setTrashDialog(null)
    creation.current?.abort()
  }, [available])
  // Restored tab labels also feed Compile notes. Resolve only titles through
  // the account list, in page-sized batches, until an editor owns the label.
  const pendingLabelsSnapshot = useRef(tabs)
  pendingLabelsSnapshot.current = tabs
  const pendingLabels = available && !localOnly ? tabs.filter(tab => tab.restored && !tab.unavailable && tab.id !== activeId)
    .map(tab => tab.id).join(',') : ''
  const refreshLabels = useCallback(async (signal: AbortSignal) => {
    if (!pendingLabels) return
    const ids = pendingLabels.split(',')
    const before = new Map(pendingLabelsSnapshot.current.filter(tab => tab.restored && ids.includes(tab.id)).map(tab => {
      const key = noteDraftKey(userId, tab.space_id, tab.id)
      return [key, readNoteDraft(key)?.editId]
    }))
    const labels = new Map<string, string>()
    try {
      for (let i = 0; i < ids.length; i += MY_NOTES_PAGE_SIZE) {
        const batch = ids.slice(i, i + MY_NOTES_PAGE_SIZE)
        const starred = batch.join(',')
        const page = await notesApi.mine(new URLSearchParams({ starred, lookup: 'all_states' }), signal)
        if (page.has_more !== false || !Array.isArray(page.items)) return
        for (const row of page.items) {
          if (typeof row.can_read_content !== 'boolean' || !batch.includes(row.id)) return
          if (row.can_read_content) labels.set(row.space_id + '/' + row.id, row.title)
        }
      }
    } catch { return }
    if (signal.aborted || !live.current || sessionEpoch() !== epoch.current) return
    for (const tab of pendingLabelsSnapshot.current) {
      const key = noteDraftKey(userId, tab.space_id, tab.id)
      if (tab.restored && before.has(key) && before.get(key) === readNoteDraft(key)?.editId && !labels.has(tab.space_id + '/' + tab.id))
        writeNoteDraft(key, null)
    }
    setTabs(previous => previous.flatMap(tab => {
      if (!tab.restored || !ids.includes(tab.id)) return [tab]
      const title = labels.get(tab.space_id + '/' + tab.id)
      return title === undefined ? [] : [{ ...tab, title }]
    }))
  }, [pendingLabels, userId])
  useEffect(() => {
    const controller = new AbortController()
    void refreshLabels(controller.signal)
    return () => controller.abort()
  }, [refreshLabels])
  usePeriodicRefresh(refreshLabels, 30_000, Boolean(pendingLabels))

  const params = new URLSearchParams()
  // The search is over all notes, whichever place is open; the archive and the trash are searched by themselves.
  const searching = Boolean(search.trim())
  if (view.kind === 'archive' || view.kind === 'trash') params.set('status', view.kind === 'archive' ? 'archived' : 'deleted')
  if (!searching) {
    if (view.kind === 'favorites') params.set('view', view.kind)
    if (isPlace(view)) for (const [name, value] of Object.entries(placeParams(view, subfolders))) params.set(name, value)
  } else if (focus) for (const [name, value] of Object.entries(placeParams(focus, true))) params.set(name, value)
  if (search.trim()) params.set('q', search.trim())
  if (tag.trim()) params.set('tag', tag.trim())
  if (source && catalog.spaces.length > 1) params.set('source', source)
  if (project) params.set('project', project)
  if (filteredFolder) params.set(filteredFolder.project_id ? 'folder' : 'personal_folder', filteredFolder.id)
  // Chosen as a filter, a Project or folder is meant with all in it.
  if ((project || filteredFolder) && (searching || !isPlace(view))) params.set('subfolders', 'true')
  if (byTitle) params.set('sort', 'title')
  const filters = params.toString()
  const currentProject = view.kind === 'project' ? catalog.projects.find(row => row.id === view.project) : undefined
  const resultView: NotesView = params.has('personal_folder') ? { kind: 'personal', folder: params.get('personal_folder')! } : searching ? { kind: 'all' } : view
  const viewFolder = view.kind === 'personal' || view.kind === 'project' ? catalog.folders.find(row => row.id === view.folder) : undefined
  const inboxName = sourceFolder && sourceFolder.id === catalog.inbox?.id && sourceFolder.name === 'Inbox' ? t('knowledge_ui.workbench.inbox') : undefined
  const scopeTitle = view.kind === 'source' ? inboxName ?? sourceFolder?.name ?? t('knowledge_ui.workbench.all')
    : view.kind === 'personal' ? viewFolder?.name ?? '' : view.kind === 'project' ? viewFolder?.name ?? currentProject?.name ?? ''
    : t('knowledge_ui.workbench.' + view.kind)
  const scope: NoteScope = isPlace(view) ? placeParams(view, subfolders) : view.kind === 'favorites' ? { favorites: 'true' } : {}
  const sourceTabs = tabs.filter(tab => !tab.unavailable && (!localOnly || (tab.space_id === localSpace && local?.rows.has(tab.id))))
  const hasLocalLock = Boolean(device?.locked && (forceLocal || activeSpaceId === localSpace))
  const moveOptions = folderDialog?.move ? catalog.folders.filter(folder => {
    if (folder.project_id) return false
    let current: MyNotesFolder | undefined = folder
    const seen = new Set<string>()
    while (current && !seen.has(current.id)) {
      if (current.id === folderDialog.folder?.id) return false
      seen.add(current.id)
      current = catalog.folders.find(item => item.id === current?.parent_id)
    }
    return true
  }) : []

  const readingView = view.kind === 'reading' && !localOnly
  // The notes about documents of every Space are in the Personal Space, so there the documents of all are listed. Opening
  // a note does not leave the list it was reached from; choosing another Space does.
  const [listedSource, setListedSource] = useState(source)
  if (listedSource !== source) {
    setListedSource(source)
    if (!activeId) setReadingDocument(null)
  }
  const readingSpace = readingDocument?.listedIn ?? (source === catalog.personal_space_id ? '' : source)
  const read = (document: ReadingDocument) => { setReadingDocument({ ...document, listedIn: readingSpace }); setBrowseLocation(null) }
  const showing = Boolean(activeId || readingDocument)
  const [importMarkdown, setImportMarkdown] = useState(false)
  const [selectExport, setSelectExport] = useState(false)
  const markdown = useNoteMarkdownExport()
  const exportFolder = view.kind === 'source' ? { id: view.folder, space_id: view.space } :
    (view.kind === 'personal' || view.kind === 'project') && view.folder ? catalog.folders.find(folder => folder.id === view.folder) : undefined

  const treePlace = view.kind === 'project' || view.kind === 'personal'
  const listShown = !inTree || searching || !treePlace && listAsked || Boolean(rawCatalog && !available)
  const counts = useNoteCounts(!localOnly && !forceLocal && Boolean(rawCatalog), catalog.inbox?.id, source || undefined, revision, focusScope)
  const noteShown = Boolean(activeId) && !mobileBrowse
  // One read tells the place, star and reach of the note in front, which its own detail does not hold.
  const localRow = activeId ? local?.rows.get(activeId)?.note : undefined
  useEffect(() => {
    if (!activeId || localOnly) return
    const controller = new AbortController()
    void notesApi.mine(new URLSearchParams({ starred: activeId, lookup: 'all_states' }), controller.signal).then(page => {
      if (!controller.signal.aborted) setOpenRow(page.items?.find(row => row.id === activeId) ?? null)
    }, () => { if (!controller.signal.aborted) setOpenRow(null) })
    return () => controller.abort()
  }, [activeId, localOnly, revision])
  useEffect(() => {
    setOutsideFocus(false)
    if (!activeId || !focus) return
    const controller = new AbortController()
    const lookup = new URLSearchParams({ ...placeParams(focus, true), starred: activeId, lookup: 'all_states' })
    void Promise.resolve(localOnly ? readLocal(lookup) : notesApi.mine(lookup, controller.signal)).then(page => {
      if (!controller.signal.aborted) setOutsideFocus(!page.items.some(row => row.id === activeId))
    }, () => { /* Nothing is said while it is not known. */ })
    return () => controller.abort()
  }, [activeId, focus, localOnly, readLocal, revision])
  const serverRow = openRow?.id === activeId ? openRow : null
  // The device's copy is ahead in all but who may read it, which it does not hold.
  const barRow: MyNoteRow | null = localRow ? { ...localRow, ...(serverRow && !localOnly && { visibility: serverRow.visibility, owner_user_id: serverRow.owner_user_id }) } : serverRow
  const barTitle = barRow?.title || tabs.find(tab => tab.id === activeId)?.title || ''
  const barProject = barRow?.project_id ? catalog.projects.find(row => row.id === barRow.project_id) : undefined
  const lifecycle = (note: MyNoteRow, action: LifecycleAction) => action === 'trash' ? setTrashDialog({ note }) : void updateStatus(note, action)
  const manageNote = (note: MyNoteRow) => setManager({ space: note.space_id, note })
  const placeFolder = folderOf(catalog, view)
  const path = folderPath(catalog, placeFolder, focus ? folderOf(catalog, focus)?.id : undefined)
  const above = path.at(-2)
  const below = childFolders(catalog, placeFolder)
  /** How the tree knows the place. */
  const placeKey = placeFolder?.id ?? (view.kind === 'project' ? view.project : '')
  const homeOf = activeId ? placeFolders(catalog).find(row => row.home_note_id === activeId) : undefined
  const homes = useFolderHomes({
    userId, catalog, view, current: () => live.current && sessionEpoch() === epoch.current,
    refresh: async () => { bump(); return refreshCatalog() }, enter: select, open, closeTab: id => setTabs(previous => previous.filter(tab => tab.id !== id)), create: folder => create(undefined, undefined, folder),
  })
  const canWriteHome = available && !hasLocalLock && !localOnly && !homes.busy
  const actions: PlaceActions = {
    writeHome: canWriteHome && !creating ? place => { if (!samePlace(view, place)) select(place); homes.write(place) } : undefined,
    openPlace: enter, focus: focusOn, change, editFolder, disabled: !available, manage: localOnly ? undefined : (space, folder) => setManager({ space, folder }),
    moveFolder: localOnly && engine ? folder => {
      setMoveParent(folder.parent_id ?? '')
      setFolderName(folder.name)
      setFolderDialog({ parent: folder.parent_id, folder, move: true, offline: true })
    } : undefined,
    removeFolder: localOnly && engine ? folder => {
      if (!window.confirm(t('knowledge_ui.workbench.confirmDelete') + ' ' + folder.name)) return
      void engine.enqueueFolder({ kind: 'delete', id: folder.id }, folderVersion(folder)).then(() => {
        select({ kind: 'all' }); device?.changed()
      }, () => toast.error(t('knowledge_ui.offline.unsaved')))
    } : undefined,
  }
  const crumbs = <NoteFolderPath path={path.slice(0, -1)} catalog={catalog} enter={folder => enter(placeOf(catalog, folder))} />
  const bar: NoteBar = {
    slot: barSlot,
    actions: barRow && <NoteBarActions note={barRow} changed={bump} star={barRow.status === 'active' || !barRow.status
      ? () => change({ kind: 'favorite', enabled: !barRow.favorite, note: { id: barRow.id, space_id: barRow.space_id } }) : undefined} />,
    menu: barRow && <NoteRowMenu note={barRow} catalog={catalog} change={change} manage={manageNote} lifecycle={lifecycle} local={localOnly} newSubnote={homes.newSubnote} />,
  }
  const focusFolder = focus ? folderOf(catalog, focus) : undefined
  const focusName = focusFolder ? placeName(catalog, focusFolder) : focus?.kind === 'project' ? catalog.projects.find(row => row.id === focus.project)?.name ?? '' : ''
  const toViews = (search: string) => navigate(rootPath + '?' + search)
  const canCreate = available && !hasLocalLock && Boolean(creationPlace().space) && !creating
  const createButton = <Button size="sm" className={cn('h-8 max-md:p-0', phoneCompact)} disabled={!canCreate} onClick={() => void create()}
    title={t('knowledge_ui.workbench.newHere', { name: !searching ? scopeTitle : focus ? focusName : t('knowledge_ui.workbench.all') })}>
    <Plus className="size-4" /><span className="max-md:sr-only">{t(creating ? 'knowledge_ui.desk.creating' : 'knowledge_ui.workbench.new')}</span>
  </Button>
  const pageMenu = <>
    {(listShown || insideViews) && isPlace(view) && below.length > 0 && <><DropdownMenuCheckboxItem checked={subfolders} onSelect={() => setSubfolders(value => !value)}>{t('knowledge_ui.workbench.includeSubfolders')}</DropdownMenuCheckboxItem><DropdownMenuSeparator /></>}
    {isPlace(view) && !(focus && samePlace(focus, view)) && <DropdownMenuItem onSelect={() => focusOn(view)}>{t('knowledge_ui.workbench.focus')}</DropdownMenuItem>}
    {!localOnly && <DropdownMenuItem disabled={!canCreate} onSelect={() => setTemplateDialog(true)}>{t('knowledge_ui.metadata.createTypedNote')}</DropdownMenuItem>}
    {!localOnly && <DropdownMenuItem onSelect={() => setImportMarkdown(true)}>{t(transferKey('import'))}</DropdownMenuItem>}
    {exportFolder && !localOnly && <DropdownMenuItem disabled={markdown.busy} onSelect={() => void markdown.download({ folder: { id: exportFolder.id, space_id: exportFolder.space_id } })}>
      {t(transferKey('exportFolder'))}
    </DropdownMenuItem>}
    {listShown && !insideViews && !readingView && !localOnly && <DropdownMenuItem onSelect={() => setSelectExport(value => !value)}>{t(transferKey(selectExport ? 'stopSelecting' : 'selectNotes'))}</DropdownMenuItem>}
    <DropdownMenuSeparator />
    {currentProject && <DropdownMenuItem onSelect={() => navigate(spacePath(currentProject.space_id, `/projects/${encodeURIComponent(currentProject.id)}/notes`))}>{t('knowledge_ui.workbench.openProject')}</DropdownMenuItem>}
    <DropdownMenuItem disabled={!available} onSelect={() => setGraph('global')}>{t('knowledge_ui.workbench.graph')}</DropdownMenuItem>
    {!localOnly && <DropdownMenuItem disabled={!available} onSelect={() => setManager({ space: source || catalog.personal_space_id || catalog.spaces[0]?.id || '' })}>{t('knowledge_ui.workbench.manageSources')}</DropdownMenuItem>}
    {device && <DropdownMenuItem onSelect={() => setDeviceOpen(true)}>{t('knowledge_ui.offline.settings')}</DropdownMenuItem>}
  </>
  const upLabel = phone && above ? t('knowledge_ui.workbench.upTo', { name: placeName(catalog, above) }) : t('knowledge_ui.workbench.toScopes')
  /** The way to the navigation from what stands in its place. */
  const leading = (folds: boolean) => <>
    <Button size="icon-sm" variant="ghost" className="-ms-1.5 @min-[1100px]:hidden" aria-label={upLabel} title={upLabel}
      onClick={() => { if (phone && above) enter(placeOf(catalog, above)); else setPane('nav') }}><ChevronLeft className="size-5" /></Button>
    {folds && folded && <Button size="icon-sm" variant="ghost" className="-ms-1.5 hidden @min-[1100px]:inline-flex" aria-label={t('knowledge_ui.workbench.unfold')} title={t('knowledge_ui.workbench.unfold')}
      onClick={() => fold(false)}><PanelLeftOpen className="size-4" /></Button>}
  </>
  const filtering = Boolean(tag.trim() || folder || project)
  const count = listed?.filters === filters ? listed : undefined
  const writing = folded && showing && !insideViews
  // The list may be away with the tree. Then the tree is all there is to choose from, unless something is open.
  const navFolded = folded && (listShown || showing || insideViews)
  const column = inTree && !insideViews ? listShown && pane === 'list' ? 'list' : 'nav' : pane
  // On a phone one of the three is shown: the places, what is in one, a note.
  const level = !insideViews && showing && !mobileBrowse ? 'note' : pane === 'nav' || (!pane && !insideViews) ? 'nav' : insideViews ? 'views' : 'list'
  const columnClass = 'min-h-0 w-full shrink-0 flex-col border-e border-border'

  const layoutLabel = treeLayout ? 'knowledge_ui.workbench.listLayout' : 'knowledge_ui.workbench.treeLayout'
  useNoteOpen(noteShown)
  return <div data-notes-workspace="" data-writing={noteShown ? 'true' : undefined} className="flex h-full min-h-0 flex-col">
    {localOnly && <LocalNotesStatus signIn={!device?.authenticated} />}
    <NotesDeviceControls personalSpace={onlineCatalog?.personal_space_id} open={deviceOpen} setOpen={setDeviceOpen} />
    {hasLocalLock ? <>
      <div className="flex shrink-0 items-center justify-between gap-2 px-4 py-3">
        {localOnly ? <h1 className="text-lg font-semibold">{t('knowledge_ui.desk.notes')}</h1> : <KnowledgeSectionMenu section="notes" compact />}
        <Button size="sm" variant="ghost" onClick={() => setDeviceOpen(true)}>{t('knowledge_ui.offline.settings')}</Button>
      </div>
      <NotesDeviceUnlock />
    </> : <>
    <div className="relative flex min-h-0 flex-1">
      <aside aria-label={t('knowledge_ui.workbench.navigation')} className={cn(columnClass, 'overflow-y-auto overscroll-contain bg-secondary md:w-56',
        level === 'nav' ? 'flex' : 'hidden', column === 'nav' && !writing ? 'md:flex' : 'md:hidden', navFolded ? '@min-[1100px]:hidden' : '@min-[1100px]:flex', inTree && 'md:w-72')}>
        {catalogError && <div role="alert" className="p-3 text-xs">
          {t('knowledge_ui.workbench.organizerFailed')} <Button size="sm" variant="ghost" onClick={() => void refreshCatalog()}>{t('knowledge_ui.mine.retry')}</Button>
        </div>}
        {rawCatalog && <NotesOrganizer catalog={organizer} view={view} select={select} dragNote={() => available ? drag.current : null}
          heading={<div className="flex items-center justify-between ps-2">
            {localOnly ? <h1 className="text-lg font-semibold">{t('knowledge_ui.desk.notes')}</h1> : <KnowledgeSectionMenu section="notes" compact />}
            <span className="flex max-md:hidden">
              <Button size="icon-sm" variant="ghost" aria-label={t(layoutLabel)} title={t(layoutLabel)} onClick={() => chooseLayout(!treeLayout)}>
                {treeLayout ? <Columns3 className="size-4" /> : <ListTree className="size-4" />}</Button>
              {(listShown || showing || insideViews) && <Button size="icon-sm" variant="ghost" aria-label={t('knowledge_ui.workbench.fold')} title={t('knowledge_ui.workbench.fold')}
                onClick={() => { fold(true); setPane('list') }}><PanelLeftClose className="size-4" /></Button>}
            </span>
          </div>}
          surface={surface} openSurface={localOnly ? undefined : next => { setPane('list'); toViews('surface=' + next) }} counts={counts}
          search={search} setSearch={value => {
            setSearch(value)
            if (value && insideViews) navigate(rootPath)
            // Narrow, the list does not take the place of the field that is being typed in.
            if (value && inTree && !listShown) setPane('nav')
            // A phone shows what is found only after the word: the list opens with the search kept in its place.
            if (value && readingView) setView({ kind: 'all' })
          }}
          tree={tree} keep={keepTree} listed={listShown}
          notes={inTree ? { activeId, revision: treeRevision, readLocal: localOnly ? readLocal : undefined, open: openInTree, change, manage: manageNote, lifecycle, newSubnote: homes.newSubnote,
            drag: note => { drag.current = note && { id: note.id, space_id: note.space_id } } } : undefined}
          toolbar={inTree && !listShown && !insideViews && <div className="mb-2 flex items-center gap-1">
            {!localOnly && <NoteModeSwitch mode="list" change={mode => toViews('surface=views&mode=' + mode)} />}
            <span className="flex-1" />
            {createButton}
            <DropdownMenu>
              <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" aria-label={t(transferKey('more'))} title={t(transferKey('more'))}><Ellipsis className="size-4" /></Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end">{pageMenu}</DropdownMenuContent>
            </DropdownMenu>
          </div>}
          actions={actions} phone={phone} focus={focus} exitFocus={() => focusOn(null)} reading={!localOnly} />}
        {searching && <Button className="mx-3 mb-3 h-8 @min-[1100px]:hidden" size="sm" onClick={() => { setPane('list'); if (activeId) setBrowseLocation(location.key) }}>{t('knowledge_ui.workbench.showResults')}</Button>}
      </aside>

      {insideViews && <div className={cn('min-w-0 flex-1', level === 'views' ? 'block' : 'hidden md:block')}>
        <NoteViews spaceId={source || undefined} spaces={catalog.spaces} scope={scope} within={focusScope} title={scopeTitle} path={crumbs} leading={leading(true)} menu={pageMenu} create={createButton}
          setScope={next => {
            setSubfolders(Boolean(next.subfolders))
            const owner = next.folder ? catalog.folders.find(row => row.id === next.folder) : undefined
            const from = next.folder ? [catalog.inbox, ...(catalog.source_folders ?? [])].find(row => row?.id === next.folder) : undefined
            const chosen: NotesView = next.project ? { kind: 'project', project: next.project } : owner?.project_id ? { kind: 'project', project: owner.project_id, folder: owner.id }
              : from ? { kind: 'source', space: from.space_id, folder: from.id }
              : next.personal_folder ? { kind: 'personal', folder: next.personal_folder } : { kind: next.favorites ? 'favorites' : 'all' }
            leaveFocusFor(chosen)
            setView(chosen)
            setListAsked(true)
          }} close={() => navigate(rootPath)} />
      </div>}

      {!insideViews && <aside aria-label={t('knowledge_ui.workbench.list')} className={cn(columnClass, 'relative bg-background md:w-72 @min-[1180px]:w-[336px]',
        level === 'list' ? 'flex' : 'hidden', column === 'nav' || writing || !listShown ? 'md:hidden' : 'md:flex', writing || !listShown ? '@min-[1100px]:hidden' : '@min-[1100px]:flex')}>
        <header className="shrink-0 space-y-2 px-4 pb-2 pt-3">
          <ScopeHeading leading={leading(!showing)} path={!searching && crumbs} title={searching ? t('knowledge_ui.workbench.found') : scopeTitle}
            detail={count && [t('knowledge_ui.workbench.count', { count: count.count + (count.more ? '+' : '') }), subfolders && isPlace(view) && below.length > 0 && !searching && t('knowledge_ui.workbench.withSubfolders')].filter(Boolean).join(' · ')}>
            {createButton}
          </ScopeHeading>
          <div className="flex items-center gap-1">
            {!localOnly && !searching && view.kind !== 'archive' && view.kind !== 'trash' && !readingView && <NoteModeSwitch mode="list" change={mode => toViews('surface=views&mode=' + mode)} />}
            <span className="flex-1" />
            {!readingView && <>
              <Popover>
                <PopoverTrigger asChild><Button size="icon-sm" variant="ghost" aria-label={t('knowledge_ui.workbench.filters')} title={t('knowledge_ui.workbench.filters')}
                  className={cn((filtering || source) && 'bg-accent text-accent-foreground')}><ListFilter className="size-4" /></Button></PopoverTrigger>
                <PopoverContent align="end" className="w-72 space-y-2">
                  {/* In focus the navigation already says where; what is left to choose is the tag. */}
                  {!focus && <><Select size="sm" className="w-full" value={source} disabled={localOnly} onChange={value => {
                    // The open note stays open when the list beside it still covers it.
                    if (activeId && activeSpaceId && (!value || value === activeSpaceId)) navigate({ pathname: location.pathname, search: location.search, hash: location.hash }, { state: { notesAllSpaces: !value } })
                    else navigate(spacePath(value || null, BASE))
                  }} ariaLabel={t('knowledge_ui.workbench.spaceFilter')}
                    options={[{ value: '', label: t('knowledge_ui.mine.all') }, ...catalog.spaces.map(row => ({ value: row.id, label: row.name }))]} />
                  <Select size="sm" className="w-full" value={project} onChange={setProject} ariaLabel={t('knowledge_ui.workbench.projectFilter')}
                    options={[{ value: '', label: t('knowledge_ui.workbench.allProjects') }, ...organizer.projects.map(row => ({ value: row.id, label: row.name }))]} />
                  <Select size="sm" className="w-full" value={folder} onChange={setFolder} ariaLabel={t('knowledge_ui.workbench.folderFilter')}
                    options={[{ value: '', label: t('knowledge_ui.workbench.allFolders') }, ...organizer.folders.map(row => ({ value: row.id, label: folderLabel(row.id, catalog) }))]} /></>}
                  <Input className="h-8" maxLength={101} value={tag} onChange={event => setTag(event.target.value)}
                    placeholder={t('knowledge_ui.workbench.tagFilter')} aria-label={t('knowledge_ui.workbench.tagFilter')} />
                  <div className="flex flex-wrap gap-1">
                    {filtering && <Button size="sm" variant="ghost" onClick={() => { setTag(''); setFolder(''); setProject('') }}>{t('knowledge_ui.workbench.clearFilters')}</Button>}
                    {!localOnly && <Button size="sm" variant="ghost" onClick={() => toViews('surface=views&mode=table')}>{t('knowledge_ui.workbench.byProperty')}</Button>}
                  </div>
                </PopoverContent>
              </Popover>
              <DropdownMenu>
                <DropdownMenuTrigger asChild><Button size="icon-sm" variant="ghost" aria-label={t('knowledge_ui.metadata.sort')} title={t('knowledge_ui.metadata.sort')}
                  className={cn(byTitle && 'bg-accent text-accent-foreground')}><ArrowDownUp className="size-4" /></Button></DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuCheckboxItem checked={!byTitle} onSelect={() => setByTitle(false)}>{t(resultView.kind === 'personal' ? 'knowledge_ui.workbench.folderOrder' : 'knowledge_ui.metadata.recent')}</DropdownMenuCheckboxItem>
                  <DropdownMenuCheckboxItem checked={byTitle} onSelect={() => setByTitle(true)}>{t('knowledge_ui.metadata.title')}</DropdownMenuCheckboxItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </>}
            <DropdownMenu>
              <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" aria-label={t(transferKey('more'))} title={t(transferKey('more'))}><Ellipsis className="size-4" /></Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end">{pageMenu}</DropdownMenuContent>
            </DropdownMenu>
          </div>
        </header>
        <section aria-label={t('knowledge_ui.workbench.results')} className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-4 max-md:pb-32">
          {!available ? rawCatalog && <div role="alert" className="p-3 text-sm">
            {t('knowledge_ui.workbench.filterUnavailable')}
            <Button size="sm" variant="ghost" onClick={() => void refreshCatalog()}>{t('knowledge_ui.mine.retry')}</Button>
          </div> : readingView ? <ReadingNotesList key={readingSpace} spaces={readingSpace ? catalog.spaces.filter(row => row.id === readingSpace) : catalog.spaces} selected={activeId ? null : readingDocument} known={readingDocument} openNote={activeId}
            select={document => { read(document); if (activeId) navigate(rootPath) }}
            selectNote={(document, note) => { read(document); open(note) }} />
            : <NotesWorkbenchResults key={filters} filters={filters} catalog={catalog} view={resultView} revision={revision}
            readLocal={localOnly ? readLocal : undefined} selectExport={selectExport && !localOnly} newSubnote={homes.newSubnote} empty={!searching && !filtering && !subfolders && below.length > 0 ? <p className={cn('p-4 text-sm text-muted-foreground', folded ? 'hidden' : 'hidden @min-[1100px]:block')}>
              {t('knowledge_ui.workbench.onlySubfolders', { count: below.length })}{' '}
              {tree[placeKey] === false && <button type="button" className="rounded-sm text-accent-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => keepTree({ ...tree, [placeKey]: true })}>{t('knowledge_ui.workbench.showInTree')}</button>}</p> : undefined} above={!searching && isPlace(view) && !(placeFolder && placeFolder.id === catalog.inbox?.id)
              ? <NoteFolderLevel key={writePlace(view)} phone={phone} beside={!folded} expanded={expandedLevels.current} place={view} folder={placeFolder} below={below} catalog={catalog} activeId={activeId} revision={revision} actions={actions} open={open}
                readLocal={localOnly ? readLocal : undefined} localCounts={localOnly ? readLocalCounts : undefined}
                write={canWriteHome && !creating ? () => homes.write(view) : undefined} /> : undefined} counted={(count, more) => setListed({ filters, count, more })}
            selectedId={activeId} open={open} change={change} drag={note => { drag.current = note && { id: note.id, space_id: note.space_id } }}
            manage={manageNote} lifecycle={lifecycle} />}
        </section>
      </aside>}

      <div className={cn('min-h-0 min-w-0 flex-1 flex-col', level === 'note' ? 'flex' : 'hidden', insideViews ? 'md:hidden' : 'md:flex')}>
        {sourceTabs.length > 1 && <div role="tablist" aria-label={t('knowledge_ui.workbench.tabs')}
          className="flex shrink-0 items-end overflow-x-auto bg-muted px-2 pt-2">
          {sourceTabs.map(tab => {
            const hidden = tab.space_id === localSpace && local?.hidden.has(tab.id)
            const label = hidden ? t('knowledge_ui.workbench.unavailable') : (tab.space_id === localSpace ? local?.rows.get(tab.id)?.note.title : undefined) || tab.title?.trim()
              || t(tab.unavailable ? 'knowledge_ui.workbench.unavailable' : 'knowledge_ui.mine.untitled')
            const source = catalog.spaces.find(row => row.id === tab.space_id)?.name
            return <DocumentTab key={tab.id} active={tab.id === activeId} label={label} title={source ? `${label} · ${source}` : label}
              closeLabel={t('knowledge_ui.workbench.closeTab', { title: label })} onSelect={() => {
                go(tab, tab.hash)
              }} onClose={() => {
                const idx = sourceTabs.findIndex(row => row.id === tab.id)
                const next = sourceTabs[idx + 1] ?? sourceTabs[idx - 1]
                setTabs(previous => previous.filter(row => row.id !== tab.id))
                if (tab.id === activeId) { if (next) go(next, next.hash); else navigate(rootPath) }
              }} />
          })}
        </div>}
        {activeId && <NoteBarFrame slot={setBarSlot} title={barTitle || t('knowledge_ui.mine.untitled')}
          scope={homeOf ? folderPath(catalog, homeOf).map(row => placeName(catalog, row)).join(' / ') : cameFrom.current ? scopeTitle : barProject?.name ?? scopeTitle}
          openScope={() => { if (homeOf) enter(placeOf(catalog, homeOf)); else if (cameFrom.current) backToList(); else if (barProject && !(view.kind === 'project' && view.project === barProject.id)) enter({ kind: 'project', project: barProject.id }); else navigate(rootPath) }}
          leading={<>
            <Button size="icon-sm" variant="ghost" className="md:hidden" aria-label={t('knowledge_ui.workbench.browse')} title={t('knowledge_ui.workbench.browse')} onClick={backToList}><ChevronLeft className="size-5" /></Button>
            <Button size="icon-sm" variant="ghost" className={cn('max-md:hidden', !folded && '@min-[1100px]:hidden')} aria-label={t(folded ? 'knowledge_ui.workbench.unfold' : 'knowledge_ui.workbench.fold')}
              title={t(folded ? 'knowledge_ui.workbench.unfold' : 'knowledge_ui.workbench.fold')} onClick={() => fold(!folded)}>
              {folded ? <PanelLeftOpen className="size-4" /> : <PanelLeftClose className="size-4" />}</Button>
          </>} />}
        {noteShown && focus && outsideFocus && <p role="status" className="flex shrink-0 flex-wrap items-center gap-x-2 border-b border-border bg-muted px-4 py-1.5 text-xs text-muted-foreground">
          {t('knowledge_ui.workbench.outsideFocus')}<Button size="sm" variant="ghost" className="h-7 max-md:h-[44px]" onClick={() => focusOn(null)}>{t('knowledge_ui.workbench.exitFocus')}</Button></p>}
        <div className="min-h-0 flex-1">
          {!activeId && readingDocument && <ReadingNoteDocumentView key={`${readingDocument.space_id}:${readingDocument.document_type}:${readingDocument.document_id}`} document={readingDocument} back={() => setReadingDocument(null)}
            noted={note => setReadingDocument(now => now && sameReading(now, readingDocument) ? { ...now, note } : now)} open={open} />}
          {!activeId && !readingDocument && !insideViews && (readingView ? <div className="grid h-full place-items-center px-6 text-sm text-muted-foreground">
            {t('knowledge_ui.reading_notes.prompt')}
          </div> : !phone && rawCatalog && <NotesHome source={source} revision={revision} readLocal={localOnly ? readLocal : undefined} open={open} disabled={!canCreate}
            create={() => void create()} template={localOnly ? undefined : () => setTemplateDialog(true)} importNotes={localOnly ? undefined : () => setImportMarkdown(true)} />)}
          {tabs.map(tab => {
            const active = tab.id === activeId && tab.space_id === activeSpaceId
            const localRow = engine && local && tab.space_id === localSpace ? local.rows.get(tab.id) : undefined
            const withLocalEditor = localRow && (localOnly || useOnlineEditor !== tab.id) && (active || tab.title)
            if (withLocalEditor) return <div key={`offline:${tab.space_id}/${tab.id}`} className="h-full" hidden={!active} inert={!active || mobileBrowse}>
              <OfflineNoteEditor bar={bar} row={localRow} rows={local!.rows} engine={engine!} active={active && !mobileBrowse} account={userId}
                hash={active ? location.hash : tab.hash} online={Boolean(device?.authenticated && device.online)}
                changed={device!.changed} openGraph={() => setGraph('local')}
                openOnline={() => setUseOnlineEditor(tab.id)} />
            </div>
            if (localOnly || tab.space_id === localSpace && local?.hidden.has(tab.id)) return active ? <p key={tab.id} role="status" className="p-4 text-sm">{t('knowledge_ui.offline.unavailable')}</p> : null
            if (tab.unavailable) return active ? <p key={tab.id} role="alert" className="p-4">Note not found.</p> : null
            return <div key={`${tab.space_id}/${tab.id}/${tab.reopen ?? 0}`} className="h-full" hidden={!active} inert={!active || mobileBrowse}>
              <WorkbenchEditor bar={localRow ? { ...bar, menu: <>
                <DropdownMenuItem onSelect={() => setUseOnlineEditor(undefined)}>{t('knowledge_ui.offline.localEditor')}</DropdownMenuItem>{bar.menu}</> } : bar} onGraph={() => setGraph('local')} tab={tab} active={active && !mobileBrowse} tabs={sourceTabs} onNoteResolved={onNoteResolved} onRestricted={onRestricted} onUnavailable={onUnavailable}
                routeHash={active ? location.hash : undefined} />
            </div>
          })}
        </div>
      </div>
    </div>

    {!localOnly && manager && available && <NotesSourceDialog target={manager} catalog={catalog} close={() => setManager(null)}
      select={select} open={open} refresh={async () => { await refreshCatalog(); bump() }} />}
    <Dialog open={Boolean(folderDialog)} onOpenChange={open => { if (!open && !dialogBusy) setFolderDialog(null) }}>
      <DialogContent>
        <DialogHeader><DialogTitle>{t(folderDialog?.move ? 'knowledge_ui.workbench.moveFolder' : folderDialog?.folder ? 'knowledge_ui.workbench.renameFolder' : 'knowledge_ui.workbench.newFolder')}</DialogTitle></DialogHeader>
        <form className="space-y-4" onSubmit={event => { event.preventDefault(); void saveFolder() }}>
          <DialogDescription>{t('knowledge_ui.workbench.folderDescription')}</DialogDescription>
          {folderDialog?.move ? <Select overlay value={moveParent} onChange={setMoveParent} ariaLabel={t('knowledge_ui.workbench.folderName')}
            options={[{ value: '', label: t('knowledge_ui.workbench.root') }, ...moveOptions.map(folder => ({ value: folder.id, label: folderLabel(folder.id, catalog) }))]} />
            : <Input aria-label={t('knowledge_ui.workbench.folderName')} maxLength={120} value={folderName} onChange={event => setFolderName(event.target.value)} />}
          <DialogFooter><Button disabled={dialogBusy || !folderName.trim()} type="submit">{t('knowledge_ui.workbench.save')}</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
    <Dialog open={Boolean(restoreDialog)} onOpenChange={open => { if (!open && !dialogBusy) setRestoreDialog(null) }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('knowledge_ui.workbench.restoreOriginal')}</DialogTitle>
          <DialogDescription>{t('knowledge_ui.workbench.restoreDescription')}</DialogDescription>
        </DialogHeader>
        <Select overlay value={restoreFolder} onChange={setRestoreFolder} ariaLabel={t('knowledge_ui.workbench.folderName')}
          options={[{ value: '', label: t('knowledge_ui.workbench.selectFolder') }, ...catalog.folders
            .filter(row => row.project_id === restoreDialog?.owningProjectId && row.space_id === restoreDialog?.note.space_id)
            .map(row => ({ value: row.id, label: folderLabel(row.id, catalog) }))]} />
        <DialogFooter>
          <Button variant="outline" disabled={dialogBusy} onClick={() => setRestoreDialog(null)}>{t('knowledge_ui.workbench.cancel')}</Button>
          <Button disabled={dialogBusy || !available || !catalog.folders.some(row => row.id === restoreFolder && row.project_id === restoreDialog?.owningProjectId && row.space_id === restoreDialog?.note.space_id)} onClick={() => {
            if (restoreDialog) void updateStatus(restoreDialog.note, 'restore', restoreFolder)
          }}>{t('knowledge_ui.workbench.restoreOriginal')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <Dialog open={Boolean(trashDialog)} onOpenChange={open => { if (!open && !dialogBusy) setTrashDialog(null) }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('knowledge_ui.workbench.trashOriginal')}</DialogTitle>
          <DialogDescription>{t('knowledge_ui.workbench.trashDescription', { title: trashDialog?.note.title, space: spaceLabel(trashDialog?.note.space_id) ?? trashDialog?.note.space_name })}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" disabled={dialogBusy} onClick={() => setTrashDialog(null)}>{t('knowledge_ui.workbench.cancel')}</Button>
          <Button variant="destructive" disabled={dialogBusy} onClick={() => { if (trashDialog) void updateStatus(trashDialog.note, 'trash') }}>
            {t('knowledge_ui.workbench.trashOriginal')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    </>}
    {homes.dialog}
    {importMarkdown && <NoteMarkdownImportDialog spaces={catalog.spaces}
      initialSpace={source || catalog.personal_space_id || undefined} initialFolder={exportFolder && exportFolder.space_id === (source || catalog.personal_space_id) ? exportFolder.id : undefined}
      close={() => setImportMarkdown(false)} onImported={() => { bump(); void refreshCatalog() }} />}
    {graph && rawCatalog && <PersonalNoteGraph catalog={catalog} root={graph === 'local' ? activeId : undefined}
      read={localOnly || (graph === 'local' && activeId && local?.rows.has(activeId)) ? readLocalGraph : undefined} close={() => setGraph(null)} />}
    {templateDialog && !localOnly && creationPlace().space && <NoteTemplateDialog spaceId={creationPlace().space!} busy={creating}
      close={() => setTemplateDialog(false)} create={(type, template) => void create(type, template)} />}
  </div>
}

function WorkbenchEditor({ bar, onGraph, tab, tabs, active, routeHash, onNoteResolved, onRestricted, onUnavailable }: {
  bar: NoteBar; onGraph: () => void; tab: Tab; tabs: Tab[]; active: boolean; routeHash?: string
  onRestricted: (id: string) => void
  onNoteResolved: (note: Note) => void; onUnavailable: (id: string) => void
}) {
  const resolveRelatedPath = useCallback((path: string) => spacePath(tab.space_id, path), [tab.space_id])
  // Session storage restores handles only. Keep a live editor once opened so
  // ProseMirror selection, pending saves and the scroll container survive.
  const [visited, setVisited] = useState(active)
  useEffect(() => { if (active) setVisited(true) }, [active])
  if (!active && !visited) return null
  return <NoteEditor bar={bar} onGraph={onGraph} noteId={tab.id} sourceSpaceId={tab.space_id} tabActive={active} routeHash={routeHash}
    resolveRelatedPath={resolveRelatedPath} onNoteResolved={onNoteResolved} onRestricted={onRestricted} onUnavailable={onUnavailable}
    openNotes={tabs.filter(other => other.space_id === tab.space_id && !other.unavailable).map(other => ({ id: other.id, title: other.title ?? '' }))} />
}
