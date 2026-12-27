import { phoneCompact } from '../../components/ui/phoneCompact'
import { useNoteDock } from '../../components/editor/NoteDock'
import { PanelRight, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { useProjectQuickAction } from '../projects/quickAction'
import { useSpaceNavigate as useNavigate } from '../../core/spaceNav'
import { stripSpacePrefix } from '../../core/navigation'
import { subscribeNoteChanged } from '../../core/noteEvents'
import { useNoteOpen } from '../../core/ShellFrame'
import { FolderPlus, Plus, Search } from 'lucide-react'
import { toast } from 'sonner'
import { ApiRequestError, notesApi, notesCollectionsApi, notesTreeApi } from '../../api/client'
import { useCurrentUserId } from '../../contexts/AuthContext'
import { useSpace } from '../../contexts/SpaceContext'
import { cn, errMsg } from '../../lib/utils'
import type { Note, NoteCollection, NoteSummary, NoteTreeEntry } from '../../types/api'
import { DocumentTab } from '../../components/ui/document-tab'
import { Button } from '../../components/ui/button'
import { Label } from '../../components/ui/label'
import { Input } from '../../components/ui/input'
import { Select } from '../../components/ui/select'
import { Pagination } from '../../components/ui/pagination'
import { Skeleton } from '../../components/ui/skeleton'
import { emptyRichTextDocument, richTextSnapshotFromDocument } from '../../components/editor'
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogFooter,
} from '../../components/ui/dialog'
import { NotesListPane } from './NotesListPane'
import NoteEditor from './NoteEditor'
import { CompactFolders, EMPTY_PROJECT_DOCS, EmptyProjectDocuments, ProjectDocumentsOverview, useDocumentNames, type FolderSelection } from './notes-tree/ProjectDocuments'
import NotesTree from './notes-tree/NotesTree'
import { NotesTreePane } from './NotesTreePane'
import {
  applyCollectionMoves,
  applyNoteMoves,
  collectionPath,
  hoistedCollectionIds,
  nextCollectionSortOrder,
  owningProjectOf,
  planCollectionMove,
  planNoteMove,
  removeCollection,
  upsertCollection,
  type CollectionMove,
  type NoteMove,
} from './notes-tree/model'
import { createOptimisticTreeMutationQueue } from './notes-tree/treeMutationQueue'
import {
  ROOT_PARENT,
  activeNoteIdFromPath,
  hideArchivedOrDeletedNotes,
  isNoteToNoteLink,
  readHoistRoot,
  readTabs,
  restoreStatus,
  writeHoistRoot,
  writeTabs,
  type NotesSurfaceScope,
} from './notesPageModel'
import { useAppTranslation } from '../../i18n'

const NOTES_PAGE_SIZE = 200

type CollectionDialogState =
  | { mode: 'create-root'; collection?: undefined }
  | { mode: 'create-child'; collection: NoteCollection }
  | { mode: 'rename'; collection: NoteCollection }
  | { mode: 'move'; collection: NoteCollection }
  | null

type NoteDeleteTarget = Pick<NoteSummary, 'id' | 'title'> & Partial<Omit<NoteSummary, 'id' | 'title'>>

interface LinkedDeleteDialogState {
  notes: NoteDeleteTarget[]
  relatedLinkCount: number
}

interface NotesPageProps {
  /** Where this surface lives — see {@link NotesSurfaceScope}. */
  scope: NotesSurfaceScope
}

/**
 * The notes surface: collection tree, open-note tabs, list, and editor. It is
 * mounted once per entry point with a different {@link NotesSurfaceScope}; the
 * page itself knows nothing about which route it is under.
 */
export default function NotesPage({ scope }: NotesPageProps) {
  const { t } = useAppTranslation()
  const navigate = useNavigate()
  const { activeSpaceId } = useSpace()
  const accountId = useCurrentUserId()
  const location = useLocation()
  const noteId = activeNoteIdFromPath(scope.basePath, stripSpacePrefix(location.pathname))

  const [collections, setCollections] = useState<NoteCollection[]>([])
  const [collectionsLoading, setCollectionsLoading] = useState(true)
  const [selection, setSelection] = useState<FolderSelection | null>(null)
  const emptyProjectDocs = selection === EMPTY_PROJECT_DOCS
  const selectedCollectionId = emptyProjectDocs ? null : selection

  const [notes, setNotes] = useState<(NoteTreeEntry & { excerpt?: string | null })[]>([])
  // Every note in the space, nested under its folder in the tree.
  const [allNotes, setAllNotes] = useState<NoteTreeEntry[]>([])
  const [collapsedCollections, setCollapsedCollections] = useState<Set<string>>(() => new Set())
  const [resolvedTitles, setResolvedTitles] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(true)
  const [query, setQuery] = useState('')
  const [mobileSearch, setMobileSearch] = useState(false)

  // The tree, the note query and the open tabs are all scoped to one folder's
  // subtree. It is a mode over the single tree, not a second page.
  //
  // A pinned root is the floor: the user may focus deeper inside it, and
  // leaving that focus returns here rather than to the whole Space.
  const pinnedRootId = scope.pinnedRootCollectionId ?? null
  const [focusRootId, setFocusRootId] = useState<string | null>(() => readHoistRoot(scope.tabsScopeKey))
  const hoistRootId = focusRootId ?? pinnedRootId
  // Tabs opened inside one hoist root do not follow the user into another.
  const tabsScopeKey = `${scope.tabsScopeKey}:${hoistRootId ?? 'all'}`

  const [openIds, setOpenIds] = useState<string[]>(() => readTabs(tabsScopeKey))
  const prevSpace = useRef(activeSpaceId)
  // Tabs belong to the scope, not to the page instance: switching space (whose
  // id is part of every scope key), moving between surfaces, or hoisting shows
  // that scope's own tab set. Adjusted during render rather than in an effect
  // so the tab-persisting effect below never writes the outgoing scope's ids
  // under the incoming scope's key.
  const prevTabsScopeKey = useRef(tabsScopeKey)
  if (prevTabsScopeKey.current !== tabsScopeKey) {
    prevTabsScopeKey.current = tabsScopeKey
    setOpenIds(readTabs(tabsScopeKey))
  }
  // A different surface (or a different space) has its own remembered hoist.
  const prevSurfaceKey = useRef(scope.tabsScopeKey)
  if (prevSurfaceKey.current !== scope.tabsScopeKey) {
    prevSurfaceKey.current = scope.tabsScopeKey
    setFocusRootId(readHoistRoot(scope.tabsScopeKey))
  }
  const [treeMutationQueue] = useState(() =>
    createOptimisticTreeMutationQueue(error => toast.error(errMsg(error))),
  )

  const [creating, setCreating] = useState(false)

  const [collectionDialog, setCollectionDialog] = useState<CollectionDialogState>(null)
  const [deleteDialog, setDeleteDialog] = useState<LinkedDeleteDialogState | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [shareDialog, setShareDialog] = useState<{ noteId: string; collectionId: string } | null>(null)
  /**
   * The server refused to take a note out of the last folder its own Project
   * can see it in (or its last folder altogether). The two things that help
   * are offered here as actions: move that entry somewhere the rule allows,
   * or delete the note itself.
   */
  const [entryDialog, setEntryDialog] = useState<{
    noteId: string
    noteTitle: string
    collectionId: string
    owningProjectId: string | null
    detail: string
  } | null>(null)
  const [entryDestinationId, setEntryDestinationId] = useState('')
  const [shareBusy, setShareBusy] = useState(false)
  const [collectionName, setCollectionName] = useState('')
  const [collectionParentId, setCollectionParentId] = useState(ROOT_PARENT)

  const visibleCollections = useMemo(() => collections.filter(c => !c.is_hidden), [collections])
  const collectionById = useMemo(() => new Map(collections.map(c => [c.id, c])), [collections])
  const visibleCollectionIds = useMemo(() => new Set(visibleCollections.map(c => c.id)), [visibleCollections])
  // The hoisted subtree, or null when the surface spans every collection. Null
  // and "the empty set" are different things here — the first means no filter,
  // the second means nothing matches — so the note query below reads it as such.
  const hoistedIds = useMemo(
    () => hoistedCollectionIds(visibleCollections, hoistRootId),
    [visibleCollections, hoistRootId],
  )
  const scopedCollections = useMemo(
    () => (hoistedIds ? visibleCollections.filter(c => hoistedIds.has(c.id)) : visibleCollections),
    [hoistedIds, visibleCollections],
  )
  const scopedCollectionById = useMemo(() => new Map(scopedCollections.map(c => [c.id, c])), [scopedCollections])
  const scopeCollectionIds = useMemo(() => (hoistedIds ? [...hoistedIds] : null), [hoistedIds])
  // A temporary folder focus narrows the list, but links can open any
  // visible Note in the pinned Project subtree.
  const projectCollectionIds = useMemo(
    () => hoistedCollectionIds(visibleCollections, pinnedRootId),
    [visibleCollections, pinnedRootId],
  )
  const inventoryCollectionIds = useMemo(
    () => projectCollectionIds ? [...projectCollectionIds] : scopeCollectionIds,
    [projectCollectionIds, scopeCollectionIds],
  )
  const projectNoteIds = useMemo(() => new Set(projectCollectionIds
    ? allNotes.filter(note => note.placements.some(placement => projectCollectionIds.has(placement.collection_id)))
      .map(note => encodeURIComponent(note.id))
    : []), [allNotes, projectCollectionIds])
  const resolveRelatedPath = useCallback((path: string) => {
    const match = /^\/knowledge\/notes\/([^/?#]+)([?#].*)?$/.exec(path)
    return match && projectNoteIds.has(match[1])
      ? `${scope.basePath}/${match[1]}${match[2] ?? ''}`
      : path
  }, [projectNoteIds, scope.basePath])
  // Until the collections have loaded the hoisted subtree is unknown, and an
  // unscoped fetch would briefly pull in notes this surface must not show.
  const scopeReady = !hoistRootId || !collectionsLoading
  const selectedCollection = selectedCollectionId ? scopedCollectionById.get(selectedCollectionId) ?? null : null
  const canCreateNote = !emptyProjectDocs && Boolean(activeSpaceId) && selectedCollection?.system_role !== 'archive'
  const searchQuery = query.trim()
  const listScope = JSON.stringify([activeSpaceId, scope.tabsScopeKey, hoistRootId, selectedCollectionId, searchQuery])
  const [position, setPosition] = useState({ scope: listScope, offset: 0 })
  const [listTotal, setListTotal] = useState<number | null>(null)
  const [listError, setListError] = useState<string | null>(null)
  const offset = position.scope === listScope ? position.offset : 0
  if (position.scope !== listScope) {
    setPosition({ scope: listScope, offset: 0 })
    setLoading(true)
  }
  const changeNotesPage = (nextOffset: number) => {
    setLoading(true)
    setPosition({ scope: listScope, offset: nextOffset })
  }

  const parentOptions = useMemo(() => {
    const excluded = collectionDialog?.mode === 'move'
      ? hoistedCollectionIds(collections, collectionDialog.collection.id)
      : null
    const projectIds = hoistedCollectionIds(visibleCollections, pinnedRootId)
    return [
      ...(pinnedRootId ? [] : [{ value: ROOT_PARENT, label: 'Root' }]),
      ...visibleCollections
        .filter(c => !excluded?.has(c.id) && (!projectIds || projectIds.has(c.id)))
        .map(c => ({ value: c.id, label: collectionPath(c, collectionById) })),
    ]
  }, [collectionById, collectionDialog, collections, pinnedRootId, visibleCollections])

  const loadCollections = useCallback(async (options: { silent?: boolean } = {}) => {
    if (!activeSpaceId) {
      setCollections([])
      setCollectionsLoading(false)
      return
    }
    if (!options.silent) setCollectionsLoading(true)
    try {
      const rows = await notesCollectionsApi.list()
      setCollections(rows)
    } catch (e) {
      toast.error(errMsg(e))
      if (!options.silent) setCollections([])
    } finally {
      if (!options.silent) setCollectionsLoading(false)
    }
  }, [activeSpaceId])

  /**
   * Without a query the centre list is one folder's contents, in the user's
   * manual order. With one it is a search over the whole surface — which is the
   * half of hoisting that matters: narrowing what is drawn while search still
   * spans every Project would be the wrong half. `collection_ids` carries
   * the hoisted subtree; absent, the search spans the Space.
   */
  // Every keystroke and folder change starts a new list request; only the
  // latest one may write the list, however the answers are ordered.
  const noteMoveEpoch = useRef(0)
  const notesRequestRef = useRef(0)
  const loadNotes = useCallback(async () => {
    const requestId = ++notesRequestRef.current
    const epoch = noteMoveEpoch.current
    const current = () => requestId === notesRequestRef.current && epoch === noteMoveEpoch.current
    setListError(null)
    const inScope = scopeCollectionIds === null || scopeCollectionIds.length > 0
    if (!activeSpaceId || !scopeReady || !inScope || (!searchQuery && !selectedCollectionId)) {
      setNotes([])
      setListTotal(null)
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const showingArchive = selectedCollection?.system_role === 'archive'
      const page = await notesApi.list({
        ...(searchQuery
          ? { q: searchQuery, ...(scopeCollectionIds ? { collection_ids: scopeCollectionIds } : {}) }
          : { collection_id: selectedCollectionId! }),
        status: showingArchive ? 'archived' : 'active',
        limit: NOTES_PAGE_SIZE,
        offset,
      })
      if (!current()) return
      setListTotal(page.total)
      setNotes(showingArchive ? page.items : hideArchivedOrDeletedNotes(page.items))
    } catch (e) {
      if (!current()) return
      setListError(errMsg(e))
      setListTotal(null)
      setNotes([])
    } finally {
      if (requestId === notesRequestRef.current) setLoading(false)
    }
  }, [activeSpaceId, listScope, offset, scopeCollectionIds, scopeReady, searchQuery, selectedCollection?.system_role, selectedCollectionId])

  const allNotesRequestRef = useRef(0)
  const inventoryReady = useRef(false)
  const pendingNoteMoves = useRef(0)
  const loadAllNotes = useCallback(async (reconciling = false) => {
    if (!reconciling && pendingNoteMoves.current) return
    const epoch = noteMoveEpoch.current
    inventoryReady.current = false
    const requestId = ++allNotesRequestRef.current
    const inScope = inventoryCollectionIds === null || inventoryCollectionIds.length > 0
    if (!activeSpaceId || !scopeReady || !inScope) {
      setAllNotes([])
      return
    }
    try {
      const collected = new Map<string, NoteTreeEntry>()
      let cursor: string | undefined
      do {
        const page = await notesTreeApi.entries(inventoryCollectionIds, cursor)
        if (requestId !== allNotesRequestRef.current || (!reconciling && epoch !== noteMoveEpoch.current)) return
        for (const note of page.items) collected.set(note.id, note)
        cursor = page.next_cursor ?? undefined
      } while (cursor)
      setAllNotes(hideArchivedOrDeletedNotes([...collected.values()]))
      inventoryReady.current = true
    } catch (error) {
      if (reconciling) toast.error(errMsg(error))
      // Tree nesting is best-effort; the center list surfaces hard load errors.
    }
  }, [activeSpaceId, inventoryCollectionIds, scopeReady])

  const latestNoteLoads = useRef<{ list: typeof loadNotes; tree: typeof loadAllNotes } | null>(null)
  useEffect(() => {
    latestNoteLoads.current = { list: loadNotes, tree: loadAllNotes }
    return () => { latestNoteLoads.current = null }
  }, [loadNotes, loadAllNotes])

  useEffect(() => { loadCollections() }, [loadCollections])
  useEffect(() => {
    void loadAllNotes()
    return () => { allNotesRequestRef.current += 1 }
  }, [loadAllNotes])

  // The selection follows the scope: hoisting into a folder whose subtree does
  // not contain the selected folder lands on the hoist root itself.
  useEffect(() => {
    if (!activeSpaceId || collectionsLoading || emptyProjectDocs) return
    if (selectedCollectionId && scopedCollectionById.has(selectedCollectionId)) return
    if (hoistRootId && scopedCollectionById.has(hoistRootId)) {
      setSelection(hoistRootId)
      return
    }
    const inbox = scopedCollections.find(c => c.system_role === 'inbox')
    setSelection(inbox?.id ?? scopedCollections[0]?.id ?? null)
  }, [activeSpaceId, collectionsLoading, emptyProjectDocs, hoistRootId, scopedCollectionById, scopedCollections, selectedCollectionId])

  // A hoist root can disappear underneath the user — someone deletes or hides
  // the folder. Falling back to the whole surface is the only honest answer;
  // staying hoisted to a folder that no longer exists shows nothing at all.
  useEffect(() => {
    if (!focusRootId || collectionsLoading) return
    if (visibleCollectionIds.has(focusRootId)) return
    setFocusRootId(null)
  }, [collectionsLoading, focusRootId, visibleCollectionIds])

  useEffect(() => { writeHoistRoot(scope.tabsScopeKey, focusRootId) }, [scope.tabsScopeKey, focusRootId])

  useEffect(() => {
    void loadNotes()
    return () => { notesRequestRef.current += 1 }
  }, [loadNotes])

  // A capture can create the note it writes into, so the list and the tree have
  // to hear about it too — the open editor refreshing itself is not enough when
  // the note is not in the list yet.
  useEffect(() => {
    let live = true
    const versions = new Map<string, number>()
    const unsubscribe = subscribeNoteChanged(({ noteId: changed }) => {
      if (!changed || !activeSpaceId || !scopeReady || inventoryCollectionIds?.length === 0) return
      void loadNotes()
      if (!inventoryReady.current) { void loadAllNotes(); return }
      const epoch = noteMoveEpoch.current
      const inventoryRequest = allNotesRequestRef.current
      const version = (versions.get(changed) ?? 0) + 1
      versions.set(changed, version)
      void notesTreeApi.entries(inventoryCollectionIds, undefined, changed).then(({ items }) => {
        if (!live || epoch !== noteMoveEpoch.current || inventoryRequest !== allNotesRequestRef.current || versions.get(changed) !== version || pendingNoteMoves.current) return
        const row = items.find(item => item.id === changed)
        setAllNotes(current => row ? [...current.filter(item => item.id !== changed), row] : current.filter(item => item.id !== changed))
      }).catch(() => { /* Keep the existing tree on transient failures. */ })
    })
    return () => { live = false; unsubscribe() }
  }, [activeSpaceId, inventoryCollectionIds, loadAllNotes, loadNotes, scopeReady])

  useEffect(() => {
    if (prevSpace.current !== activeSpaceId) {
      prevSpace.current = activeSpaceId
      setSelection(null)
    }
  }, [activeSpaceId])

  useEffect(() => {
    if (!noteId) return
    setOpenIds(prev => (prev.includes(noteId) ? prev : [...prev, noteId]))
  }, [noteId])

  // Written under the same per-hoist key they are read from above; a reload
  // or a trip in and out of a hoist reads this key back.
  useEffect(() => { writeTabs(tabsScopeKey, openIds) }, [tabsScopeKey, openIds])

  const onRestricted = useCallback((id: string) => {
    setResolvedTitles(prev => ({ ...prev, [id]: '' }))
    setNotes(prev => prev.filter(row => row.id !== id))
    setAllNotes(prev => prev.filter(row => row.id !== id))
  }, [])

  const onNoteResolved = useCallback((n: Note) => {
    setResolvedTitles(prev => (prev[n.id] === n.title ? prev : { ...prev, [n.id]: n.title }))
    if (n.status === 'archived' || n.status === 'deleted') {
      setNotes(prev => prev.filter(x => x.id !== n.id || (n.status === 'archived' && x.status === 'archived')))
      setAllNotes(prev => prev.filter(x => x.id !== n.id))
      return
    }
    const upsert = (prev: NoteTreeEntry[]) => {
      const idx = prev.findIndex(x => x.id === n.id)
      if (idx === -1) return [n, ...prev]
      const next = prev.slice()
      next[idx] = n
      return next
    }
    setNotes(prev => prev.map(note => note.id === n.id ? n : note))
    setAllNotes(upsert)
  }, [])

  const toggleCollection = useCallback((id: string) => {
    setCollapsedCollections(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  // A search spans folders, so a result has to say where it lives; without it
  // the list is a set of titles with no place in the tree. A note in several
  // folders names them all rather than picking one arbitrarily.
  const folderNamesFor = useCallback(
    (note: NoteTreeEntry) => note.placements
      .map(placement => collectionById.get(placement.collection_id)?.name)
      .filter((name): name is string => Boolean(name)),
    [collectionById],
  )

  const noteTitleById = useMemo(() => new Map([
    ...allNotes.map(note => [note.id, note.title] as const),
    ...notes.map(note => [note.id, note.title] as const),
    ...Object.entries(resolvedTitles),
  ]), [allNotes, notes, resolvedTitles])
  const titleFor = useCallback((id: string) => noteTitleById.get(id) ?? t('knowledge_ui.desk.untitled'), [noteTitleById, t])

  const syncSelectedCollection = useCallback((collectionId: string | null | undefined) => {
    if (!collectionId || !scopedCollectionById.has(collectionId)) return
    setSelection(prev => (prev === collectionId ? prev : collectionId))
  }, [scopedCollectionById])

  /** Enter or leave hoisting. Leaving the current note as well would be wrong —
   * the note is still readable; only what the tree and search cover changes.
   * On a pinned surface, leaving lands back on the pinned root. */
  const hoist = useCallback((collectionId: string | null) => {
    setFocusRootId(collectionId)
    setSelection(collectionId ?? pinnedRootId)
  }, [pinnedRootId])

  // A note may be in several folders; selecting one of them is only a hint for
  // the centre list, so the first placement the current scope can show wins.
  const syncSelectedCollectionForNote = useCallback((id: string) => {
    const note = allNotes.find(n => n.id === id) ?? notes.find(n => n.id === id)
    const inScope = note?.placements.find(placement => scopedCollectionById.has(placement.collection_id))
    syncSelectedCollection(inScope?.collection_id)
  }, [allNotes, notes, scopedCollectionById, syncSelectedCollection])

  const closeMobileSearch = useCallback(() => {
    setMobileSearch(false)
    setQuery('')
  }, [])

  const openNote = useCallback((id: string) => {
    if (mobileSearch) closeMobileSearch()
    syncSelectedCollectionForNote(id)
    navigate(`${scope.basePath}/${id}`)
  }, [closeMobileSearch, mobileSearch, navigate, scope.basePath, syncSelectedCollectionForNote])

  const selectCollection = useCallback((id: FolderSelection) => {
    if (id === EMPTY_PROJECT_DOCS) closeMobileSearch()
    setSelection(id)
    if (noteId) navigate(scope.basePath)
  }, [closeMobileSearch, navigate, noteId, scope.basePath])

  useEffect(() => {
    if (!noteId) return
    syncSelectedCollectionForNote(noteId)
  }, [noteId, syncSelectedCollectionForNote])

  function closeTab(id: string) {
    const idx = openIds.indexOf(id)
    const next = openIds.filter(x => x !== id)
    setOpenIds(next)
    if (id === noteId) {
      const fallback = next[idx] ?? next[idx - 1] ?? null
      navigate(fallback ? `${scope.basePath}/${fallback}` : scope.basePath)
    }
  }

  const resolveDeleteTargets = useCallback((targetNotes: Array<Pick<NoteSummary, 'id' | 'title'>>) => {
    const uniqueNotes = new Map<string, NoteDeleteTarget>()
    targetNotes.forEach(note => {
      const full = allNotes.find(n => n.id === note.id) ?? notes.find(n => n.id === note.id)
      uniqueNotes.set(note.id, {
        ...full,
        ...note,
        title: note.title || full?.title || t('knowledge_ui.desk.untitled'),
      })
    })
    return [...uniqueNotes.values()]
  }, [allNotes, notes])

  const countRelatedNoteLinks = useCallback(async (targetNotes: NoteDeleteTarget[]) => {
    const linkIds = new Set<string>()
    await Promise.all(targetNotes.map(async note => {
      const [links, backlinks] = await Promise.all([notesApi.links(note.id), notesApi.backlinks(note.id)])
      links.concat(backlinks).forEach(link => {
        if (isNoteToNoteLink(link)) linkIds.add(link.id)
      })
    }))
    return linkIds.size
  }, [])

  const removeNoteIdsFromView = useCallback((removedIds: Set<string>) => {
    setNotes(prev => prev.filter(n => !removedIds.has(n.id)))
    setAllNotes(prev => prev.filter(n => !removedIds.has(n.id)))
    setResolvedTitles(prev => {
      const next = { ...prev }
      removedIds.forEach(id => delete next[id])
      return next
    })

    const idx = noteId ? openIds.indexOf(noteId) : -1
    const nextOpenIds = openIds.filter(id => !removedIds.has(id))
    setOpenIds(nextOpenIds)
    if (noteId && removedIds.has(noteId)) {
      const fallback = nextOpenIds[idx] ?? nextOpenIds[idx - 1] ?? null
      navigate(fallback ? `${scope.basePath}/${fallback}` : scope.basePath)
    }
  }, [navigate, noteId, openIds, scope.basePath])

  const restoreDeletedNotes = useCallback(async (targetNotes: NoteDeleteTarget[]) => {
    try {
      await Promise.all(targetNotes.map(note => notesApi.update(note.id, { status: restoreStatus(note.status) })))
      const loads = latestNoteLoads.current
      if (loads) await Promise.all([loads.tree(), loads.list()])
      toast.success(targetNotes.length === 1 ? 'Note restored' : `${targetNotes.length} notes restored`)
    } catch (e) {
      toast.error(errMsg(e))
    }
  }, [])

  const softDeleteNotes = useCallback(async (targetNotes: NoteDeleteTarget[]) => {
    const uniqueNotes = [...new Map(targetNotes.map(note => [note.id, note])).values()]
    if (uniqueNotes.length === 0) return false

    // Each delete stands alone: the ones that went through leave the view
    // (with their Undo), the first failure is reported, and the view is
    // re-read either way so it matches what the server now holds.
    const outcomes = await Promise.allSettled(uniqueNotes.map(note => notesApi.delete(note.id)))
    const deletedNotes = uniqueNotes.filter((_note, index) => outcomes[index]!.status === 'fulfilled')
    const failure = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected')
    if (deletedNotes.length > 0) {
      removeNoteIdsFromView(new Set(deletedNotes.map(note => note.id)))
      toast.success(deletedNotes.length === 1 ? 'Note deleted' : `${deletedNotes.length} notes deleted`, {
        action: {
          label: 'Undo',
          onClick: () => { void restoreDeletedNotes(deletedNotes) },
        },
      })
    }
    if (failure) {
      toast.error(errMsg(failure.reason))
    }
    const loads = latestNoteLoads.current
    if (loads) await Promise.all([loads.list(), failure ? loads.tree() : undefined])
    return !failure
  }, [removeNoteIdsFromView, restoreDeletedNotes])

  const archiveNotes = useCallback(async (targetNotes: Array<Pick<NoteSummary, 'id' | 'title'>>) => {
    const uniqueNotes = resolveDeleteTargets(targetNotes)
    if (uniqueNotes.length === 0) return

    const outcomes = await Promise.allSettled(uniqueNotes.map(note => notesApi.update(note.id, { status: 'archived' })))
    const archivedNotes = uniqueNotes.filter((_note, index) => outcomes[index]!.status === 'fulfilled')
    const failure = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected')
    if (archivedNotes.length > 0) {
      removeNoteIdsFromView(new Set(archivedNotes.map(note => note.id)))
      toast.success(archivedNotes.length === 1 ? 'Note archived' : `${archivedNotes.length} notes archived`)
    }
    if (failure) toast.error(errMsg(failure.reason))
    const loads = latestNoteLoads.current
    if (loads) await Promise.all([loads.tree(), loads.list()])
  }, [removeNoteIdsFromView, resolveDeleteTargets])

  const deleteNotes = useCallback(async (targetNotes: Array<Pick<NoteSummary, 'id' | 'title'>>) => {
    const uniqueNotes = resolveDeleteTargets(targetNotes)
    if (uniqueNotes.length === 0) return

    try {
      const relatedLinkCount = await countRelatedNoteLinks(uniqueNotes)
      if (relatedLinkCount > 0) {
        setDeleteDialog({ notes: uniqueNotes, relatedLinkCount })
        return
      }
    } catch (e) {
      toast.error(errMsg(e))
      return
    }

    await softDeleteNotes(uniqueNotes)
  }, [countRelatedNoteLinks, resolveDeleteTargets, softDeleteNotes])

  const confirmLinkedDelete = useCallback(async () => {
    if (!deleteDialog) return
    setDeleteBusy(true)
    try {
      const deleted = await softDeleteNotes(deleteDialog.notes)
      if (deleted) setDeleteDialog(null)
    } finally {
      setDeleteBusy(false)
    }
  }, [deleteDialog, softDeleteNotes])

  const deleteNote = useCallback((note: Pick<NoteSummary, 'id' | 'title'>) => {
    deleteNotes([note])
  }, [deleteNotes])

  const archiveNote = useCallback((note: Pick<NoteSummary, 'id' | 'title'>) => {
    archiveNotes([note])
  }, [archiveNotes])

  async function createNote() {
    if (!canCreateNote) return
    setCreating(true)
    try {
      const content = emptyRichTextDocument()
      const targetCollection = selectedCollection
      const note = await notesApi.create({
        title: t('knowledge_ui.desk.untitled'),
        ...richTextSnapshotFromDocument(content),
        status: 'active',
        ...(targetCollection ? { collection_id: targetCollection.id } : {}),
      })
      onNoteResolved(note)
      void latestNoteLoads.current?.list()
      toast.success(t('knowledge_ui.desk.created'))
      openNote(note.id)
    } catch (e) {
      toast.error(errMsg(e))
    } finally {
      setCreating(false)
    }
  }

  // Sent here by the Project overview's "Write a note", once the folder it goes into is known.
  const askedToCreate = useProjectQuickAction('note')
  const askedOnce = useRef(false)
  useEffect(() => {
    if (!askedToCreate || askedOnce.current || !selectedCollection || !canCreateNote) return
    askedOnce.current = true
    void createNote()
  }, [askedToCreate, selectedCollection, canCreateNote]) // eslint-disable-line react-hooks/exhaustive-deps

  function openCreateChild(collection: NoteCollection) {
    setCollectionDialog({ mode: 'create-child', collection })
    setCollectionName('')
    setCollectionParentId(collection.id)
  }

  /** "New folder" while hoisted means new folder *here*: a folder created at
   * the top level would land outside the subtree the user is looking at. */
  function openCreateRoot() {
    const hoistRoot = hoistRootId ? scopedCollectionById.get(hoistRootId) : null
    if (hoistRootId) {
      if (hoistRoot) openCreateChild(hoistRoot)
      return
    }
    setCollectionDialog({ mode: 'create-root' })
    setCollectionName('')
    setCollectionParentId(ROOT_PARENT)
  }

  function openRename(collection: NoteCollection) {
    setCollectionDialog({ mode: 'rename', collection })
    setCollectionName(collection.name)
    setCollectionParentId(collection.parent_id ?? ROOT_PARENT)
  }

  function openMove(collection: NoteCollection) {
    setCollectionDialog({ mode: 'move', collection })
    setCollectionName(collection.name)
    setCollectionParentId(collection.parent_id ?? ROOT_PARENT)
  }

  function enqueueCollectionReorder(
    updates: CollectionMove[],
    afterSuccess?: () => void,
  ) {
    treeMutationQueue.enqueue({
      key: 'collections',
      apply: () => setCollections(current => applyCollectionMoves(current, updates)),
      persist: async () => {
        await notesTreeApi.reorder({
          kind: 'collections',
          updates: updates.map(update => ({
            id: update.id,
            parent_id: update.parentId,
            sort_order: update.sortOrder,
          })),
        })
      },
      reconcile: async () => { await loadCollections({ silent: true }) },
      afterSuccess,
    })
  }

  function submitCollectionDialog() {
    if (!collectionDialog) return
    if ((collectionDialog.mode === 'move' || collectionDialog.mode === 'create-child')
      && !parentOptions.some(option => option.value === collectionParentId)) return
    if (collectionDialog.mode !== 'move' && !collectionName.trim()) {
      toast.error('Folder name is required')
      return
    }
    const parent_id = collectionParentId === ROOT_PARENT ? null : collectionParentId
    if (collectionDialog.mode === 'create-root' || collectionDialog.mode === 'create-child') {
      if (!activeSpaceId) return
      const id = crypto.randomUUID()
      const now = new Date().toISOString()
      const optimisticCollection: NoteCollection = {
        id,
        space_id: activeSpaceId,
        parent_id,
        name: collectionName.trim(),
        system_role: 'normal',
        sort_order: nextCollectionSortOrder(collections, parent_id),
        is_system: false,
        is_hidden: false,
        created_at: now,
        updated_at: now,
      }
      treeMutationQueue.enqueue({
        key: 'collections',
        apply: () => setCollections(current => upsertCollection(current, optimisticCollection)),
        persist: async () => {
          await notesCollectionsApi.create({
            id,
            name: optimisticCollection.name,
            parent_id,
            sort_order: optimisticCollection.sort_order,
          })
        },
        reconcile: async () => { await loadCollections({ silent: true }) },
        afterSuccess: () => {
          toast.success('Folder created')
        },
      })
    } else if (collectionDialog.mode === 'rename') {
      const collection = collectionDialog.collection
      const name = collectionName.trim()
      treeMutationQueue.enqueue({
        key: 'collections',
        apply: () => setCollections(current => current.map(item => (
          item.id === collection.id ? { ...item, name } : item
        ))),
        persist: async () => {
          await notesCollectionsApi.update(collection.id, { name })
        },
        reconcile: async () => { await loadCollections({ silent: true }) },
        afterSuccess: () => {
          toast.success('Folder renamed')
        },
      })
    } else {
      const updates = planCollectionMove(
        collectionDialog.collection.id,
        parent_id,
        null,
        collections,
      )
      if (updates.length > 0) {
        enqueueCollectionReorder(updates, () => toast.success('Folder moved'))
      }
    }
    setCollectionDialog(null)
  }

  function hideCollection(collection: NoteCollection) {
    treeMutationQueue.enqueue({
      key: 'collections',
      apply: () => setCollections(current => current.map(item => (
        item.id === collection.id ? { ...item, is_hidden: true } : item
      ))),
      persist: async () => {
        await notesCollectionsApi.update(collection.id, { is_hidden: true })
      },
      reconcile: async () => { await loadCollections({ silent: true }) },
      afterSuccess: () => toast.success('Folder hidden'),
    })
    if (selectedCollectionId === collection.id) setSelection(null)
  }

  function deleteCollection(collection: NoteCollection) {
    treeMutationQueue.enqueue({
      key: 'collections',
      apply: () => setCollections(current => removeCollection(current, collection.id)),
      persist: async () => { await notesCollectionsApi.delete(collection.id) },
      reconcile: async () => { await loadCollections({ silent: true }) },
      afterSuccess: () => toast.success('Folder deleted'),
    })
    if (selectedCollectionId === collection.id) setSelection(null)
  }

  function dropCollections(updates: CollectionMove[]) {
    enqueueCollectionReorder(updates)
  }

  /**
   * The additive drop: the note gains a folder and keeps the ones it is
   * in. Not run through the optimistic queue — unlike a reorder there is no
   * local answer for the new placement's sort order, and the server's reply is
   * the note with its placements already correct.
   */
  const placeNote = useCallback(async (targetNoteId: string, collectionId: string, shareWithProject = false) => {
    try {
      const updated = await notesApi.addPlacement(targetNoteId, collectionId, shareWithProject)
      onNoteResolved(updated)
      void latestNoteLoads.current?.list()
      toast.success(`Also placed in ${collectionById.get(collectionId)?.name ?? 'that folder'}`)
    } catch (e) {
      // Dropping a note into another Project's folder is a permission change,
      // so it is a question rather than an error: the server refuses and
      // names the case, and the user confirms it in words before it happens.
      if (e instanceof ApiRequestError && e.code === 'note_cross_project_share_required') {
        setShareDialog({ noteId: targetNoteId, collectionId })
        return
      }
      toast.error(errMsg(e))
    }
  }, [collectionById, onNoteResolved])

  const confirmCrossProjectShare = useCallback(async () => {
    if (!shareDialog) return
    setShareBusy(true)
    try {
      await placeNote(shareDialog.noteId, shareDialog.collectionId, true)
      setShareDialog(null)
    } finally {
      setShareBusy(false)
    }
  }, [placeNote, shareDialog])

  /** Taking a note out of one folder. The server refuses the last entry its
   * owning Project has — and names the two actions that do help, which the
   * entry dialog then offers. */
  const removePlacement = useCallback(async (targetNoteId: string, collectionId: string) => {
    try {
      const updated = await notesApi.removePlacement(targetNoteId, collectionId)
      onNoteResolved(updated)
      void latestNoteLoads.current?.list()
      toast.success(`Removed from ${collectionById.get(collectionId)?.name ?? 'that folder'}`)
    } catch (e) {
      if (e instanceof ApiRequestError && e.code === 'note_owning_entry_required') {
        const payload = e.payload ?? {}
        setEntryDestinationId('')
        setEntryDialog({
          noteId: targetNoteId,
          noteTitle: typeof payload.note_title === 'string' ? payload.note_title : '',
          collectionId,
          owningProjectId: typeof payload.owning_project_id === 'string' ? payload.owning_project_id : null,
          detail: e.message,
        })
        return
      }
      toast.error(errMsg(e))
    }
  }, [collectionById, onNoteResolved])

  /** Folders the refused entry may move to: inside the owning Project's
   * subtree when the note has one, anywhere otherwise — never the folder it
   * is leaving, and never Archive. */
  const entryDestinationOptions = useMemo(() => {
    if (!entryDialog) return []
    return visibleCollections
      .filter(c => c.id !== entryDialog.collectionId && c.system_role !== 'archive')
      .filter(c => entryDialog.owningProjectId === null || owningProjectOf(c.id, collectionById) === entryDialog.owningProjectId)
      .map(c => ({ value: c.id, label: collectionPath(c, collectionById) }))
  }, [collectionById, entryDialog, visibleCollections])

  function dropNotes(updates: NoteMove[]) {
    noteMoveEpoch.current += 1
    pendingNoteMoves.current += 1
    const movedIds = new Set(updates.map(update => update.noteId))
    const incoming = allNotes.filter(note => movedIds.has(note.id))
    treeMutationQueue.enqueue({
      key: 'notes',
      apply: () => {
        setAllNotes(current => applyNoteMoves(current, updates))
        if (!searchQuery && selectedCollectionId) {
          setNotes(current => {
            const listedIds = new Set(current.map(note => note.id))
            return applyNoteMoves([...current, ...incoming.filter(note => !listedIds.has(note.id))], updates)
              .filter(note => note.placements.some(placement => placement.collection_id === selectedCollectionId)
                && (selectedCollection?.system_role === 'archive' ? note.status === 'archived' : note.status === 'active'))
          })
        }
      },
      persist: async () => {
        await notesTreeApi.reorder({
          kind: 'notes',
          updates: updates.map(update => ({
            note_id: update.noteId,
            from_collection_id: update.fromCollectionId,
            collection_id: update.collectionId,
            sort_order: update.sortOrder,
          })),
        })
      },
      reconcile: async () => {
        const loads = latestNoteLoads.current
        if (loads) await Promise.all([loads.list(), loads.tree(true)])
      },
    })
    void treeMutationQueue.whenIdle().then(() => {
      pendingNoteMoves.current -= 1
      const loads = latestNoteLoads.current
      if (pendingNoteMoves.current === 0 && loads) void Promise.all([loads.list(), loads.tree()])
    })
  }

  const onNotesChanged = () => { void Promise.all([loadCollections({ silent: true }), loadNotes(), loadAllNotes()]) }
  const aside = scope.renderAside?.({ noteTitleById, onNotesChanged })

  const listPane = (
    <div data-launcher-clearance="" className="h-full overflow-y-auto">
      {!searchQuery && <ProjectDocumentsOverview folder={selectedCollection} />}
      {!loading && listError !== null ? (
        <div role="alert" className="space-y-2 p-6 text-sm text-destructive">
          <p>{listError}</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => void loadNotes()}>{t('pagination.retry')}</Button>
            {offset > 0 && (
              <Button size="sm" variant="outline" onClick={() => changeNotesPage(offset - NOTES_PAGE_SIZE)}>
                {t('core_ui.pagination.previous')}
              </Button>
            )}
          </div>
        </div>
      ) : <NotesListPane
        loading={loading || collectionsLoading}
        hasSpace={Boolean(activeSpaceId)}
        hasCollections={Boolean(searchQuery) || scopedCollections.length > 0}
        collection={selectedCollection}
        notes={notes}
        searching={Boolean(searchQuery)}
        creating={creating}
        canCreateNote={canCreateNote}
        onOpen={openNote}
        onNew={createNote}
        titleFor={titleFor}
        folderNamesFor={folderNamesFor}
      />}
      {!loading && !collectionsLoading && listTotal !== null && (
        <Pagination className="px-6 py-2" total={listTotal} limit={NOTES_PAGE_SIZE} offset={offset} onChange={changeNotesPage} />
      )}
    </div>
  )

  const dock = useNoteDock()
  const assistant = dock?.panel === 'assistant'
  const headerActions = (
    <div className="flex flex-wrap items-center gap-2">
      <Button size="icon" variant="outline" className="max-md:size-[44px] md:hidden"
        aria-label={t('knowledge_ui.notes_edit.search')} aria-expanded={mobileSearch}
        onClick={() => mobileSearch ? closeMobileSearch() : setMobileSearch(true)}>
        <Search className="size-4" />
      </Button>
      <div className="relative hidden md:block">
        <Search className="size-4 absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={query}
          onChange={e => setQuery(e.target.value)}
          aria-label={t('knowledge_ui.notes_edit.search')}
          placeholder={t('knowledge_ui.notes_edit.search')}
          className="h-8 w-44 pl-8"
        />
      </div>
      {aside && <Button size="icon" variant="ghost" className="max-md:size-[44px]" aria-label={t('knowledge_ui.desk.assistant')}
        title={t('knowledge_ui.desk.assistant')} aria-pressed={assistant}
        onClick={() => dock?.show(assistant ? null : 'assistant')}><PanelRight className="size-4" /></Button>}
      <Button size="sm" variant="outline" className={phoneCompact} onClick={openCreateRoot} disabled={!activeSpaceId}>
        <FolderPlus className="size-4 mr-1" /> {t('knowledge_ui.desk.folder')}
      </Button>
      <Button size="sm" className={phoneCompact} onClick={createNote} disabled={!canCreateNote || creating}>
        <Plus className="size-4 mr-1" /> {t(creating ? 'knowledge_ui.desk.creating' : 'knowledge_ui.desk.create')}
      </Button>
    </div>
  )

  useNoteOpen(Boolean(noteId))
  const workspace = (
    <div data-notes-workspace="" data-writing={noteId ? "true" : undefined} className="flex flex-col h-full min-h-0">
      <div className="notes-heading px-3 pt-2 md:px-6 md:pt-4 shrink-0">
        {scope.renderHeader(headerActions)}
      </div>

      <div className="notes-columns relative flex-1 min-h-0 flex">
        <NotesTreePane hidden={Boolean(noteId && searchQuery)}>
          {collectionsLoading ? (
            <div className="p-2 space-y-2">
              <Skeleton className="h-7 w-full" />
              <Skeleton className="h-7 w-4/5" />
            </div>
          ) : visibleCollections.length === 0 ? (
            <div className="p-3 text-xs text-muted-foreground">
              No folders.
            </div>
          ) : (
            // Tree-specific UI and interactions live in notes-tree; this page
            // only coordinates data loading, navigation, tabs, and mutations.
            <NotesTree
              collections={visibleCollections}
              notes={allNotes}
              selectedCollectionId={selection}
              activeNoteId={noteId}
              collapsedCollectionIds={collapsedCollections}
              onToggleCollection={toggleCollection}
              onSelectCollection={selectCollection}
              onSelectNoteCollection={syncSelectedCollection}
              onOpenNote={openNote}
              onArchiveNote={archiveNote}
              onArchiveNotes={archiveNotes}
              onDeleteNote={deleteNote}
              onDeleteNotes={deleteNotes}
              resolveNoteTitle={titleFor}
              onCreateChild={openCreateChild}
              onRename={openRename}
              onMove={openMove}
              onHide={hideCollection}
              onDeleteCollection={deleteCollection}
              onDropCollections={dropCollections}
              onDropNotes={dropNotes}
              onPlaceNote={placeNote}
              onRemovePlacement={removePlacement}
              hoistRootId={hoistRootId}
              onHoist={hoist}
              canExitHoist={hoistRootId !== pinnedRootId}
            />
          )}
          <Button size="sm" variant="outline" className="mt-2 shrink-0 justify-start" onClick={openCreateRoot} disabled={!activeSpaceId}>
            <FolderPlus className="size-4 mr-1" /> {t('knowledge_ui.desk.folder')}
          </Button>
        </NotesTreePane>

        <div className="flex-1 min-w-0 flex flex-col min-h-0">
          <CompactFolders collections={scopedCollections} selectedId={selection} select={selectCollection} />

          {openIds.length > 0 && (
            <div role="tablist" aria-label={t('knowledge_ui.desk.open_notes')} className="flex items-end gap-0 overflow-x-auto bg-muted px-2 pt-2 shrink-0">
              {openIds.map(id => (
                <NoteTab key={id} id={id} titleFor={titleFor} active={id === noteId}
                  onSelect={() => openNote(id)} onClose={() => closeTab(id)} />
              ))}
              <button
                type="button"
                onClick={createNote}
                disabled={!canCreateNote || creating}
                aria-label={t('knowledge_ui.desk.create')}
                title={t('knowledge_ui.desk.create')}
                className="ml-1 inline-flex h-8 w-8 max-md:size-[44px] shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-background hover:text-foreground disabled:opacity-40"
              >
                <Plus className="size-4" />
              </button>
            </div>
          )}

          <div className="relative flex flex-1 min-h-0">
            {noteId && searchQuery && (
              <section data-desktop-results="" aria-label={t('knowledge_ui.notes_edit.results')}
                className="hidden w-64 shrink-0 border-r border-border bg-card/40 md:block">
                {listPane}
              </section>
            )}
            {mobileSearch && (
              <section aria-label={t('knowledge_ui.notes_edit.results')}
                className="absolute inset-0 z-40 flex flex-col bg-background md:hidden">
                <div className="shrink-0 border-b border-border p-3">
                  <Input autoFocus value={query} onChange={e => setQuery(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Escape') closeMobileSearch() }}
                    aria-label={t('knowledge_ui.notes_edit.search')}
                    placeholder={t('knowledge_ui.notes_edit.search')} />
                </div>
                {searchQuery && <div className="min-h-0 flex-1">{listPane}</div>}
              </section>
            )}
            <div className={cn('min-w-0 flex-1', mobileSearch && 'invisible md:visible')}>
              {noteId ? (
                // The editor owns its own scroll so its bottom status bar stays pinned.
                <NoteEditor
                  key={JSON.stringify([accountId, activeSpaceId])}
                  noteId={noteId}
                  openNotes={openIds.filter(id => !pinnedRootId || projectNoteIds.has(encodeURIComponent(id)))
                    .map(id => ({ id, title: titleFor(id) }))}
                  routeHash={location.hash}
                  resolveRelatedPath={resolveRelatedPath}
                  onRestricted={onRestricted}
                  onNoteResolved={onNoteResolved}
                />
              ) : emptyProjectDocs && !searchQuery ? (
                <EmptyProjectDocuments onReady={syncSelectedCollection} />
              ) : (
                listPane
              )}
            </div>
          </div>
        </div>

        {aside && (
          <aside
            aria-label="Notes assistant"
            className={cn(
              'notes-assistant w-[22rem] max-w-full shrink-0 flex-col border-l border-border bg-card p-3',
              assistant ? 'flex' : 'hidden',
            )}
          >
            <Button size="icon" variant="ghost" className="self-end" aria-label={t('knowledge_ui.desk.close')}
              onClick={() => dock?.show(null)}><X className="size-4" /></Button>
            {aside}
          </aside>
        )}
      </div>

      <Dialog
        open={deleteDialog !== null}
        onOpenChange={open => { if (!open && !deleteBusy) setDeleteDialog(null) }}
      >
        <DialogContent showClose={!deleteBusy} className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              {deleteDialog?.notes.length === 1 ? 'Delete linked note?' : 'Delete linked notes?'}
            </DialogTitle>
            <DialogDescription>
              {deleteDialog?.notes.length === 1
                ? 'This note is linked to another note. Deleting it will soft-delete the note and remove it from the tree and open tabs.'
                : 'Some selected notes are linked to other notes. Deleting them will soft-delete the notes and remove them from the tree and open tabs.'}
            </DialogDescription>
          </DialogHeader>
          <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
            {deleteDialog?.relatedLinkCount ?? 0} note link{(deleteDialog?.relatedLinkCount ?? 0) === 1 ? '' : 's'} will point at deleted content.
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setDeleteDialog(null)} disabled={deleteBusy}>
              Cancel
            </Button>
            <Button variant="destructive" size="sm" onClick={confirmLinkedDelete} disabled={deleteBusy}>
              {deleteBusy ? 'Deleting...' : 'Delete anyway'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={shareDialog !== null}
        onOpenChange={open => { if (!open && !shareBusy) setShareDialog(null) }}
      >
        <DialogContent showClose={!shareBusy} className="max-w-md">
          <DialogHeader>
            <DialogTitle>Also share this note with the project?</DialogTitle>
            <DialogDescription>
              {`This note belongs to another project. Placing it in ${shareDialog ? collectionById.get(shareDialog.collectionId)?.name ?? 'this folder' : 'this folder'} also makes it readable by that project's members.`}
            </DialogDescription>
          </DialogHeader>
          <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
            The note keeps its original project. You can withdraw the share later
            from the note, which also removes it from this folder again.
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setShareDialog(null)} disabled={shareBusy}>
              Cancel
            </Button>
            <Button size="sm" onClick={() => void confirmCrossProjectShare()} disabled={shareBusy}>
              {shareBusy ? 'Sharing...' : 'Place and share'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={entryDialog !== null} onOpenChange={open => { if (!open) setEntryDialog(null) }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              {entryDialog?.owningProjectId ? t('knowledge_ui.entry_dialog.title_project') : t('knowledge_ui.entry_dialog.title_folder')}
            </DialogTitle>
            <DialogDescription>{entryDialog?.detail}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div>
              <Label className="text-xs">
                {entryDialog?.owningProjectId ? t('knowledge_ui.entry_dialog.move_label_project') : t('knowledge_ui.entry_dialog.move_label')}
              </Label>
              {entryDestinationOptions.length > 0 ? (
                <Select
                  value={entryDestinationId}
                  onChange={setEntryDestinationId}
                  options={[{ value: '', label: t('knowledge_ui.entry_dialog.choose_folder') }, ...entryDestinationOptions]}
                />
              ) : (
                <p className="text-sm text-muted-foreground">{t('knowledge_ui.entry_dialog.no_folder')}</p>
              )}
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setEntryDialog(null)}>{t('knowledge_ui.entry_dialog.cancel')}</Button>
            <Button
              variant="destructive"
              size="sm"
              onClick={() => {
                if (!entryDialog) return
                const target = { id: entryDialog.noteId, title: entryDialog.noteTitle }
                setEntryDialog(null)
                void deleteNotes([target])
              }}
            >
              {t('knowledge_ui.entry_dialog.delete')}
            </Button>
            <Button
              size="sm"
              disabled={!entryDestinationId}
              onClick={() => {
                if (!entryDialog || !entryDestinationId) return
                const updates = planNoteMove(entryDialog.noteId, entryDialog.collectionId, entryDestinationId, null, allNotes)
                setEntryDialog(null)
                if (updates.length > 0) dropNotes(updates)
              }}
            >
              {t('knowledge_ui.entry_dialog.move')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={collectionDialog !== null} onOpenChange={open => { if (!open) setCollectionDialog(null) }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {collectionDialog?.mode === 'rename'
                ? 'Rename folder'
                : collectionDialog?.mode === 'move'
                  ? 'Move folder'
                  : 'New folder'}
            </DialogTitle>
            <DialogDescription className="sr-only">
              Create, rename, or move a note folder.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {collectionDialog?.mode !== 'move' && (
              <div>
                <Label className="text-xs">Name</Label>
                <Input
                  autoFocus
                  value={collectionName}
                  onChange={e => setCollectionName(e.target.value)}
                  placeholder="Folder name"
                />
              </div>
            )}
            {(collectionDialog?.mode === 'create-child' || collectionDialog?.mode === 'move') && (
              <div>
                <Label className="text-xs">Parent</Label>
                <Select value={collectionParentId} onChange={setCollectionParentId} options={parentOptions} />
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setCollectionDialog(null)}>Cancel</Button>
            <Button size="sm" onClick={submitCollectionDialog}>Save</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
  return scope.wrapWorkspace?.(workspace, onNotesChanged) ?? workspace
}

/** An open note's tab, named as the tree and the list name it. */
function NoteTab({ id, titleFor, ...tab }: { id: string; titleFor: (id: string) => string; active: boolean; onSelect: () => void; onClose: () => void }) {
  return <DocumentTab label={useDocumentNames(titleFor)(id).label} {...tab} />
}
