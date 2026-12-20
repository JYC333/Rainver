import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom'
import { List, Plus, Search, Network } from 'lucide-react'
import { toast } from 'sonner'
import { MY_NOTES_PAGE_SIZE, MY_NOTES_STAR_LIMIT, type MyNoteRow, type MyNotesChange, type MyNotesFolder, type MyNotesOrganizer, type MyNoteTarget } from '@rainver/protocol'
import { ApiRequestError, notesApi, notesCollectionsApi } from '../../api/client'
import { NoteDock } from '../../components/editor/NoteDock'
import { emptyRichTextDocument, richTextSnapshotFromDocument } from '../../components/editor/document'
import { Button } from '../../components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { DocumentTab } from '../../components/ui/document-tab'
import { Input } from '../../components/ui/input'
import { Select } from '../../components/ui/select'
import { useSpace } from '../../contexts/SpaceContext'
import { subscribeNoteChanged, publishNoteChanged } from '../../core/noteEvents'
import { stripSpacePrefix } from '../../core/navigation'
import { useIPhonePwaViewport } from '../../core/useIPhonePwaViewport'
import { spacePath } from '../../core/spacePath'
import { usePeriodicRefresh } from '../../hooks/usePeriodicRefresh'
import { prepareAuthenticatedTranslations, useAppTranslation } from '../../i18n'
import { sessionEpoch } from '../../lib/sessionResidue'
import { cn, errMsg } from '../../lib/utils'
import type { Note } from '../../types/api'
import { BackgroundNoteChecks } from './BackgroundNoteChecks'
import KnowledgeSectionHeader from './KnowledgeSectionHeader'
import { PersonalNoteGraph } from './PersonalNoteGraph'
import NoteEditor from './NoteEditor'
import { noteDraftKey, readNoteDraft, writeNoteDraft } from './noteDraft'
import { NotesSourceDialog, type SourceTarget } from './NotesSourceDialog'
import { NotesOrganizer, type NotesView } from './NotesOrganizer'
import { NotesWorkbenchResults, folderLabel, type LifecycleAction } from './NotesWorkbenchResults'
import { activeNoteIdFromPath, readTabs, writeTabs } from './notesPageModel'
import { useNotesDevice } from './offline/NotesDeviceProvider'
import { isQuotaError, NotesStorageError, storageFailure } from './offline/storageFailure'
import { LocalNotesStatus, NotesDeviceControls, NotesDeviceUnlock } from './offline/NotesDeviceControls'
import { filterLocalNotes, loadLocalCatalog, localGraph, localNotesPage, type LocalCatalog } from './offline/localNotesView'
import { OfflineNoteEditor } from './offline/OfflineNoteEditor'
import type { Intent } from './offline/engine'

const BASE = '/knowledge/notes'
const EMPTY: MyNotesOrganizer = { personal_space_id: null, spaces: [], folders: [], projects: [] }
type Tab = MyNoteTarget & { restored?: boolean; title?: string; unavailable?: boolean; hash?: string; reopen?: number }
type FolderDialog = { parent: string | null; folder?: MyNotesFolder; move?: boolean; offline?: boolean }
const folderVersion = (folder?: MyNotesFolder) =>
  folder && 'updated_at' in folder && typeof folder.updated_at === 'string' ? folder.updated_at : undefined

type TrashDialog = { note: MyNoteRow }
const notePath = (tab: MyNoteTarget, hash = '') =>
  spacePath(tab.space_id, `${BASE}/${encodeURIComponent(tab.id)}${hash}`)

export function LegacyMyNotesRedirect() {
  const { preferredSpaceId, spacesLoading } = useSpace()
  const { search, hash } = useLocation()
  return spacesLoading ? null : <Navigate replace to={spacePath(preferredSpaceId, BASE + search + hash)} />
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
  const [search, setSearch] = useState('')
  const [tag, setTag] = useState('')
  const [source, setSource] = useState('')
  const [folder, setFolder] = useState('')
  const [project, setProject] = useState('')
  // Leave the previous editor inert until navigation actually commits.
  const [browseLocation, setBrowseLocation] = useState<string | null>(null)
  const [graph, setGraph] = useState<'global' | 'local' | null>(null)
  const mobileBrowse = browseLocation === location.key
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [revision, setRevision] = useState(0)
  const [creating, setCreating] = useState(false)
  const [dialogBusy, setDialogBusy] = useState(false)
  const [folderDialog, setFolderDialog] = useState<FolderDialog | null>(null)
  const [trashDialog, setTrashDialog] = useState<TrashDialog | null>(null)
  const [restoreDialog, setRestoreDialog] = useState<{ note: MyNoteRow; owningProjectId: string } | null>(null)
  const [restoreFolder, setRestoreFolder] = useState('')
  const [folderName, setFolderName] = useState('')
  const [moveParent, setMoveParent] = useState('')
  const listSequence = useRef(0)
  const creationKey = useRef<{ space: string; folder: string | null; key: string } | null>(null)
  const creation = useRef<AbortController | null>(null)
  const epoch = useRef(sessionEpoch())
  const usable = useRef(false)
  const commandQueue = useRef(Promise.resolve())
  const live = useRef(true)
  const rootPath = spacePath(preferredSpaceId, BASE)
  const catalog = rawCatalog ?? EMPTY
  const [manager, setManager] = useState<SourceTarget | null>(null)
  const [orderRevision, resetOrder] = useState(0)

  useEffect(() => {
    let current = true
    if (!engine || !localSpace) { setLocal(null); return }
    void loadLocalCatalog(engine, localSpace, t('knowledge_ui.offline.personal')).then(result => {
      if (current) setLocal(result)
    }, () => { if (current) setLocal(null) })
    return () => { current = false }
  }, [engine, localSpace, device?.runtime?.revision, t])
  const readLocal = useCallback((params: URLSearchParams) => localNotesPage(local?.rows ?? new Map(), params), [local])
  const readLocalGraph = useCallback(async (query: string) => localGraph(local?.rows ?? new Map(), new URLSearchParams(query)), [local])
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

  const bump = useCallback(() => setRevision(old => old + 1), [])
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
  usePeriodicRefresh(refreshCatalog, 30_000)
  useEffect(() => subscribeNoteChanged(bump), [bump])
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
            const siblings = filterLocalNotes(local!.rows, new URLSearchParams({ personal_folder: command.folder }))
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
        if (command.kind === 'reorder' || command.kind === 'remove' || command.kind === 'place') resetOrder(n => n + 1)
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
      ? previous.map(tab => tab.id === note.id ? { ...tab, title: title ?? tab.title, unavailable: false, reopen: (tab.reopen ?? 0) + Number(Boolean(tab.unavailable)) } : tab)
      : [...previous.filter(tab => tab.id !== note.id), { id: note.id, space_id: note.space_id, title }])
    navigate(notePath(note))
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

  async function create() {
    const space = catalog.personal_space_id
    if (!available || !space || creation.current) return
    const selected = params.get('personal_folder')
    if (creationKey.current?.space !== space || creationKey.current.folder !== selected) {
      creationKey.current = { space, folder: selected, key: crypto.randomUUID() }
    }
    const controller = new AbortController()
    creation.current = controller
    setCreating(true)
    try {
      if (engine && space === localSpace) {
        const id = crypto.randomUUID()
        await engine.enqueue(id, null, {
          kind: 'create', title: t('knowledge_ui.mine.untitled'),
          body: { type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: crypto.randomUUID() } }] },
        })
        if (selected) await queueLocal({ id, space_id: space }, { kind: 'place', folder: selected })
        if (controller.signal.aborted || !live.current || sessionEpoch() !== epoch.current) return
        device?.changed()
        open({ id, space_id: space })
        return
      }
      if (localOnly) return
      const note = await notesApi.createPrivate(space, {
        title: t('knowledge_ui.mine.untitled'),
        ...richTextSnapshotFromDocument(emptyRichTextDocument()),
      }, creationKey.current.key, controller.signal)
      if (controller.signal.aborted || !live.current || sessionEpoch() !== epoch.current) return
      if (note.space_id !== space) throw new Error('Unexpected Note source')
      creationKey.current = null
      bump()
      open(note)
      if (selected) change({ kind: 'place', folder: selected, note: { id: note.id, space_id: note.space_id } })
    } catch (error) {
      if (live.current && sessionEpoch() === epoch.current) toast.error(failureText(error))
    } finally {
      if (creation.current === controller) creation.current = null
      if (live.current) setCreating(false)
    }
  }

  function select(next: NotesView) {
    setView(next)
    setSearch('')
    setTag('')
    setSource('')
    setFolder('')
    setProject('')
  }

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
    (!tag.trim() || /^#?[\p{L}\p{N}_-]{1,64}$/u.test(tag.trim())))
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
  if (sourceFolder) params.set('folder', sourceFolder.id)
  if (view.kind === 'archive' || view.kind === 'trash') params.set('status', view.kind === 'archive' ? 'archived' : 'deleted')
  if (view.kind === 'recent' || view.kind === 'favorites') params.set('view', view.kind)
  if (view.kind === 'personal') params.set('personal_folder', view.folder)
  if (view.kind === 'project') {
    if (view.folder) params.set('folder', view.folder)
    else params.set('project', view.project)
  }
  if (search.trim()) params.set('q', search.trim())
  if (tag.trim()) params.set('tag', tag.trim())
  if (source) params.set('source', source)
  if (project) params.set('project', project)
  if (filteredFolder) params.set(filteredFolder.project_id ? 'folder' : 'personal_folder', filteredFolder.id)
  const filters = params.toString()
  const currentProject = view.kind === 'project' ? catalog.projects.find(row => row.id === view.project) : undefined
  const resultView: NotesView = params.has('personal_folder') ? { kind: 'personal', folder: params.get('personal_folder')! } : view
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

  return <div data-notes-workspace="" data-writing={activeId ? 'true' : undefined} className="flex h-full min-h-0 flex-col">
    {localOnly && <LocalNotesStatus signIn={!device?.authenticated} />}
    <div className="notes-heading shrink-0 px-3 pt-2 md:px-6 md:pt-4">
      <KnowledgeSectionHeader section="notes" description="" offline={localOnly} actions={<div className="flex shrink-0 gap-1 sm:gap-2">
        <NotesDeviceControls personalSpace={onlineCatalog?.personal_space_id} />
        {activeId && <Button size="sm" variant="outline" aria-label={t('knowledge_ui.workbench.browse')} className="md:hidden" aria-expanded={mobileBrowse}
          onClick={() => setBrowseLocation(mobileBrowse ? null : location.key)}><List className="size-4" /><span className="hidden sm:inline">{t('knowledge_ui.workbench.browse')}</span></Button>}
        <Button size="icon" variant="ghost" disabled={!available || hasLocalLock} aria-label={t('knowledge_ui.workbench.graph')}
          title={t('knowledge_ui.workbench.graph')} onClick={() => setGraph('global')}><Network className="size-4" /></Button>
        <Button size="sm" disabled={!available || hasLocalLock || !catalog.personal_space_id || creating} onClick={() => void create()}>
          <Plus className="size-4" />{t(creating ? 'knowledge_ui.desk.creating' : 'knowledge_ui.workbench.newNote')}
        </Button>
      </div>} />
    </div>
    {hasLocalLock ? <NotesDeviceUnlock /> : <>
    <div className="relative flex min-h-0 flex-1">
      <aside aria-label={t('knowledge_ui.workbench.navigation')} className={cn(
        'h-full min-h-0 w-full shrink-0 flex-col border-e border-border bg-card/40 md:w-72 lg:w-80',
        activeId && !mobileBrowse ? 'hidden md:flex' : 'flex',
      )}>
        <div className="max-h-[48%] shrink-0 overflow-y-auto overscroll-contain border-b border-border">
          {catalogError && <div role="alert" className="p-2 text-xs">
            {t('knowledge_ui.workbench.organizerFailed')} <Button size="sm" variant="ghost" onClick={() => void refreshCatalog()}>{t('knowledge_ui.mine.retry')}</Button>
          </div>}
          {rawCatalog && <NotesOrganizer catalog={catalog} view={view} select={select} dragNote={() => available ? drag.current : null}
            change={change} editFolder={editFolder} disabled={!available} manage={localOnly ? undefined : (space, folder) => setManager({ space, folder })}
            moveFolder={localOnly && engine ? folder => {
              setMoveParent(folder.parent_id ?? '')
              setFolderName(folder.name)
              setFolderDialog({ parent: folder.parent_id, folder, move: true, offline: true })
            } : undefined}
            removeFolder={localOnly && engine ? folder => {
              if (!window.confirm(t('knowledge_ui.workbench.confirmDelete') + ' ' + folder.name)) return
              void engine.enqueueFolder({ kind: 'delete', id: folder.id }, folderVersion(folder)).then(() => {
                select({ kind: 'all' }); device?.changed()
              }, () => toast.error(t('knowledge_ui.offline.unsaved')))
            } : undefined} />}
        </div>
        <div className="space-y-2 px-3 py-2">
          <div className="flex gap-1">
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input type="search" value={search} maxLength={200} onChange={event => setSearch(event.target.value)} className="h-8 ps-8"
                placeholder={t('knowledge_ui.mine.search')} aria-label={t('knowledge_ui.mine.search')} />
            </div>
            <Button variant="ghost" size="sm" aria-expanded={filtersOpen} onClick={() => setFiltersOpen(!filtersOpen)}>
              {t('knowledge_ui.workbench.filters')}
            </Button>
          </div>
          {filtersOpen && <div className="grid grid-cols-2 gap-1">
            <Select size="sm" className="min-w-0 w-full" value={source} onChange={setSource} ariaLabel={t('knowledge_ui.workbench.spaceFilter')}
              options={[{ value: '', label: t('knowledge_ui.mine.all') }, ...catalog.spaces.map(row => ({ value: row.id, label: row.name }))]} />
            <Select size="sm" className="min-w-0 w-full" value={project} onChange={setProject} ariaLabel={t('knowledge_ui.workbench.projectFilter')}
              options={[{ value: '', label: t('knowledge_ui.workbench.allProjects') }, ...catalog.projects.map(row => ({ value: row.id, label: row.name }))]} />
            <Select size="sm" className="min-w-0 w-full" value={folder} onChange={setFolder} ariaLabel={t('knowledge_ui.workbench.folderFilter')}
              options={[{ value: '', label: t('knowledge_ui.workbench.allFolders') }, ...catalog.folders.map(row => ({ value: row.id, label: folderLabel(row.id, catalog) }))]} />
            <Input className="h-8 min-w-0" maxLength={65} value={tag} onChange={event => setTag(event.target.value)}
              placeholder={t('knowledge_ui.workbench.tagFilter')} aria-label={t('knowledge_ui.workbench.tagFilter')} />
          </div>}
          {sourceFolder && <p className="truncate text-sm">{catalog.spaces.find(row => row.id === sourceFolder.space_id)?.name} · {sourceFolder.name}</p>}
          {currentProject && <Button variant="ghost" size="sm" className="h-auto px-0" asChild>
            <Link to={spacePath(currentProject.space_id, `/projects/${encodeURIComponent(currentProject.id)}/notes`)}>{t('knowledge_ui.workbench.openProject')}</Link>
          </Button>}
        </div>
        <section aria-label={t('knowledge_ui.workbench.results')} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {!available ? rawCatalog && <div role="alert" className="p-3 text-sm">
            {t('knowledge_ui.workbench.filterUnavailable')}
            <Button size="sm" variant="ghost" onClick={() => void refreshCatalog()}>{t('knowledge_ui.mine.retry')}</Button>
          </div> : <NotesWorkbenchResults key={JSON.stringify([filters, orderRevision])} filters={filters} catalog={catalog} view={resultView} revision={revision}
            readLocal={localOnly ? readLocal : undefined}
            selectedId={activeId} open={open} change={change} drag={note => { drag.current = note && { id: note.id, space_id: note.space_id } }}
            manage={note => setManager({ space: note.space_id, note })}
            lifecycle={(note, action) => action === 'trash' ? setTrashDialog({ note }) : void updateStatus(note, action)} />}
        </section>
      </aside>

      <div className={cn('min-h-0 min-w-0 flex-1 flex-col md:flex', activeId && !mobileBrowse ? 'flex' : 'hidden')}>
        {!!sourceTabs.length && <div role="tablist" aria-label={t('knowledge_ui.workbench.tabs')}
          className="flex shrink-0 items-end overflow-x-auto bg-muted px-2 pt-2">
          {sourceTabs.map(tab => {
            const hidden = tab.space_id === localSpace && local?.hidden.has(tab.id)
            const label = hidden ? t('knowledge_ui.workbench.unavailable') : (tab.space_id === localSpace ? local?.rows.get(tab.id)?.note.title : undefined) || tab.title?.trim()
              || t(tab.unavailable ? 'knowledge_ui.workbench.unavailable' : 'knowledge_ui.mine.untitled')
            const source = catalog.spaces.find(row => row.id === tab.space_id)?.name
            return <DocumentTab key={tab.id} active={tab.id === activeId} label={label} title={source ? `${label} · ${source}` : label}
              closeLabel={t('knowledge_ui.workbench.closeTab', { title: label })} onSelect={() => {
                navigate(notePath(tab, tab.hash))
              }} onClose={() => {
                const idx = sourceTabs.findIndex(row => row.id === tab.id)
                const next = sourceTabs[idx + 1] ?? sourceTabs[idx - 1]
                setTabs(previous => previous.filter(row => row.id !== tab.id))
                if (tab.id === activeId) navigate(next ? notePath(next, next.hash) : rootPath)
              }} />
          })}
        </div>}
        <div className="min-h-0 flex-1">
          {!activeId && <div className="grid h-full place-items-center px-6 text-sm text-muted-foreground">
            {t('knowledge_ui.workbench.openPrompt')}
          </div>}
          {tabs.map(tab => {
            const active = tab.id === activeId && tab.space_id === activeSpaceId
            const localRow = engine && local && tab.space_id === localSpace ? local.rows.get(tab.id) : undefined
            const withLocalEditor = localRow && (localOnly || useOnlineEditor !== tab.id) && (active || tab.title)
            if (withLocalEditor) return <div key={`offline:${tab.space_id}/${tab.id}`} className="h-full" hidden={!active} inert={!active || mobileBrowse}>
              <OfflineNoteEditor row={localRow} rows={local!.rows} engine={engine!} active={active && !mobileBrowse} account={userId}
                hash={active ? location.hash : tab.hash} online={Boolean(device?.authenticated && device.online)}
                changed={device!.changed} openGraph={() => setGraph('local')}
                openOnline={() => setUseOnlineEditor(tab.id)} />
            </div>
            if (localOnly || tab.space_id === localSpace && local?.hidden.has(tab.id)) return active ? <p key={tab.id} role="status" className="p-4 text-sm">{t('knowledge_ui.offline.unavailable')}</p> : null
            if (tab.unavailable) return active ? <p key={tab.id} role="alert" className="p-4">Note not found.</p> : null
            return <div key={`${tab.space_id}/${tab.id}/${tab.reopen ?? 0}`} className="h-full" hidden={!active} inert={!active || mobileBrowse}>
              {localRow && active && <Button size="sm" variant="ghost" onClick={() => setUseOnlineEditor(undefined)}>
                {t('knowledge_ui.offline.localEditor')}
              </Button>}
              <WorkbenchEditor onGraph={() => setGraph('local')} tab={tab} active={active && !mobileBrowse} tabs={sourceTabs} onNoteResolved={onNoteResolved} onRestricted={onRestricted} onUnavailable={onUnavailable}
                routeHash={active ? location.hash : undefined} />
            </div>
          })}
        </div>
      </div>
    </div>

    {graph && rawCatalog && <PersonalNoteGraph catalog={catalog} root={graph === 'local' ? activeId : undefined}
      read={localOnly || (graph === 'local' && activeId && local?.rows.has(activeId)) ? readLocalGraph : undefined} close={() => setGraph(null)} />}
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
          <DialogDescription>{t('knowledge_ui.workbench.trashDescription', { title: trashDialog?.note.title, space: trashDialog?.note.space_name })}</DialogDescription>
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
  </div>
}

function WorkbenchEditor({ onGraph, tab, tabs, active, routeHash, onNoteResolved, onRestricted, onUnavailable }: {
  onGraph: () => void; tab: Tab; tabs: Tab[]; active: boolean; routeHash?: string
  onRestricted: (id: string) => void
  onNoteResolved: (note: Note) => void; onUnavailable: (id: string) => void
}) {
  const resolveRelatedPath = useCallback((path: string) => spacePath(tab.space_id, path), [tab.space_id])
  // Session storage restores handles only. Keep a live editor once opened so
  // ProseMirror selection, pending saves and the scroll container survive.
  const [visited, setVisited] = useState(active)
  useEffect(() => { if (active) setVisited(true) }, [active])
  if (!active && !visited) return null
  return <NoteEditor onGraph={onGraph} noteId={tab.id} sourceSpaceId={tab.space_id} tabActive={active} routeHash={routeHash}
    resolveRelatedPath={resolveRelatedPath} onNoteResolved={onNoteResolved} onRestricted={onRestricted} onUnavailable={onUnavailable}
    openNotes={tabs.filter(other => other.space_id === tab.space_id && !other.unavailable).map(other => ({ id: other.id, title: other.title ?? '' }))} />
}
