import { NoteBlockPreview, NoteBlockReferenceScope } from '../../components/editor/NoteBlockReference'
import { inlineBlockChoices } from '../../components/editor/inlineBlockChoices'
import { noteBlockHash, parseNoteBlockHash } from '../../components/editor/noteBlockReferenceLinks'
import { useAppTranslation } from '../../i18n'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { spacePath } from '../../core/spacePath'
import { SpaceLink as Link, useSpaceNavigate } from '../../core/spaceNav'
import { NoteRelationGraph } from './NoteRelationGraph'
import { NoteBlockBacklinks } from './NoteBlockBacklinks'
import { subscribeNoteChanged } from '../../core/noteEvents'
import { CornerDownLeft, Link2, Network, Share2, Trash2, X } from 'lucide-react'
import { toast } from 'sonner'
import {
  NOTE_LINK_TARGET_TYPE_VALUES,
  objectActionIdsForType,
  type NoteLinkTargetType,
  type NoteSystemActionId,
} from '@rainver/protocol'
import { inquiryApi, knowledgeApi, notesApi, ApiRequestError } from '../../api/client'
import { _spaceId as apiSpaceId } from '../../api/transport'
import { useCurrentUserId } from '../../contexts/AuthContext'
import { sessionEpoch } from '../../lib/sessionResidue'
import { noteDraftKey, readNoteDraft, writeNoteDraft, type NoteDraft } from './noteDraft'
import { useSpace } from '../../contexts/SpaceContext'
import { cn, errMsg, isNotFoundError } from '../../lib/utils'
import type { EntityLink, NoteLinkType, KnowledgeItemSummary, Note, NoteProjectShare, NoteRevision, NoteSummary } from '../../types/api'
import { Button } from '../../components/ui/button'
import { Badge } from '../../components/ui/badge'
import { Label } from '../../components/ui/label'
import { Select } from '../../components/ui/select'
import { Skeleton } from '../../components/ui/skeleton'
import { SaveStatusIndicator } from '../../components/SaveStatusIndicator'
import { FocusAreaField } from '../focusAreas/FocusAreaField'
import { useAutosave } from '../../hooks/useAutosave'
import {
  RichTextEditor,
  emptyRichTextDocument,
  normalizeNoteDocument,
  richTextSnapshotFromDocument,
  AiEditBanner,
  HistoryChip,
  NoteRevisionHistory,
  type RichTextDocument,
  type RichTextEditorHandle,
} from '../../components/editor'

/**
 * The four link words apply to every offered kind — a note references a
 * Source, is derived from a Claim, is a source for a Question. A `note_link`
 * is navigational and carries no graph authority; the backend validates the
 * link type's name but deliberately not its endpoints, so a combination that
 * reads oddly is a wording choice, not a broken edge.
 */
const LINK_TYPE_OPTIONS: { value: NoteLinkType; label: string }[] = [
  { value: 'related_to', label: 'related to' },
  { value: 'references', label: 'references' },
  { value: 'derived_from', label: 'derived from' },
  { value: 'source_for', label: 'source for' },
]

const TARGET_KIND_LABELS: Record<NoteLinkTargetType, string> = {
  note: 'Note',
  knowledge_item: 'Wiki',
  source: 'Source',
  claim: 'Claim',
  inquiry_thread: 'Question',
}

/**
 * Derived from the shared vocabulary. Do not list a subset of the backend's
 * types: evidence, sources, and open questions would be reachable by the API
 * and offered by nothing. `server/test/noteLinkTargetsGuard.test.ts` fails
 * if the two diverge.
 */
const TARGET_KIND_OPTIONS = NOTE_LINK_TARGET_TYPE_VALUES.map(value => ({
  value,
  label: TARGET_KIND_LABELS[value],
}))

/** The kinds whose candidates come from retrieval search rather than a list endpoint. */
const SEARCHED_TARGET_KINDS: readonly NoteLinkTargetType[] = ['source', 'claim', 'inquiry_thread']

/**
 * Which actions the selection bar offers is the registry's answer, not this
 * file's: `applies_to` exists so a surface showing an object asks what it can
 * offer instead of hard-coding a menu. Do not keep a second copy of the
 * backend list: the picker then offers a subset of the target kinds.
 *
 * Only the wording is local. The registry's `title` is descriptive prose for
 * audit and policy surfaces ("Promote a passage to a Knowledge Item"), which
 * is not what fits a selection toolbar. `satisfies` makes a registry addition
 * fail to compile here until it has a label, so the two cannot drift apart in
 * the direction that matters.
 */
const NOTE_ACTION_LABELS = {
  'note.promote_to_knowledge': 'Promote to knowledge',
  'note.raise_as_question': 'Raise as a question',
  'note.link_to_evidence': 'Link to evidence',
} satisfies Record<NoteSystemActionId, string>

const NOTE_SELECTION_ACTIONS: readonly { id: NoteSystemActionId; label: string }[] =
  objectActionIdsForType('note').map(id => ({
    id,
    label: NOTE_ACTION_LABELS[id],
  }))

type StatusPanel = 'links' | 'backlinks' | 'graph' | 'shares' | 'history' | null

function fmt(dt: string | null | undefined) {
  return dt ? new Date(dt).toLocaleString() : '—'
}

interface NoteEditorProps {
  openNotes?: Array<Pick<Note, 'id' | 'title'>>
  /** The note to edit. Which note is open is the surface's decision. Do not
   * read the route here. */
  noteId: string
  routeHash?: string
  resolveRelatedPath?: (path: string) => string
  /** Report the resolved/saved note so the surface's tab label and list stay in sync. */
  onNoteResolved: (note: Note) => void
}

/**
 * The one open-note editor. Every notes surface mounts this component. Do not
 * keep a second implementation. Two editors drift: the second one stops at
 * actions and links.
 *
 * Layout is a full-bleed document: a borderless title + body that fill the pane,
 * with a bottom status bar. Links and backlinks are not rendered inline — they
 * live behind status-bar chips that open upward panels on demand.
 *
 * The component takes no position on where it is mounted: no `useParams`, no
 * `useOutletContext`. The surface may resolve related Notes within its scope.
 */
export default function NoteEditor(props: NoteEditorProps) {
  const { activeSpaceId } = useSpace()
  const accountId = useCurrentUserId()
  return <ScopedNoteEditor key={JSON.stringify([accountId, activeSpaceId])} {...props} accountId={accountId} activeSpaceId={activeSpaceId} />
}

function ScopedNoteEditor({
  noteId, routeHash, resolveRelatedPath, onNoteResolved, accountId, activeSpaceId, openNotes,
}: NoteEditorProps & { accountId: string | undefined; activeSpaceId: string | null }) {
  const [epoch] = useState(sessionEpoch)
  const inScope = useCallback(() =>
    Boolean(activeSpaceId && apiSpaceId === activeSpaceId && sessionEpoch() === epoch), [activeSpaceId, epoch])
  const routePointer = routeHash ? parseNoteBlockHash(noteId, routeHash) : null
  const invalidPinnedLink = routeHash?.startsWith('#note-version-') && !routePointer
  const [draftStatus, setDraftStatus] = useState<'recovered' | 'conflict' | null>(null)
  const [draftStorageFailed, setDraftStorageFailed] = useState(false)
  const [review, setReview] = useState<Note | 'loading' | 'error' | null>(null)
  const drafts = useRef(new Map<string, NoteDraft>())
  const storedEditIds = useRef(new Map<string, string>())
  const draftKey = useCallback((id: string) => noteDraftKey(accountId, activeSpaceId, id), [accountId, activeSpaceId])


  const searchInlineNotes = useCallback(async (query: string, blocksOnly: boolean, signal: AbortSignal) => {
    if (!activeSpaceId || !inScope()) return []
    const { items } = await notesApi.list({ status: 'active', limit: 20, ...(query ? { q: query } : {}) },
      { spaceId: activeSpaceId, signal })
    if (!inScope() || signal.aborted) return []
    return items.filter(item => item.id !== noteId && item.space_id === activeSpaceId
      && (!blocksOnly || item.can_read_content)).map(item => ({
      id: item.id,
      label: item.title,
      href: spacePath(activeSpaceId, `/knowledge/notes/${encodeURIComponent(item.id)}`),
    }))
  }, [activeSpaceId, noteId, inScope])

  const loadInlineBlocks = useCallback(async (id: string, signal: AbortSignal) => {
    if (!activeSpaceId || !inScope()) return []
    const source = await notesApi.get(id, { spaceId: activeSpaceId, signal })
    if (!inScope() || signal.aborted || source.id !== id || source.space_id !== activeSpaceId || source.status !== 'active') return []
    return inlineBlockChoices(source.content_json)
  }, [activeSpaceId, inScope])

  const [note, setNote] = useState<Note | null>(null)
  const [loading, setLoading] = useState(true)
  const [notFound, setNotFound] = useState(false)
  const [readingNoteId, setReadingNoteId] = useState<string | null>(null)
  const reading = readingNoteId === noteId
  const navigate = useSpaceNavigate()
  const handleBodyNoteLink = useCallback((event: MouseEvent) => {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey
      || event.shiftKey || event.altKey || !inScope() || !activeSpaceId) return false
    const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null
    if (!(anchor instanceof HTMLAnchorElement) || anchor.origin !== window.location.origin
      || anchor.hasAttribute('download')) return false
    const spacePrefix = spacePath(activeSpaceId, '/')
    if (!anchor.pathname.startsWith(spacePrefix)) return false
    const path = anchor.pathname.slice(spacePrefix.length - 1)
    if (!/^\/(?:knowledge|projects\/[^/]+)\/notes\/[^/]+\/?$/.test(path)) return false
    // ProseMirror asks on mouseup, before click. Claim the gesture there and
    // navigate on click so pointer and keyboard activation share one path.
    if (event.type === 'click') {
      event.preventDefault()
      event.stopPropagation()
      const destination = path + anchor.search + anchor.hash
      navigate(resolveRelatedPath?.(destination) ?? destination)
    }
    return true
  }, [activeSpaceId, inScope, navigate, resolveRelatedPath])
  const bodyRef = useRef<HTMLDivElement>(null)
  const bindBodyNoteLinks = useCallback((body: HTMLDivElement | null) => {
    bodyRef.current = body
    if (!body) return
    body.addEventListener('click', handleBodyNoteLink, true)
    return () => {
      body.removeEventListener('click', handleBodyNoteLink, true)
      bodyRef.current = null
    }
  }, [handleBodyNoteLink])
  const referenceScope = useMemo(() => activeSpaceId ? {
    spaceId: activeSpaceId, isCurrent: inScope, hostNoteId: noteId, reading,
  } : null, [activeSpaceId, inScope, noteId, reading])
  const [title, setTitle] = useState('')
  const [editorDocument, setEditorDocument] = useState<RichTextDocument>(() => emptyRichTextDocument())
  const editorRef = useRef<RichTextEditorHandle>(null)

  // Refs mirror the latest editable values so the debounced flush — which may
  // run after a re-render or while navigating away — reads fresh data.
  const noteRef = useRef<Note | null>(null)
  const titleRef = useRef(title)
  const editorDocumentRef = useRef(editorDocument)
  noteRef.current = note
  titleRef.current = title
  editorDocumentRef.current = editorDocument

  // Cache of fully-loaded notes (the list/tree only carry summaries without the
  // body), so re-opening a tab renders instantly instead of re-fetching.
  const noteCacheRef = useRef<Map<string, Note>>(new Map())

  const [links, setLinks] = useState<EntityLink[]>([])
  const [backlinks, setBacklinks] = useState<EntityLink[]>([])
  const [noteOptions, setNoteOptions] = useState<NoteSummary[]>([])
  const [wikiOptions, setWikiOptions] = useState<KnowledgeItemSummary[]>([])
  const [linkKind, setLinkKind] = useState<NoteLinkTargetType>('note')
  // Sources, claims and questions have no list endpoint of their own here, so
  // their candidates come from retrieval search, filtered to the chosen kind.
  const [searchQuery, setSearchQuery] = useState('')
  const [searchResults, setSearchResults] = useState<{ value: string; label: string }[]>([])
  const { t } = useAppTranslation()
  const [searchFailed, setSearchFailed] = useState(false)
  const [searchAttempt, setSearchAttempt] = useState(0)
  const [searching, setSearching] = useState(false)
  const [linkTargetId, setLinkTargetId] = useState('')
  const [linkType, setLinkType] = useState<NoteLinkType>('related_to')
  const [linking, setLinking] = useState(false)

  const [panel, setPanel] = useState<StatusPanel>(null)
  const statusBarRef = useRef<HTMLDivElement>(null)
  const [selection, setSelection] = useState('')
  const [actionBusy, setActionBusy] = useState<NoteSystemActionId | null>(null)

  const [revisions, setRevisions] = useState<NoteRevision[] | null>(null)
  // Which other Projects can read this note. Loaded with the note rather
  // than behind the chip: the count has to be on the chip before it is opened,
  // because "who else can see this" is not something a user thinks to check.
  const [shares, setShares] = useState<NoteProjectShare[]>([])
  const [revokingProjectId, setRevokingProjectId] = useState<string | null>(null)
  const [historyBusy, setHistoryBusy] = useState(false)

  const titleById = useMemo(() => {
    const map = new Map<string, string>()
    noteOptions.forEach(n => map.set(n.id, n.title))
    wikiOptions.forEach(w => map.set(w.id, w.title))
    return map
  }, [noteOptions, wikiOptions])

  const loadShares = useCallback(async (id: string) => {
    try {
      const rows = await notesApi.shares(id)
      if (noteRef.current?.id === id) setShares(rows)
    } catch {
      // Advisory: a note still reads and edits fine without its share list.
    }
  }, [])

  const revokeShare = useCallback(async (projectId: string, projectName: string | null) => {
    const current = noteRef.current
    if (!current) return
    setRevokingProjectId(projectId)
    try {
      const updated = await notesApi.revokeShare(current.id, projectId)
      onNoteResolved(updated)
      await loadShares(current.id)
      toast.success(`No longer shared with ${projectName ?? 'that project'}`)
    } catch (e) {
      toast.error(errMsg(e))
    } finally {
      setRevokingProjectId(null)
    }
  }, [loadShares, onNoteResolved])

  const loadLinks = useCallback(async (id: string) => {
    try {
      const [out, back] = await Promise.all([notesApi.links(id), notesApi.backlinks(id)])
      if (noteRef.current?.id !== id) return
      // links() returns every link touching the note; keep only the outgoing ones here.
      setLinks(out.filter(l => l.source_type === 'note' && l.source_id === id))
      setBacklinks(back)
    } catch (e) {
      toast.error(errMsg(e))
    }
  }, [])

  const persistDraft = useCallback((id: string, draft: NoteDraft | null) => {
    if (sessionEpoch() !== epoch) return
    const previous = drafts.current.get(id)
    if (draft) drafts.current.set(id, draft)
    else drafts.current.delete(id)
    const key = draftKey(id)
    const persisted = writeNoteDraft(key, draft, previous?.editId === storedEditIds.current.get(id) ? previous : undefined)
    if (persisted) {
      if (draft) storedEditIds.current.set(id, draft.editId)
      else storedEditIds.current.delete(id)
    }
    if (key && noteRef.current?.id === id) setDraftStorageFailed(!persisted)
  }, [draftKey, epoch])

  const saveChainRef = useRef<Promise<unknown>>(Promise.resolve())
  const savingNotes = useRef(new Set<string>())
  const restoringNotes = useRef(new Set<string>())

  const ownsDraft = useCallback((id: string, draft: NoteDraft) => {
    const stored = readNoteDraft(draftKey(id))
    // A failed storage write can leave our prior snapshot on disk.
    return stored?.editId === draft.editId || stored?.editId === storedEditIds.current.get(id)
  }, [draftKey])

  const markDraftConflict = useCallback((id: string) => {
    const draft = drafts.current.get(id)
    if (!draft || !ownsDraft(id, draft)) return
    persistDraft(id, { ...draft, pending: undefined, conflicted: true })
    if (noteRef.current?.id === id) {
      setDraftStatus('conflict')
      setReview(null)
    }
  }, [ownsDraft, persistDraft])

  // The receipt identifies our revision even if the read-back fails.
  // An ambiguous submission reuses the original payload and key.
  const readAfterSave = useCallback(async (id: string, pending: NonNullable<NoteDraft['pending']>) => {
    if (!activeSpaceId || !inScope()) return
    const options = { spaceId: activeSpaceId }
    let committedVersion = pending.committedVersion
    if (committedVersion === undefined) {
      const trimmedTitle = pending.title.trim()
      try {
        const receipt = await notesApi.updateReceipt(id, {
          ...(trimmedTitle ? { title: trimmedTitle } : {}),
          ...richTextSnapshotFromDocument(pending.document),
          expect_version: pending.baseVersion,
        }, pending.editId, options)
        committedVersion = receipt.version
      } catch (error) {
        if (inScope() && error instanceof ApiRequestError && error.status === 409 && error.code === 'operation_conflict') {
          const fresh = await notesApi.get(id, options)
          if (inScope() && fresh.version > pending.baseVersion) markDraftConflict(id)
        }
        throw error
      }
      const latest = drafts.current.get(id)
      if (latest?.pending?.editId === pending.editId && ownsDraft(id, latest)) {
        persistDraft(id, { ...latest, pending: { ...pending, committedVersion } })
      }
    }
    if (!inScope()) return
    const updated = await notesApi.get(id, options)
    if (!inScope()) return
    const latest = drafts.current.get(id)
    if (latest?.pending?.editId === pending.editId) {
      if (!ownsDraft(id, latest)) {
        drafts.current.delete(id)
      } else if (latest.editId === pending.editId) {
        persistDraft(id, null)
      } else {
        persistDraft(id, {
          ...latest, pending: undefined, baseVersion: committedVersion,
          conflicted: updated.version !== committedVersion,
        })
      }
    }
    return { updated, committedVersion }
  }, [activeSpaceId, inScope, markDraftConflict, ownsDraft, persistDraft])

  const performSaveImpl = useCallback(() => {
    const id = noteRef.current?.id
    if (!id) return Promise.resolve()
    const run = saveChainRef.current.then(async () => {
      if (!inScope() || restoringNotes.current.has(id) || savingNotes.current.has(id)) return
      savingNotes.current.add(id)
      try {
        // If a prior attempt is unresolved, settle it before saving newer text.
        while (inScope()) {
          const draft = drafts.current.get(id)
          if (!draft || draft.conflicted || !ownsDraft(id, draft)) return
          const pending = draft.pending ?? {
            editId: draft.editId, baseVersion: draft.baseVersion, title: draft.title, document: draft.document,
          }
          if (!draft.pending) persistDraft(id, { ...draft, pending })
          const result = await readAfterSave(id, pending)
          if (!result) return
          const { updated, committedVersion } = result
          const remaining = drafts.current.get(id)
          onNoteResolved(updated)
          noteCacheRef.current.set(id, updated)
          if (noteRef.current?.id === id) {
            noteRef.current = updated
            setNote(updated)
            setRevisions(null)
            setDraftStatus(remaining?.conflicted ? 'conflict' : null)
            if (!remaining && updated.version !== committedVersion) {
              setTitle(updated.title)
              setEditorDocument(normalizeNoteDocument(updated))
            }
          }
          // A newly typed edit has its own debounce. Only continue immediately
          // when this call was already asked to save it.
          if (draft.editId === pending.editId) return
        }
      } catch (error) {
        if (!inScope()) return
        if (!drafts.current.get(id)?.conflicted) toast.error(errMsg(error))
        throw error
      } finally {
        savingNotes.current.delete(id)
      }
    })
    saveChainRef.current = run.catch(() => undefined)
    return run
  }, [inScope, onNoteResolved, ownsDraft, persistDraft, readAfterSave])

  const { state: saveState, setState: setSaveState, scheduleSave, performSave, cancelScheduledSave } =
    useAutosave(performSaveImpl, { flushKey: noteId })
  const saveStateRef = useRef(saveState)
  saveStateRef.current = saveState

  function recordEdit(nextTitle?: string) {
    const current = noteRef.current
    if (current?.id !== noteId || loading || restoringNotes.current.has(current.id) || !inScope()) return
    const previous = drafts.current.get(current.id)
    persistDraft(current.id, {
      editId: crypto.randomUUID(),
      baseVersion: previous?.baseVersion ?? current.version,
      title: nextTitle ?? titleRef.current,
      document: nextTitle !== undefined && previous ? previous.document
        : editorRef.current?.getSnapshot().content_json ?? editorDocumentRef.current,
      conflicted: previous?.conflicted,
      pending: previous?.pending,
    })
    if (!previous?.conflicted) {
      setDraftStatus(null)
      scheduleSave()
    }
  }

  // Restore only after the note read succeeds and supplies the current access
  // and version. Recovered edits require an explicit save.
  const seedFromNote = useCallback((n: Note) => {
    const stored = readNoteDraft(draftKey(n.id))
    if (stored && !drafts.current.has(n.id)) storedEditIds.current.set(n.id, stored.editId)
    const draft = drafts.current.get(n.id) ?? stored
    if (draft) {
      const conflicted = Boolean(draft.conflicted || (!draft.pending && draft.baseVersion !== n.version))
      drafts.current.set(n.id, { ...draft, conflicted })
      setDraftStatus(conflicted ? 'conflict' : 'recovered')
    } else {
      setDraftStatus(null)
    }
    setDraftStorageFailed(false)
    setReview(null)
    noteRef.current = n
    setNote(n)
    setTitle(draft?.title ?? n.title)
    setEditorDocument(draft?.document ?? normalizeNoteDocument(n))
    setSaveState(draft ? 'dirty' : 'saved')
    setNotFound(false)
    setRevisions(null)
  }, [draftKey, setSaveState])

  const loadSeqRef = useRef(0)

  const loadHistory = useCallback(async (id: string) => {
    const seq = loadSeqRef.current
    const isCurrent = () => seq === loadSeqRef.current && noteRef.current?.id === id
    try {
      const history = await notesApi.revisions(id)
      if (isCurrent()) setRevisions(history)
    } catch (e) {
      if (isCurrent()) toast.error(errMsg(e))
    }
  }, [])

  const rollback = useCallback(async (id: string, toVersion: number) => {
    const current = noteRef.current
    if (current?.id !== id || !inScope() || savingNotes.current.has(id) || restoringNotes.current.has(id)) return
    const seq = loadSeqRef.current
    const isCurrent = () => inScope() && seq === loadSeqRef.current && noteRef.current?.id === id
    if (drafts.current.has(id) && !window.confirm('You have an unsaved edit. Restoring a version will discard it. Continue?')) return
    restoringNotes.current.add(id)
    cancelScheduledSave()
    persistDraft(id, null)
    setDraftStatus(null)
    setReview(null)
    setSaveState('saved')
    setTitle(current.title)
    setEditorDocument(normalizeNoteDocument(current))
    setHistoryBusy(true)
    try {
      const restored = await notesApi.rollback(id, toVersion, current.version)
      if (!isCurrent()) {
        noteCacheRef.current.delete(id)
        return
      }
      onNoteResolved(restored)
      noteCacheRef.current.set(restored.id, restored)
      seedFromNote(restored)
      await loadHistory(restored.id)
      toast.success(`Restored version ${toVersion} as version ${restored.version}`)
    } catch (e) {
      if (isCurrent()) {
        toast.error(errMsg(e))
        try {
          const fresh = await notesApi.get(id, { spaceId: current.space_id })
          if (isCurrent()) {
            noteCacheRef.current.set(id, fresh)
            seedFromNote(fresh)
            onNoteResolved(fresh)
            await loadHistory(id)
          }
        } catch { /* The restore error remains visible. */ }
      }
    } finally {
      restoringNotes.current.delete(id)
      if (isCurrent()) setHistoryBusy(false)
    }
  }, [cancelScheduledSave, inScope, onNoteResolved, persistDraft, seedFromNote, setSaveState, loadHistory])

  // Refresh a note shown from cache, in the background. Only applies the result
  // when it's safe — same note, no pending local edits — and only touches the
  // editor body if the content actually changed (to avoid resetting the cursor).
  const revalidate = useCallback(async (id: string) => {
    if (!activeSpaceId || !inScope()) return
    const seq = loadSeqRef.current
    let fresh: Note
    try {
      fresh = await notesApi.get(id, { spaceId: activeSpaceId })
    } catch (error) {
      if (!inScope() || seq !== loadSeqRef.current) return
      if (!isNotFoundError(error) && !(error instanceof ApiRequestError && error.status === 403)) return
      noteCacheRef.current.delete(id)
      if (noteRef.current?.id !== id) return
      noteRef.current = null
      setEditorDocument(emptyRichTextDocument())
      setTitle('')
      setNotFound(true)
      setNote(null)
      return
    }
    if (!inScope() || seq !== loadSeqRef.current || noteRef.current?.id !== id
      || restoringNotes.current.has(id) || fresh.version < noteRef.current.version) return
    noteCacheRef.current.set(fresh.id, fresh)
    const draft = drafts.current.get(id)
    if (draft) {
      if (!draft.pending && !savingNotes.current.has(id) && fresh.version !== draft.baseVersion) {
        markDraftConflict(id)
      }
      return
    }
    if (saveStateRef.current !== 'saved') return
    onNoteResolved(fresh)
    setTitle(fresh.title)
    setNote(fresh)
    noteRef.current = fresh
    const currentJson = JSON.stringify(editorRef.current?.getSnapshot().content_json ?? editorDocumentRef.current)
    const freshDoc = normalizeNoteDocument(fresh)
    if (JSON.stringify(freshDoc) !== currentJson) setEditorDocument(freshDoc)
  }, [activeSpaceId, inScope, markDraftConflict, onNoteResolved])

  // Only the latest load applies. The editor stays mounted across a switch.
  // A slow read for the note left behind must not replace the one switched to.
  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current
    const isCurrent = () => seq === loadSeqRef.current
    if (!noteId || !activeSpaceId) {
      setNote(null)
      setLoading(false)
      return
    }
    setPanel(null)
    setReadingNoteId(null)
    setHistoryBusy(false)
    // Clear the previous note's links so stale counts don't linger mid-switch.
    setLinks([])
    setBacklinks([])
    setShares([])

    // Cache hit → render instantly, then revalidate quietly in the background.
    const cached = drafts.current.has(noteId) || readNoteDraft(draftKey(noteId))
      ? undefined
      : noteCacheRef.current.get(noteId)
    if (cached) {
      seedFromNote(cached)
      setLoading(false)
      void loadLinks(cached.id)
      void loadShares(cached.id)
      void revalidate(noteId)
      return
    }

    setLoading(true)
    setNotFound(false)
    try {
      let n = await notesApi.get(noteId, { spaceId: activeSpaceId })
      if (!isCurrent() || !inScope()) return
      const stored = readNoteDraft(draftKey(noteId))
      if (stored && !drafts.current.has(noteId)) storedEditIds.current.set(noteId, stored.editId)
      const draft = drafts.current.get(noteId) ?? stored
      if (draft?.pending && !draft.conflicted && n.version !== draft.baseVersion && !savingNotes.current.has(noteId)) {
        drafts.current.set(noteId, draft)
        savingNotes.current.add(noteId)
        try {
          const result = await readAfterSave(noteId, draft.pending)
          if (result) n = result.updated
        } catch {
          // Unresolved attempts keep their draft and can be retried explicitly.
        } finally {
          savingNotes.current.delete(noteId)
        }
      }
      if (!isCurrent() || !inScope()) return
      noteCacheRef.current.set(n.id, n)
      seedFromNote(n)
      onNoteResolved(n)
      // Links aren't on the critical path (they live behind a footer panel), so
      // fetch them without blocking the editor from rendering.
      void loadLinks(n.id)
      void loadShares(n.id)
    } catch (e) {
      if (!isCurrent()) return
      if (isNotFoundError(e)) setNotFound(true)
      else toast.error(errMsg(e))
      setNote(null)
    } finally {
      if (isCurrent()) setLoading(false)
    }
  }, [noteId, activeSpaceId, draftKey, loadLinks, loadShares, onNoteResolved, seedFromNote, revalidate, inScope, readAfterSave])

  useEffect(() => {
    void load()
    return () => { loadSeqRef.current += 1 }
  }, [load])

  async function reviewLatest(id: string) {
    const seq = loadSeqRef.current
    setReview('loading')
    try {
      const latest = await notesApi.get(id)
      if (sessionEpoch() === epoch && seq === loadSeqRef.current) setReview(latest)
    } catch {
      if (sessionEpoch() === epoch && seq === loadSeqRef.current) setReview('error')
    }
  }

  async function copyText(text: string) {
    try {
      await navigator.clipboard.writeText(text)
      toast.success(t('knowledge_ui.notes_edit.copied'))
    } catch {
      toast.error(t('knowledge_ui.notes_edit.copy_failed'))
    }
  }

  function saveMergedDraft(latest: Note) {
    const draft = drafts.current.get(latest.id)
    if (latest.id !== noteId || !draft?.conflicted || sessionEpoch() !== epoch) return
    persistDraft(latest.id, {
      ...draft, editId: crypto.randomUUID(), baseVersion: latest.version, conflicted: false, pending: undefined,
    })
    setReview(null)
    setDraftStatus(null)
    void performSave()
  }


  // Someone wrote to this note from outside the editor — quick capture
  // appending marginalia, or this note open in a second tab. The message is
  // only a nudge: `revalidate` re-reads the note and refuses to apply anything
  // over an unsaved local edit, so a nudge can never cost the user text.
  useEffect(
    () => subscribeNoteChanged(detail => {
      if (detail.noteId === noteId) void revalidate(noteId)
    }),
    [noteId, revalidate],
  )

  // Lazily fetch candidates for the link picker (notes + wiki items in this space).
  useEffect(() => {
    if (!activeSpaceId) return
    let current = true
    setNoteOptions([])
    setWikiOptions([])
    notesApi.list({ status: 'active', limit: 100 }).then(p => { if (current) setNoteOptions(p.items) }).catch(() => {})
    knowledgeApi.list({ status: 'active', limit: 100 }).then(p => { if (current) setWikiOptions(p.items) }).catch(() => {})
    return () => { current = false }
  }, [activeSpaceId])

  // Candidates for the search-backed kinds. Debounced, and guarded against a
  // slow response for an earlier query landing after a newer one.
  useEffect(() => {
    setSearchFailed(false)
    // Nothing to search for: also not searching. The previous run's cleanup
    // only cancels its request; its "searching" would otherwise stand.
    if (!activeSpaceId) {
      setSearchResults([])
      setSearching(false)
      return
    }
    const query = searchQuery.trim()
    if (!query) {
      setSearchResults([])
      setSearching(false)
      return
    }
    let cancelled = false
    setSearchResults([])
    setSearching(true)
    const timer = setTimeout(() => {
      const params = { status: 'active', limit: 20, q: query } as const
      const request = linkKind === 'note'
        ? notesApi.list(params).then(p => p.items.map(item => ({ value: item.id, label: item.title })))
        : linkKind === 'knowledge_item'
          ? knowledgeApi.list(params).then(p => p.items.map(item => ({ value: item.id, label: item.title })))
          : knowledgeApi.search({ query, object_types: [linkKind], max_results: 20 })
            .then(p => p.items.map(item => ({ value: item.object_id, label: item.title })))
      void request.then(rows => { if (!cancelled) setSearchResults(rows) })
        .catch(() => { if (!cancelled) setSearchFailed(true) })
        .finally(() => { if (!cancelled) setSearching(false) })
    }, 250)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [activeSpaceId, linkKind, searchQuery, searchAttempt])

  // The editor is contenteditable, so the browser's own selection is the
  // selection — no extra plumbing through the shared RichTextEditor, which
  // every other surface would then carry for one caller's benefit.
  useEffect(() => {
    setSelection('')
    if (loading || note?.id !== noteId) return
    function onSelectionChange() {
      const nativeSelection = window.getSelection()
      const range = nativeSelection?.rangeCount === 1 ? nativeSelection.getRangeAt(0) : null
      const surface = bodyRef.current?.querySelector('.rich-text-editor-surface')
      if (!range || range.collapsed || !surface?.contains(range.commonAncestorContainer)
        || document.activeElement?.matches('input, textarea')) {
        setSelection('')
        return
      }
      // Embedded previews and live query rows belong to their source objects.
      const includesPreview = Array.from(surface.querySelectorAll('[contenteditable="false"]'))
        .some(preview => range.intersectsNode(preview))
      const text = includesPreview ? '' : nativeSelection?.toString().trim() ?? ''
      setSelection(text.length > 1 ? text : '')
    }
    document.addEventListener('selectionchange', onSelectionChange)
    return () => document.removeEventListener('selectionchange', onSelectionChange)
  }, [loading, note?.id, noteId])

  // Dismiss the open status-bar panel on outside click / Escape.
  useEffect(() => {
    if (!panel) return
    function onPointerDown(e: MouseEvent) {
      if (statusBarRef.current && !statusBarRef.current.contains(e.target as Node)) setPanel(null)
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') setPanel(null)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [panel])

  const duplicateLink = links.some(link => link.source_id === note?.id &&
    link.target_id === linkTargetId && link.target_type === linkKind && link.link_type === linkType)

  async function addLink() {
    if (linking || duplicateLink) return
    if (!note || !linkTargetId) {
      toast.error('Pick something to link to')
      return
    }
    setLinking(true)
    try {
      await notesApi.createLink(note.id, {
        target_type: linkKind as EntityLink['target_type'],
        target_id: linkTargetId,
        link_type: linkType,
      })
      setLinkTargetId('')
      toast.success('Link added')
      await loadLinks(note.id)
    } catch (e) {
      toast.error(errMsg(e))
    } finally {
      setLinking(false)
    }
  }

  async function runSelectionAction(actionId: NoteSystemActionId) {
    if (!note || !selection) return
    setActionBusy(actionId)
    try {
      if (actionId === 'note.promote_to_knowledge') {
        await notesApi.promote(note.id, { content: selection })
        // A proposal, not an item — promotion does not bypass the review gate.
        toast.success('Promotion proposed for review')
      } else if (actionId === 'note.raise_as_question') {
        if (!note.primary_project_id) {
          toast.error('Move this note into a project before raising a question from it')
          return
        }
        await inquiryApi.raiseFromNote(note.primary_project_id, {
          note_object_id: note.id,
          statement: selection,
        })
        toast.success('Question raised and linked to this note')
      } else {
        // Linking needs a target, so this opens the picker with the passage in
        // hand rather than guessing what the user meant to link it to.
        setPanel('links')
      }
    } catch (e) {
      toast.error(errMsg(e))
    } finally {
      setActionBusy(null)
    }
  }

  async function removeLink(linkId: string) {
    if (!note) return
    try {
      await notesApi.deleteLink(note.id, linkId)
      await loadLinks(note.id)
    } catch (e) {
      toast.error(errMsg(e))
    }
  }

  function renderEndpoint(type: string, id: string, title?: string | null) {
    const fallback = titleById.get(id)
    const label = title ?? fallback ?? `${type} · ${id.slice(0, 8)}`
    if (type === 'note' || type === 'knowledge_item') {
      const section = type === 'note' ? 'notes' : 'wiki'
      const path = `/knowledge/${section}/${encodeURIComponent(id)}`
      return <Link to={resolveRelatedPath?.(path) ?? path} onClick={() => setPanel(null)} className="underline-offset-2 hover:underline">{label}</Link>
    }
    return <span>{label}</span>
  }

  const showMissingBlock = useCallback(() => {
    toast.error(t('knowledge_ui.block_link.missing'))
  }, [t])

  async function copyBlockLink(blockId: string, pinned = false) {
    const blocks = note ? normalizeNoteDocument(note).content : undefined
    if (!Array.isArray(blocks) || !blocks.some(block => block?.attrs?.blockId === blockId)) {
      toast.error(t('knowledge_ui.block_link.save_first'))
      return
    }
    const url = new URL(window.location.href)
    url.hash = noteBlockHash(blockId, pinned ? note?.version : null)
    try {
      await navigator.clipboard.writeText(url.href)
      toast.success(t('knowledge_ui.block_link.copied'))
    } catch {
      toast.error(t('knowledge_ui.block_link.copy_failed'))
    }
  }

  const usesSearch = SEARCHED_TARGET_KINDS.includes(linkKind) || Boolean(searchQuery.trim())
  const targetChoices = usesSearch
    ? searchResults.filter(item => linkKind !== 'note' || item.value !== note?.id)
    : linkKind === 'note'
      ? noteOptions.filter(n => n.id !== note?.id).map(n => ({ value: n.id, label: n.title }))
      : wikiOptions.map(w => ({ value: w.id, label: w.title }))
  // "None available" is wrong before a search has been typed — the list is
  // empty because nothing was asked for, not because nothing matched.
  const targetPlaceholder = targetChoices.length
    ? 'Select…'
    : usesSearch
      ? (searching ? 'Searching…' : searchFailed ? t('knowledge_ui.overview.link_search_failed') : searchQuery.trim() ? 'No matches' : 'Type to search')
      : 'Type to search'

  function togglePanel(next: Exclude<StatusPanel, null>) {
    setPanel(cur => {
      const opening = cur !== next
      if (opening && next === 'history' && note) void loadHistory(note.id)
      return opening ? next : null
    })
  }

  // Keep the editor mounted across note switches: only fall back to the skeleton
  // on the very first load (no note yet). When switching, the previous note stays
  // visible (dimmed) until the new one arrives — no jarring unmount/remount.
  if (!note) {
    if (loading) {
      return (
        <div className="flex h-full flex-col">
          <div className="flex-1 min-h-0 overflow-y-auto">
            <div className="w-full px-4 py-5 sm:px-6 space-y-4">
              <Skeleton className="h-9 w-2/3" />
              <Skeleton className="h-48 w-full" />
            </div>
          </div>
        </div>
      )
    }
    return (
      <div className="flex h-full items-center justify-center p-8 text-center text-sm text-muted-foreground">
        {!activeSpaceId
          ? 'Select an operational space to inspect this note.'
          : notFound
            ? 'Note not found.'
            : 'Unable to load this note.'}
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col bg-background">
      <div data-note-scroll-pane className="flex-1 min-h-0 overflow-y-auto">
        <div className={cn('flex min-h-full w-full flex-col gap-1 px-4 py-5 sm:px-6', reading && 'mx-auto max-w-6xl')}>
          {reading ? <h1 className="break-words text-3xl font-semibold tracking-tight">{title || t('knowledge_ui.note_input.untitled')}</h1> : <input
            value={title}
            disabled={note.id !== noteId || loading || historyBusy}
            onChange={e => {
              titleRef.current = e.target.value
              setTitle(e.target.value)
              recordEdit(e.target.value)
            }}
            placeholder="Untitled note"
            aria-label="Note title"
            className="w-full bg-transparent text-3xl font-semibold tracking-tight text-foreground outline-none placeholder:text-muted-foreground/60"
          />}
          <FocusAreaField
            compact
            targetKind="object"
            targetId={note.id}
            focusAreaId={note.focus_area_id}
            canEdit={note.current_user_can_classify === true}
            onChanged={(focusAreaId) => {
              const updated = { ...note, focus_area_id: focusAreaId }
              noteCacheRef.current.set(updated.id, updated)
              setNote(updated)
              onNoteResolved(updated)
            }}
          />
          {note.updated_by_run_id && note.version > 1 && saveState === 'saved' && !drafts.current.has(note.id) && (
            <div className="mt-4">
              <AiEditBanner runId={note.updated_by_run_id} busy={historyBusy} onUndo={() => void rollback(note.id, note.version - 1)} />
            </div>
          )}
          {note.id === noteId && draftStorageFailed && (
            <p role="status" className="mt-3 text-sm text-destructive">{t('knowledge_ui.notes_edit.storage_failed')}</p>
          )}
          {note.id === noteId && draftStatus === 'recovered' && (
            <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
              <span role="status">{t('knowledge_ui.notes_edit.recovered')}</span>
              <Button size="sm" variant="outline" onClick={() => void performSave()}>{t('knowledge_ui.notes_edit.save_draft')}</Button>
            </div>
          )}
          {note.id === noteId && draftStatus === 'conflict' && (
            <section className="mt-4 space-y-3 rounded-md border border-border bg-muted/40 p-3 text-sm"
              aria-label={t('knowledge_ui.notes_edit.conflict')}>
              <p role="status" className="font-medium">{t('knowledge_ui.notes_edit.conflict')}</p>
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" variant="outline" disabled={review === 'loading'} onClick={() => void reviewLatest(note.id)}>
                  {t('knowledge_ui.notes_edit.review')}
                </Button>
                <Button size="sm" variant="outline" onClick={() => void copyText(
                  [titleRef.current, editorRef.current?.getPlainText()].filter(Boolean).join('\n\n'),
                )}>
                  {t('knowledge_ui.notes_edit.copy_draft')}
                </Button>
              </div>
              {review === 'loading' && <p role="status">{t('knowledge_ui.notes_edit.loading')}</p>}
              {review === 'error' && <p role="alert">{t('knowledge_ui.notes_edit.load_failed')}</p>}
              {review && typeof review !== 'string' && (
                <>
                  <div className="max-h-52 overflow-auto rounded-md border border-border bg-background p-3">
                    <p className="text-xs text-muted-foreground">{t('knowledge_ui.notes_edit.version', { version: review.version })}</p>
                    <h2 className="my-1 break-words font-semibold">{review.title}</h2>
                    <p className="whitespace-pre-wrap break-words">{review.plain_text}</p>
                  </div>
                  <p className="text-muted-foreground">{t('knowledge_ui.notes_edit.merge_help')}</p>
                  <Button size="sm" onClick={() => saveMergedDraft(review)}>{t('knowledge_ui.notes_edit.merge_retry')}</Button>
                </>
              )}
            </section>
          )}
          <div inert={note.id !== noteId || loading || historyBusy} ref={bindBodyNoteLinks} className="mt-2 flex flex-1 flex-col">
            <NoteBlockReferenceScope.Provider value={note.id === noteId && !loading ? referenceScope : null}>
              {invalidPinnedLink && <p role="alert" className="text-sm text-destructive">
                {t('knowledge_ui.block_reference.invalid_version')}
              </p>}
              {routePointer?.version != null && <NoteBlockPreview pointer={routePointer} showOrigin={false} />}
              <RichTextEditor
                ref={editorRef}
                initialContent={editorDocument}
                noteTools={{
                  scope: note.id, reading, openNotes,
                  onReadingChange: next => setReadingNoteId(next ? noteId : null),
                }}
                targetBlockId={note.id === noteId && !loading && routeHash?.startsWith('#note-block-')
                  ? new URLSearchParams(`id=${routeHash.slice('#note-block-'.length)}`).get('id') ?? undefined
                  : undefined}
                inlineNoteLinks={note.id === noteId && activeSpaceId && !loading
                  ? { scope: `${activeSpaceId}/${noteId}`, search: searchInlineNotes, loadBlocks: loadInlineBlocks }
                  : undefined}
                onNoteLinkGesture={handleBodyNoteLink}
                onMissingBlock={showMissingBlock}
                onCopyBlockLink={note.id === noteId && !loading ? copyBlockLink : undefined}
                variant="page"
                className="flex-1"
                onChange={() => recordEdit()}
              />
            </NoteBlockReferenceScope.Provider>
          </div>
          {/* The actions the registry declares for a `note`, scoped to the
              selection. A note usually holds several ideas, so acting on the
              whole note would promote all of them as one item. */}
          {selection && (
            <div className="sticky bottom-2 mt-3 flex flex-wrap items-center gap-2 rounded-md border border-border bg-card p-2 shadow-sm">
              <span className="truncate text-xs text-muted-foreground" title={selection}>
                “{selection.length > 60 ? `${selection.slice(0, 60)}…` : selection}”
              </span>
              {NOTE_SELECTION_ACTIONS.map(action => (
                <Button
                  key={action.id}
                  size="sm"
                  variant="outline"
                  disabled={actionBusy !== null}
                  onClick={() => void runSelectionAction(action.id)}
                >
                  {actionBusy === action.id ? 'Working…' : action.label}
                </Button>
              ))}
            </div>
          )}
        </div>
      </div>

      <div ref={statusBarRef} className="relative shrink-0 border-t border-border bg-card/50">
        {panel === 'links' && (
          <StatusPanelShell title="Links" onClose={() => setPanel(null)}>
            <div className="max-h-[30vh] space-y-2 overflow-y-auto">
              {links.length === 0 && <p className="text-sm text-muted-foreground">No outgoing links.</p>}
              {links.map(l => (
                <div key={l.id} className="flex items-center justify-between gap-2 text-sm">
                  <div className="flex min-w-0 items-center gap-2">
                    <Badge variant="outline">{l.link_type}</Badge>
                    <span className="text-muted-foreground">→</span>
                    {renderEndpoint(l.target_type, l.target_id, l.target_title)}
                  </div>
                  <Button variant="ghost" size="sm" onClick={() => removeLink(l.id)} aria-label="Remove link">
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              ))}
            </div>

            <div className="mt-3 space-y-2 border-t border-border pt-3">
              <div className="flex items-end gap-2">
                <div className="w-[110px] shrink-0">
                  <Label className="text-xs">Kind</Label>
                  <Select
                    size="sm"
                    dropUp
                    value={linkKind}
                    onChange={v => {
                      setLinkKind(v as NoteLinkTargetType)
                      setLinkTargetId('')
                      setSearchQuery('')
                    }}
                    options={TARGET_KIND_OPTIONS}
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <Label className="text-xs">Target</Label>
                  <Select
                    size="sm"
                    dropUp
                    value={linkTargetId}
                    onChange={setLinkTargetId}
                    options={[{ value: '', label: targetPlaceholder }, ...targetChoices]}
                  />
                </div>
              </div>
              <input
                  className="w-full rounded-md border border-input bg-background px-2 py-1 text-sm"
                  placeholder={`Search ${TARGET_KIND_LABELS[linkKind].toLowerCase()}s…`}
                  value={searchQuery}
                  onChange={e => { setLinkTargetId(''); setSearchQuery(e.target.value) }}
                  aria-label={`Search ${TARGET_KIND_LABELS[linkKind].toLowerCase()}s`}
              />
              {searchFailed && <Button size="sm" variant="outline" onClick={() => setSearchAttempt(attempt => attempt + 1)}>{t('pagination.retry')}</Button>}
              <div className="flex items-end gap-2">
                <div className="min-w-0 flex-1">
                  <Label className="text-xs">Relation</Label>
                  <Select size="sm" dropUp value={linkType} onChange={v => setLinkType(v as NoteLinkType)} options={LINK_TYPE_OPTIONS} />
                </div>
                <Button size="sm" variant="outline" onClick={addLink} disabled={linking || !linkTargetId || duplicateLink}>
                  Add link
                </Button>
              </div>
              {duplicateLink && <p role="status" className="text-sm text-muted-foreground">{t('knowledge_ui.overview.duplicate_link')}</p>}
            </div>
          </StatusPanelShell>
        )}

        {panel === 'backlinks' && (
          <StatusPanelShell title="Backlinks" onClose={() => setPanel(null)}>
            <div className="max-h-[40vh] space-y-2 overflow-y-auto">
              {note.id === noteId && !loading && <NoteBlockBacklinks key={`${activeSpaceId}/${note.id}`} noteId={note.id} hasNoteLinks={backlinks.length > 0} resolvePath={resolveRelatedPath} onNavigate={() => setPanel(null)} />}
              {backlinks.map(l => (
                <div key={l.id} className="flex items-center gap-2 text-sm">
                  {renderEndpoint(l.source_type, l.source_id, l.source_title)}
                  <span className="text-muted-foreground">→</span>
                  <Badge variant="outline">{l.link_type}</Badge>
                  <span className="text-muted-foreground">this note</span>
                </div>
              ))}
            </div>
          </StatusPanelShell>
        )}

        {panel === 'graph' && note.id === noteId && !loading && (
          <StatusPanelShell title={t('knowledge_ui.relation_graph.title')} onClose={() => setPanel(null)} wide>
            <NoteRelationGraph key={note.id} noteId={note.id} resolvePath={resolveRelatedPath} onNavigate={() => setPanel(null)} />
          </StatusPanelShell>
        )}

        {panel === 'shares' && (
          <StatusPanelShell title="Shared with" onClose={() => setPanel(null)}>
            <div className="max-h-[40vh] space-y-2 overflow-y-auto">
              {shares.length === 0 && (
                <p className="text-sm text-muted-foreground">
                  Only this note's own project can read it.
                </p>
              )}
              {shares.map(share => (
                <div key={share.project_id} className="flex items-center justify-between gap-2 text-sm">
                  <div className="min-w-0">
                    <span className="truncate">{share.project_name ?? share.project_id.slice(0, 8)}</span>
                    <span className="block text-xs text-muted-foreground">Shared {fmt(share.created_at)}</span>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={revokingProjectId !== null}
                    onClick={() => void revokeShare(share.project_id, share.project_name)}
                  >
                    {revokingProjectId === share.project_id ? 'Removing…' : 'Stop sharing'}
                  </Button>
                </div>
              ))}
              {shares.length > 0 && (
                <p className="border-t border-border pt-2 text-xs text-muted-foreground">
                  These projects can read this note. Stopping a share also removes
                  the note from that project's folders.
                </p>
              )}
            </div>
          </StatusPanelShell>
        )}

        {panel === 'history' && (
          <StatusPanelShell title="History" onClose={() => setPanel(null)}>
            <div className="max-h-[50vh] overflow-y-auto">
              <NoteRevisionHistory
                revisions={revisions}
                currentVersion={note.version}
                busy={historyBusy || saveState === 'saving'}
                onRollback={toVersion => void rollback(note.id, toVersion)}
              />
            </div>
          </StatusPanelShell>
        )}

        <div className="flex min-h-10 flex-wrap items-center gap-x-3 px-3 py-1 text-xs sm:px-4">
          <div className="flex min-w-0 items-center gap-2 text-muted-foreground">
            <span className="hidden truncate sm:inline">Updated {fmt(note.updated_at)}</span>
          </div>
          <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-1">
            <StatusChip
              active={panel === 'links'}
              onClick={() => togglePanel('links')}
              icon={<Link2 className="size-3.5" />}
              label="Links"
              count={links.length}
            />
            <StatusChip
              active={panel === 'backlinks'}
              onClick={() => togglePanel('backlinks')}
              icon={<CornerDownLeft className="size-3.5" />}
              label="Backlinks"
              count={backlinks.length}
            />
            <Button size="sm" variant="ghost" className="h-7 gap-1.5 px-2 text-xs"
              aria-expanded={panel === 'graph'} onClick={() => togglePanel('graph')}>
              <Network className="size-3.5" />
              {t('knowledge_ui.relation_graph.title')}
            </Button>
            {/* Only once a note actually reaches beyond its own project. A
                zero here would be noise on every note in the system. */}
            {shares.length > 0 && (
              <StatusChip
                active={panel === 'shares'}
                onClick={() => togglePanel('shares')}
                icon={<Share2 className="size-3.5" />}
                label="Shared"
                count={shares.length}
              />
            )}
            <HistoryChip active={panel === 'history'} onClick={() => togglePanel('history')} />
            {draftStatus !== 'conflict' && (
              <div className="flex items-center whitespace-nowrap border-l border-border pl-1">
                <SaveStatusIndicator state={saveState} onRetry={() => { void performSave() }} />
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

/** A status-bar chip that toggles an upward panel; shows a live count badge. */
function StatusChip({
  active, onClick, icon, label, count,
}: {
  active: boolean
  onClick: () => void
  icon: ReactNode
  label: string
  count: number
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        'inline-flex items-center gap-1.5 rounded-md px-2 py-1 transition-colors',
        active ? 'bg-primary/10 text-accent-foreground' : 'text-muted-foreground hover:bg-accent hover:text-foreground',
      )}
    >
      {icon}
      <span>{label}</span>
      <span
        className={cn(
          'min-w-4 rounded-full px-1 text-center text-[10px] font-semibold',
          count > 0 ? 'bg-primary/15 text-accent-foreground' : 'bg-muted text-muted-foreground',
        )}
      >
        {count}
      </span>
    </button>
  )
}

/** The floating panel that rises from a status-bar chip. */
function StatusPanelShell({
  title, onClose, children, wide = false,
}: {
  title: string
  onClose: () => void
  children: ReactNode
  wide?: boolean
}) {
  return (
    <div className={cn(
      'absolute bottom-[calc(100%+0.5rem)] right-2 z-30 overflow-hidden rounded-lg border border-border bg-card shadow-lg sm:right-4',
      wide ? 'w-[min(38rem,calc(100%-1rem))] sm:w-[min(38rem,calc(100%-2rem))]' : 'w-[min(26rem,calc(100vw-1.5rem))]',
    )}>
      <div className="flex items-center justify-between border-b border-border px-3 py-2">
        <span className="text-xs font-semibold text-foreground">{title}</span>
        <button
          type="button"
          onClick={onClose}
          aria-label={`Close ${title} panel`}
          className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X className="size-3.5" />
        </button>
      </div>
      <div className={cn('p-3', wide && 'max-h-[55dvh] overflow-y-auto')}>{children}</div>
    </div>
  )
}
