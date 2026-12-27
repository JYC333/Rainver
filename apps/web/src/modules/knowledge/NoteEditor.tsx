import { noteMetadataApi } from '../../api/noteMetadata'
import { NotePropertiesCard } from "./NotePropertiesCard"
import { refusalCode } from '../../api/transport'
import { NOTE_BODY_SCHEMA_VERSION, noteBodyUsesNewSchema } from '@rainver/reader-document'
import { formatDateTime } from '../../i18n/format'
import { accessRefusal, lookupNoteAccess } from './noteAccess'
import { useNoteAccessRefresh, type ReadAccess } from './BackgroundNoteChecks'
import { useNoteDock } from '../../components/editor/NoteDock'
import { bodyNoteLink, NoteLinkHover, NoteExcerpt } from '../../components/editor/NoteLinkHover'
import { useNoteRelations } from './PersonalNoteGraph'
import { PointerPreview } from '../../components/editor/NotePointer'
import { NoteBlockPreview, NoteBlockReferenceScope } from '../../components/editor/NoteBlockReference'
import { inlineBlockChoices } from '../../components/editor/inlineBlockChoices'
import { noteBlockHash, parseNoteBlockHash } from '../../components/editor/noteBlockReferenceLinks'
import i18n, { useAppTranslation } from '../../i18n'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { spacePath } from '../../core/spacePath'
import { SpaceLink as Link, useSpaceNavigate } from '../../core/spaceNav'
import { NoteRelationGraph } from './NoteRelationGraph'
import { NoteBlockBacklinks, PersonalBacklinks } from './NoteBlockBacklinks'
import { noteBodyLinks, type BodyLink } from './noteBodyLinks'
import { publishNoteChanged, subscribeNoteChanged } from '../../core/noteEvents'
import { BookOpen, CornerDownLeft, History, Link2, Network, PanelRight, PanelTop, Pencil, Share2, Trash2, X } from 'lucide-react'
import { createPortal } from 'react-dom'
import {
  DropdownMenuItem, DropdownMenuSeparator,
} from '../../components/ui/dropdown-menu'
import { phoneCompact } from '../../components/ui/phoneCompact'
import { NoteBarMenu, NoteDisplayMenu, pinToolbar, toolbarPinned, useEscape, type NoteBar } from './NoteBar'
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
import { noteDraftKey, readNoteDraft, writeNoteDraft, type NoteDraft, type NoteEdit } from './noteDraft'
import { useSpace } from '../../contexts/SpaceContext'
import { cn, errMsg } from '../../lib/utils'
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

type StatusPanel = 'outline' | 'links' | 'graph' | 'shares' | 'history' | null

function fmt(dt: string | null | undefined) {
  return dt ? formatDateTime(dt) : '—'
}

function canEditNote(note: Note) {
  return note.can_read_content !== false && note.current_user_can_edit !== false && note.status !== 'deleted'
    && (note.content_schema_version ?? 1) <= NOTE_BODY_SCHEMA_VERSION
}

interface NoteEditorProps {
  openNotes?: Array<Pick<Note, 'id' | 'title'>>
  /** The note to edit. Which note is open is the surface's decision. Do not
   * read the route here. */
  noteId: string
  /** Immutable source for independently mounted workbench tabs. */
  sourceSpaceId?: string
  onGraph?: () => void
  /** The surface's own bar above the note. The editor puts its state and tools there instead of the bar below the text. */
  bar?: NoteBar
  tabActive?: boolean
  onRestricted?: (id: string) => void
  onUnavailable?: (id: string) => void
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
 * The document column aligns the borderless title, body and incoming references.
 * The status bar opens supporting panels and provides a shortcut to the references.
 *
 * The component takes no position on where it is mounted: no `useParams`, no
 * `useOutletContext`. The surface may resolve related Notes within its scope.
 */
export default function NoteEditor(props: NoteEditorProps) {
  const space = useSpace()
  const activeSpaceId = props.sourceSpaceId ?? space.activeSpaceId
  const accountId = useCurrentUserId()
  return <ScopedNoteEditor key={JSON.stringify([accountId, activeSpaceId])} {...props} accountId={accountId} activeSpaceId={activeSpaceId} personalSpaceId={space.personalSpaceId} />
}

function ScopedNoteEditor({
  noteId, routeHash, resolveRelatedPath, onNoteResolved, accountId, activeSpaceId, personalSpaceId, openNotes, sourceSpaceId, onGraph, bar, tabActive = true, onUnavailable, onRestricted,
}: NoteEditorProps & { accountId: string | undefined; activeSpaceId: string | null; personalSpaceId?: string | null }) {
  const activeRef = useRef(tabActive)
  activeRef.current = tabActive
  const blocked = useRef(new Set<string>())
  const generation = useRef(new Map<string, number>())
  const verifyAccess = useRef<(id: string, ordinaryFullRead?: boolean, read?: ReadAccess) => Promise<void>>(async () => {})
  const verification = useRef(0)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const loadSeqRef = useRef(0)
  const [restricted, setRestricted] = useState<string | null>(null)
  const [epoch] = useState(sessionEpoch)
  const inScope = useCallback(() =>
    Boolean(activeSpaceId && (sourceSpaceId || apiSpaceId === activeSpaceId) && sessionEpoch() === epoch),
  [activeSpaceId, sourceSpaceId, epoch])
  const requestScope = useMemo(() => activeSpaceId ? { spaceId: activeSpaceId } : undefined, [activeSpaceId])
  const readEditor = useCallback((id: string) => notesApi.get(id, { ...requestScope, editor: sourceSpaceId ? true : 'project' }), [requestScope, sourceSpaceId])
  const routePointer = routeHash ? parseNoteBlockHash(noteId, routeHash) : null
  const historical = sourceSpaceId && /^#note-version-[1-9]\d{0,9}$/.test(routeHash ?? '') ? Number(routeHash?.slice(14)) : 0
  const invalidPinnedLink = routeHash?.startsWith('#note-version-') && !routePointer && !historical
  const [draftStatus, setDraftStatus] = useState<'recovered' | 'conflict' | 'retained' | 'rejected' | 'attachmentUnavailable' | null>(null)
  const [draftStorageFailed, setDraftStorageFailed] = useState(false)
  const [review, setReview] = useState<{ note: Note; text: string } | 'loading' | 'error' | null>(null)
  const drafts = useRef(new Map<string, NoteDraft>())
  const storedEditIds = useRef(new Map<string, string>())
  const draftKey = useCallback((id: string) => noteDraftKey(accountId, activeSpaceId, id), [accountId, activeSpaceId])

  const searchInlineNotes = useCallback(async (query: string, blocksOnly: boolean, signal: AbortSignal) => {
    if (!activeSpaceId || !inScope()) return []
    if (sourceSpaceId) {
      const page = await notesApi.mine(new URLSearchParams({ q: query }), signal)
      if (signal.aborted || !inScope()) return []
      return page.items.filter(item => item.id !== noteId && item.can_read_content).map(item => ({
        id: item.id, spaceId: item.space_id, version: item.version, label: item.title + ' · ' + item.space_name,
        href: spacePath(item.space_id, '/knowledge/notes/' + encodeURIComponent(item.id)),
      }))
    }
    const { items } = await notesApi.list({ status: 'active', limit: 20, ...(query ? { q: query } : {}) },
      { spaceId: activeSpaceId, signal })
    if (!inScope() || signal.aborted) return []
    return items.filter(item => item.id !== noteId && item.space_id === activeSpaceId
      && (!blocksOnly || item.can_read_content)).map(item => ({
      id: item.id,
      label: item.title,
      href: spacePath(activeSpaceId, `/knowledge/notes/${encodeURIComponent(item.id)}`),
    }))
  }, [activeSpaceId, noteId, inScope, sourceSpaceId])

  const searchNoteTags = useCallback((query: string, signal: AbortSignal) =>
    activeSpaceId ? noteMetadataApi.tags(activeSpaceId, query, signal) : Promise.resolve([]), [activeSpaceId])

  const loadInlineBlocks = useCallback(async (id: string, signal: AbortSignal, target?: string) => {
    const spaceId = sourceSpaceId && target ? target : activeSpaceId
    if (!spaceId || !inScope()) return []
    const source = await notesApi.get(id, { spaceId, signal, editor: true })
    if (!inScope() || signal.aborted || source.id !== id || source.space_id !== spaceId || source.can_read_content === false || source.status !== 'active') return []
    return inlineBlockChoices(source.content_json).map(row => ({ ...row, version: source.version }))
  }, [activeSpaceId, inScope, sourceSpaceId])

  const [note, setNote] = useState<Note | null>(null)
  const [loading, setLoading] = useState(true)
  const [notFound, setNotFound] = useState(false)
  const [readingNoteId, setReadingNoteId] = useState<string | null>(null)
  const readOnly = Boolean(note && !canEditNote(note))
  const reading = readOnly || readingNoteId === noteId
  const navigate = useSpaceNavigate()
  const dock = useNoteDock()
  const beside = dock?.panel && typeof dock.panel === 'object' && dock.panel.host === noteId ? dock.panel : null
  const sideHash = beside?.path.match(/#.*$/)?.[0] ?? ''
  const sideBlock = beside && sideHash ? parseNoteBlockHash(decodeURIComponent(beside.id), sideHash) : null
  const handleBodyNoteLink = useCallback((event: MouseEvent) => {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey
      || event.shiftKey || !inScope() || !activeSpaceId) return false
    const link = bodyNoteLink(event.target, activeSpaceId)
    if (!link) return false
    const { anchor, path } = link
    // ProseMirror asks on mouseup, before click. Claim the gesture there and
    // navigate on click so pointer and keyboard activation share one path.
    if (event.type === 'click') {
      event.preventDefault()
      event.stopPropagation()
      const destination = path + anchor.search + anchor.hash
      if (event.altKey && dock) dock.show({ path: path + anchor.hash, id: link.id, host: noteId })
      else navigate(resolveRelatedPath?.(destination) ?? destination)
    }
    return true
  }, [activeSpaceId, inScope, navigate, resolveRelatedPath, dock, noteId])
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
  // Stable while Read and Edit are toggled: embedded blocks and queries read again when it changes.
  const referencesCurrent = useCallback(() => mounted.current && activeRef.current && noteRef.current?.id === noteId && !blocked.current.has(noteId) && inScope(), [inScope, noteId, tabActive])
  const referenceScope = useMemo(() => activeSpaceId ? {
    personal: Boolean(sourceSpaceId), spaceId: activeSpaceId, isCurrent: referencesCurrent, hostNoteId: noteId, reading, personalSpaceId, projectId: note?.primary_project_id,
  } : null, [activeSpaceId, personalSpaceId, note?.primary_project_id, noteId, reading, referencesCurrent, sourceSpaceId])
  const [title, setTitle] = useState('')
  const [editorDocument, loadDocument] = useState<RichTextDocument>(() => emptyRichTextDocument())
  const [bodyLinks, setBodyLinks] = useState<BodyLink[]>([])
  const setEditorDocument = useCallback((doc: RichTextDocument) => {
    loadDocument(doc)
    setBodyLinks(noteBodyLinks(doc, activeSpaceId))
  }, [activeSpaceId])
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

  // Reopening a note can race its save read-back in either order. Retry a
  // stale snapshot once under the same access policy. The cache establishes
  // a version floor only, never permission to display the cached body.
  const readCurrentVersion = useCallback(async (id: string, valid: () => boolean, committed = 0) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await readEditor(id)
      if (!valid()) return
      if (result.space_id !== activeSpaceId || result.id !== id) throw new Error('Unexpected Note source')
      if (result.version >= Math.max(committed, noteCacheRef.current.get(id)?.version ?? 0)) return result
    }
    throw new Error(i18n.t('knowledge_ui.notes_edit.load_failed'))
  }, [activeSpaceId, readEditor])

  /**
   * The Note this editor's own save left, without fetching the body it has just sent. Only when the server said it
   * stored that very body, and the Note still stands at that version in the same format; the read itself is the
   * editor's access check. Undefined: anything else, so the whole Note is read.
   */
  const readSavedHead = useCallback(async (id: string, valid: () => boolean, committed: number, pending: NoteEdit): Promise<Note | undefined> => {
    const head = await notesApi.head(id, { ...requestScope, editor: sourceSpaceId ? true : 'project' })
    if (!valid() || head.id !== id || head.space_id !== activeSpaceId) return
    const saved: Note = { ...head, ...richTextSnapshotFromDocument(pending.document, pending.schemaVersion ?? 1) }
    return head.version === committed && canEditNote(saved) && (noteCacheRef.current.get(id)?.version ?? 0) <= committed
      && head.content_format === saved.content_format && head.content_schema_version === saved.content_schema_version ? saved : undefined
  }, [activeSpaceId, requestScope, sourceSpaceId])

  const [links, setLinks] = useState<EntityLink[]>([])
  const { result: network, retry } = useNoteRelations(sourceSpaceId && tabActive && note?.id === noteId ? noteId : undefined, notesApi.citations)
  const [linksState, setLinksState] = useState<'loading' | 'failed' | 'ready'>('loading')
  const failed = linksState === 'failed' || network === null
  const countsReady = linksState === 'ready' && (!sourceSpaceId || !!network)
  const authored = sourceSpaceId ? bodyLinks.filter(link => !link.blockNoteId &&
    !/\/(knowledge|projects\/[^/]+)\/notes\//.test(link.href)) : bodyLinks
  const outgoingCount = links.length + authored.length + (network?.outgoing.length ?? 0)
  const [backlinks, setBacklinks] = useState<EntityLink[]>([])
  const incomingCount = backlinks.length + (network?.incoming.length ?? 0)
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
  const [outlineSlot, setOutlineSlot] = useState<HTMLElement | null>(null)
  const [tools, setTools] = useState(toolbarPinned)
  const backlinksHeadingRef = useRef<HTMLHeadingElement>(null)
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
    if (!activeRef.current || blocked.current.has(id) || noteRef.current?.can_read_content === false) return
    const token = generation.current.get(id)
    try {
      const rows = await notesApi.shares(id, requestScope)
      if (inScope() && activeRef.current && generation.current.get(id) === token && noteRef.current?.id === id) setShares(rows)
    } catch {
      if (noteRef.current?.id === id && generation.current.get(id) === token) setShares([])
    }
  }, [inScope, requestScope])

  const revokeShare = useCallback(async (projectId: string, projectName: string | null) => {
    const current = noteRef.current
    if (!current) return
    setRevokingProjectId(projectId)
    try {
      const updated = await notesApi.revokeShare(current.id, projectId, undefined, requestScope)
      if (!inScope() || noteRef.current !== current) return
      onNoteResolved(updated)
      await loadShares(current.id)
      toast.success(`No longer shared with ${projectName ?? 'that project'}`)
    } catch (e) {
      if (inScope() && noteRef.current === current && accessRefusal(e)) return verifyAccess.current(current.id)
      toast.error(errMsg(e))
    } finally {
      setRevokingProjectId(null)
    }
  }, [inScope, loadShares, onNoteResolved, requestScope])

  const linkSequence = useRef(0)
  const loadLinks = useCallback(async (id: string) => {
    if (!activeRef.current || blocked.current.has(id) || noteRef.current?.can_read_content === false) return
    const sequence = ++linkSequence.current
    try {
      const [out, back] = await Promise.all([notesApi.links(id, requestScope), notesApi.backlinks(id, requestScope)])
      if (sequence !== linkSequence.current || !activeRef.current || !inScope() || noteRef.current?.id !== id) return
      // links() returns every link touching the note; keep only the outgoing ones here.
      setLinks(out.filter(l => l.source_type === 'note' && l.source_id === id))
      setBacklinks(back)
      setLinksState('ready')
    } catch (e) {
      if (sequence !== linkSequence.current || !inScope()) return
      setLinks([])
      setBacklinks([])
      setLinksState('failed')
      if (!sourceSpaceId) toast.error(errMsg(e))
    }
  }, [inScope, requestScope, sourceSpaceId])

  const persistDraft = useCallback((id: string, draft: NoteDraft | null) => {
    if (blocked.current.has(id) || sessionEpoch() !== epoch) return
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
    const token = generation.current.get(id)
    const valid = () => inScope() && !blocked.current.has(id) && generation.current.get(id) === token
    if (!valid()) return
    const options = requestScope
    let committedVersion = pending.committedVersion
    // Known only from this call's own receipt: a save picked up again later reads the whole Note.
    let storedAsSubmitted = false
    if (committedVersion === undefined) {
      const trimmedTitle = pending.title.trim()
      try {
        const receipt = await notesApi.updateReceipt(id, {
          ...(trimmedTitle ? { title: trimmedTitle } : {}),
          ...richTextSnapshotFromDocument(pending.document, pending.schemaVersion ?? 1),
          expect_version: pending.baseVersion,
        }, pending.editId, options)
        if (receipt.id !== id || receipt.space_id !== activeSpaceId) throw new Error('Unexpected Note save receipt')
        committedVersion = receipt.version
        storedAsSubmitted = receipt.stored_as_submitted === true
      } catch (error) {
        const code = refusalCode(error)
        if (valid() && error instanceof ApiRequestError && ((error.status === 409 && error.code === 'operation_conflict') || code === 'note_body_schema_unsupported')) {
          if (!activeRef.current) {
            markDraftConflict(id)
            throw error
          }
          const fresh = await readEditor(id)
          if (valid() && !canEditNote(fresh)) {
            await verifyAccess.current(id)
            return
          }
          if (valid() && (fresh.version > pending.baseVersion || code === 'note_body_schema_unsupported')) markDraftConflict(id)
        } else if (valid() && error instanceof ApiRequestError && error.status === 422) {
          const latest = drafts.current.get(id)
          if (latest?.pending?.editId === pending.editId && ownsDraft(id, latest)) {
            const rejected = latest.editId === pending.editId
              ? (code === 'note_attachment_unavailable' ? 'attachmentUnavailable' : 'rejected') : undefined
            persistDraft(id, { ...latest, pending: undefined, rejected })
            if (rejected && mounted.current && noteRef.current?.id === id) setDraftStatus(rejected)
          }
        }
        throw error
      }
      if (!valid()) return
      const latest = drafts.current.get(id)
      if (latest?.pending?.editId === pending.editId && ownsDraft(id, latest)) {
        persistDraft(id, { ...latest, pending: { ...pending, committedVersion } })
      }
    }
    if (!valid()) return
    // A background save already has the committed version. Keep the exact
    // submitted draft locally until activation reads back the canonical Note.
    const local = noteRef.current
    const updated = !activeRef.current && local?.id === id
      ? { ...local, ...richTextSnapshotFromDocument(pending.document, pending.schemaVersion ?? 1), version: committedVersion, title: pending.title.trim() || local.title }
      : (storedAsSubmitted ? await readSavedHead(id, valid, committedVersion, pending) : undefined)
        ?? (valid() ? await readCurrentVersion(id, valid, committedVersion) : undefined)
    if (!updated || !valid()) return
    if (updated.id !== id || updated.space_id !== activeSpaceId) throw new Error('Unexpected Note source')
    if (!canEditNote(updated)) {
      await verifyAccess.current(id)
      return
    }
    const latest = drafts.current.get(id)
    if (latest?.pending?.editId === pending.editId) {
      if (!ownsDraft(id, latest)) {
        drafts.current.delete(id)
      } else if (latest.editId === pending.editId) {
        persistDraft(id, null)
        // A blank title was omitted from the write. Reflect that only when
        // this exact draft settled, without reseeding the body or its caret.
        if (mounted.current && noteRef.current?.id === id && updated.version === committedVersion
          && !pending.title.trim() && updated.title.trim()) {
          setTitle(updated.title)
          if (activeRef.current) toast.info(i18n.t('knowledge_ui.notes_edit.title_retained'))
        }
      } else {
        persistDraft(id, {
          ...latest, pending: undefined, baseVersion: committedVersion,
          conflicted: updated.version !== committedVersion,
        })
      }
    }
    return { updated, committedVersion }
  }, [activeSpaceId, inScope, markDraftConflict, ownsDraft, persistDraft, requestScope, readEditor, readCurrentVersion, readSavedHead])

  const performSaveImpl = useCallback(() => {
    const current = noteRef.current
    if (!current || !canEditNote(current) || blocked.current.has(current.id)) return Promise.resolve()
    const id = current.id
    const token = generation.current.get(id)
    const valid = () => inScope() && !blocked.current.has(id) && generation.current.get(id) === token
    const run = saveChainRef.current.then(async () => {
      if (!valid() || restoringNotes.current.has(id) || savingNotes.current.has(id)) return
      savingNotes.current.add(id)
      try {
        // If a prior attempt is unresolved, settle it before saving newer text.
        while (valid()) {
          const draft = drafts.current.get(id)
          if (!draft || draft.conflicted || !ownsDraft(id, draft)) return
          if (draft.rejected) throw new Error()
          const pending = draft.pending ?? {
            editId: draft.editId, baseVersion: draft.baseVersion, schemaVersion: draft.schemaVersion, title: draft.title, document: draft.document,
          }
          if (!draft.pending) persistDraft(id, { ...draft, pending })
          const result = await readAfterSave(id, pending)
          if (!result || !valid()) return
          const { updated, committedVersion } = result
          const remaining = drafts.current.get(id)
          onNoteResolved(updated)
          if (sourceSpaceId) publishNoteChanged({ noteId: updated.id, projectId: updated.primary_project_id, reason: 'edit' })
          noteCacheRef.current.set(id, updated)
          if (noteRef.current?.id === id) {
            noteRef.current = updated
            setNote(updated)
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
        if (!valid()) return
        if (accessRefusal(error)) return verifyAccess.current(id)
        if (!drafts.current.get(id)?.conflicted && !drafts.current.get(id)?.rejected) toast.error(errMsg(error))
        throw error
      } finally {
        savingNotes.current.delete(id)
      }
    })
    saveChainRef.current = run.catch(() => undefined)
    return run
  }, [inScope, onNoteResolved, ownsDraft, persistDraft, readAfterSave, setEditorDocument, sourceSpaceId])

  const { state: saveState, setState: setSaveState, scheduleSave, performSave, cancelScheduledSave } =
    useAutosave(performSaveImpl, { flushKey: noteId, keyboardShortcut: tabActive })
  const saveStateRef = useRef(saveState)
  saveStateRef.current = saveState

  function recordEdit(nextTitle?: string) {
    const current = noteRef.current
    if (blocked.current.has(noteId) || current?.id !== noteId || !canEditNote(current) || loading || restoringNotes.current.has(current.id) || !inScope()) return
    const previous = drafts.current.get(current.id)
    const document = nextTitle !== undefined && previous ? previous.document
      : editorRef.current?.getSnapshot().content_json ?? editorDocumentRef.current
    if (nextTitle === undefined) {
      const next = noteBodyLinks(document, activeSpaceId)
      if (next.length !== bodyLinks.length || next.some((link, i) => link.href !== bodyLinks[i].href
        || link.text !== bodyLinks[i].text || link.blockNoteId !== bodyLinks[i].blockNoteId)) setBodyLinks(next)
    }
    persistDraft(current.id, {
      editId: crypto.randomUUID(),
      baseVersion: previous?.baseVersion ?? current.version,
      schemaVersion: previous ? previous.schemaVersion ?? 1 : NOTE_BODY_SCHEMA_VERSION,
      title: nextTitle ?? titleRef.current,
      document,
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
    const editable = canEditNote(n)
    const stored = n.can_read_content === false ? null : readNoteDraft(draftKey(n.id))
    if (stored && !drafts.current.has(n.id)) storedEditIds.current.set(n.id, stored.editId)
    const draft = editable ? drafts.current.get(n.id) ?? stored : null
    if (draft) {
      const conflicted = Boolean(draft.conflicted || (!draft.pending && draft.baseVersion !== n.version) ||
        ((draft.schemaVersion ?? 1) < NOTE_BODY_SCHEMA_VERSION && noteBodyUsesNewSchema(n.content_json ?? {})))
      drafts.current.set(n.id, { ...draft, conflicted })
      setDraftStatus(conflicted ? 'conflict' : draft.rejected ?? 'recovered')
    } else {
      setDraftStatus(!editable && (stored || drafts.current.has(n.id)) ? 'retained' : null)
    }
    if (!editable) cancelScheduledSave()
    setDraftStorageFailed(Boolean(drafts.current.has(n.id) && stored?.editId !== drafts.current.get(n.id)?.editId))
    setReview(null)
    noteRef.current = n
    setNote(n)
    setTitle(draft?.title ?? n.title)
    setEditorDocument(draft?.document ?? normalizeNoteDocument(n))
    setSaveState(draft?.rejected && !draft.conflicted ? 'error' : draft ? 'dirty' : 'saved')
    setNotFound(false)
    setRevisions(null)
  }, [cancelScheduledSave, draftKey, setSaveState, setEditorDocument])

  // Fence queued and in-flight writes synchronously. A subsequent successful
  // GET may restore the editor, but never resumes a failed write automatically.
  const restrict = useCallback((id: string) => {
    generation.current.set(id, (generation.current.get(id) ?? 0) + 1)
    blocked.current.add(id)
    noteCacheRef.current.delete(id)
    if (id !== noteId) return
    verification.current++
    cancelScheduledSave()
    linkSequence.current++
    noteRef.current = null
    setNote(null)
    setLoading(false)
    setRestricted(id)
    setTitle('')
    setEditorDocument(emptyRichTextDocument())
    setPanel(null)
    setHistoryBusy(false)
    setSelection('')
    setReview(null)
    setRevisions(null)
    setShares([])
    setLinks([])
    setBacklinks([])
    onRestricted?.(id)
  }, [noteId, cancelScheduledSave, setEditorDocument, onRestricted])

  const clearDraft = useCallback((id: string) => {
    drafts.current.delete(id)
    storedEditIds.current.delete(id)
    writeNoteDraft(draftKey(id), null)
  }, [draftKey])

  const confirmLoss = useCallback((id: string) => {
    setNotFound(true)
    onUnavailable?.(id)
  }, [onUnavailable])

  verifyAccess.current = async (id, ordinaryFullRead, read) => {
    if (!activeSpaceId || !inScope() || !mounted.current) return
    restrict(id)
    if (id !== noteId) return
    const seq = loadSeqRef.current
    const attempt = verification.current
    const edit = readNoteDraft(draftKey(id))?.editId
    const current = () => inScope() && seq === loadSeqRef.current && attempt === verification.current
    try {
      const fullRead = ordinaryFullRead ?? Boolean(await (read ? read() : lookupNoteAccess(activeSpaceId, id)))
      if (!current() || readNoteDraft(draftKey(id))?.editId !== edit) return
      if (!fullRead) {
        clearDraft(id)
        if (sourceSpaceId) return confirmLoss(id)
      }
      if (!activeRef.current) return
      // A failed write and an empty personal lookup can still leave Project
      // read access. Only the scoped detail read can resolve that distinction.
      let fresh: Note
      try {
        fresh = await readEditor(id)
      } catch (error) {
        if (!fullRead && current() && accessRefusal(error)) confirmLoss(id)
        return
      }
      if (!current() || !activeRef.current || fresh.id !== id || fresh.space_id !== activeSpaceId || (sourceSpaceId && fresh.can_read_content === false)) return
      blocked.current.delete(id)
      setRestricted(null)
      seedFromNote(fresh)
      onNoteResolved(fresh)
      void loadLinks(id)
      void loadShares(id)
    } catch { /* Keep the draft sealed until a successful retry. */ }
  }

  const loadHistory = useCallback(async (id: string) => {
    const seq = loadSeqRef.current
    const version = noteRef.current?.version
    const isCurrent = () => seq === loadSeqRef.current && noteRef.current?.id === id && noteRef.current.version === version
    try {
      const history = await notesApi.revisions(id, undefined, requestScope)
      if (isCurrent()) setRevisions(history)
    } catch (e) {
      if (isCurrent() && accessRefusal(e)) return verifyAccess.current(id)
      if (isCurrent()) toast.error(errMsg(e))
    }
  }, [])

  // The open history follows the note: every save adds a version to it.
  const openNoteId = note?.id
  const openNoteVersion = note?.version
  useEffect(() => {
    if (panel === 'history' && openNoteId) void loadHistory(openNoteId)
  }, [panel, openNoteId, openNoteVersion, loadHistory])

  const rollback = useCallback(async (id: string, toVersion: number) => {
    const current = noteRef.current
    if (current?.id !== id || !canEditNote(current) || !inScope() || savingNotes.current.has(id) || restoringNotes.current.has(id)) return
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
      const restored = await notesApi.rollback(id, toVersion, current.version, undefined, requestScope)
      if (!isCurrent() || restored.id !== id || restored.space_id !== activeSpaceId) {
        noteCacheRef.current.delete(id)
        return
      }
      if (sourceSpaceId && restored.can_read_content === false) return verifyAccess.current(id)
      onNoteResolved(restored)
      noteCacheRef.current.set(restored.id, restored)
      seedFromNote(restored)
      toast.success(`Restored version ${toVersion} as version ${restored.version}`)
    } catch (e) {
      if (isCurrent()) {
        if (accessRefusal(e)) return verifyAccess.current(id)
        toast.error(errMsg(e))
        try {
          const fresh = await readEditor(id)
          if (isCurrent() && fresh.id === id && fresh.space_id === activeSpaceId) {
            if (sourceSpaceId && fresh.can_read_content === false) return verifyAccess.current(id)
            noteCacheRef.current.set(id, fresh)
            seedFromNote(fresh)
            onNoteResolved(fresh)
            await loadHistory(id)
          }
        } catch (error) {
          if (isCurrent() && accessRefusal(error)) await verifyAccess.current(id)
        }
      }
    } finally {
      restoringNotes.current.delete(id)
      if (isCurrent()) setHistoryBusy(false)
    }
  }, [activeSpaceId, cancelScheduledSave, inScope, onNoteResolved, persistDraft, seedFromNote, setSaveState, loadHistory, requestScope, readEditor, sourceSpaceId])

  // Refresh a note shown from cache, in the background. Only applies the result
  // when it's safe — same note, no pending local edits — and only touches the
  // editor body if the content actually changed (to avoid resetting the cursor).
  const revalidate = useCallback(async (id: string) => {
    if (!activeRef.current || !activeSpaceId || !inScope() || blocked.current.has(id)) return
    const attempt = ++verification.current
    const seq = loadSeqRef.current
    let fresh: Note
    try {
      fresh = await readEditor(id)
    } catch (error) {
      if (inScope() && seq === loadSeqRef.current && attempt === verification.current && accessRefusal(error))
        await verifyAccess.current(id)
      return
    }
    if (!inScope() || attempt !== verification.current || fresh.space_id !== activeSpaceId || fresh.id !== id
      || seq !== loadSeqRef.current || noteRef.current?.id !== id || restoringNotes.current.has(id)
      || fresh.version < noteRef.current.version) return
    if (sourceSpaceId && fresh.can_read_content === false) return verifyAccess.current(id)
    noteCacheRef.current.set(fresh.id, fresh)
    const currentVersion = noteRef.current.version
    if (!canEditNote(fresh)) {
      generation.current.set(id, (generation.current.get(id) ?? 0) + 1)
      seedFromNote(fresh)
      onNoteResolved(fresh)
      return
    }
    if (!canEditNote(noteRef.current)) {
      seedFromNote(fresh)
      onNoteResolved(fresh)
      return
    }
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
    if (fresh.version !== currentVersion && JSON.stringify(freshDoc) !== currentJson) setEditorDocument(freshDoc)
  }, [activeSpaceId, inScope, markDraftConflict, onNoteResolved, setEditorDocument, readEditor, seedFromNote, sourceSpaceId])

  // Only the latest load applies. The editor stays mounted across a switch.
  // A slow read for the note left behind must not replace the one switched to.
  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current
    const token = generation.current.get(noteId)
    const sameLoad = () => seq === loadSeqRef.current && inScope()
    const isCurrent = () => sameLoad() && generation.current.get(noteId) === token
    verification.current++
    setRestricted(null)
    if (!noteId || !activeSpaceId) {
      setNote(null)
      setLoading(false)
      return
    }
    setPanel(null)
    setReadingNoteId(null)
    setHistoryBusy(false)
    setLinksState('loading')
    // Clear the previous note's links so stale counts don't linger mid-switch.
    setLinks([])
    setBacklinks([])
    setShares([])

    // Cache hit → render instantly, then revalidate quietly in the background.
    const cached = drafts.current.has(noteId) || readNoteDraft(draftKey(noteId))
      ? undefined
      : noteCacheRef.current.get(noteId)
    if (cached && (sourceSpaceId || canEditNote(cached))) {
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
      let n = await readCurrentVersion(noteId, isCurrent)
      if (!n || !isCurrent()) return
      if (sourceSpaceId && n.can_read_content === false) return verifyAccess.current(noteId)
      blocked.current.delete(noteId)
      const editable = canEditNote(n)
      const stored = editable ? readNoteDraft(draftKey(noteId)) : null
      if (stored && !drafts.current.has(noteId)) storedEditIds.current.set(noteId, stored.editId)
      const draft = editable ? drafts.current.get(noteId) ?? stored : null
      if (draft?.pending && !draft.conflicted && n.version !== draft.baseVersion && !savingNotes.current.has(noteId)) {
        drafts.current.set(noteId, draft)
        savingNotes.current.add(noteId)
        try {
          const result = await readAfterSave(noteId, draft.pending)
          if (!result) return
          n = result.updated
        } catch (error) {
          if (isCurrent() && accessRefusal(error)) return verifyAccess.current(noteId)
          // Unresolved attempts keep their draft and can be retried explicitly.
        } finally {
          savingNotes.current.delete(noteId)
        }
      }
      if (!isCurrent() || blocked.current.has(noteId)) return
      noteCacheRef.current.set(n.id, n)
      seedFromNote(n)
      onNoteResolved(n)
      // Links aren't on the critical path (they live behind a footer panel), so
      // fetch them without blocking the editor from rendering.
      void loadLinks(n.id)
      void loadShares(n.id)
    } catch (e) {
      if (!isCurrent()) return
      if (accessRefusal(e)) return verifyAccess.current(noteId)
      toast.error(errMsg(e))
      setNote(null)
    } finally {
      if (sameLoad()) setLoading(false)
    }
  }, [noteId, activeSpaceId, draftKey, loadLinks, loadShares, onNoteResolved, sourceSpaceId, seedFromNote, revalidate, inScope, readAfterSave, readCurrentVersion])

  useEffect(() => {
    void load()
    return () => { loadSeqRef.current += 1 }
  }, [load])

  const checkAccess = useCallback(async (signal: AbortSignal, read?: ReadAccess) => {
    const current = noteRef.current
    if (!activeSpaceId || !inScope()) return
    if (blocked.current.has(noteId)) {
      if (!notFound) await verifyAccess.current(noteId, undefined, read)
      return
    }
    if (!current || current.id !== noteId) return
    const attempt = ++verification.current
    const edit = readNoteDraft(draftKey(noteId))?.editId
    try {
      const row = await (read ? read() : lookupNoteAccess(activeSpaceId, noteId, signal))
      if (signal.aborted || !inScope() || attempt !== verification.current || noteRef.current !== current) return
      // The personal lookup establishes ordinary full access only. A Project
      // reader can still see the summary or an audited oversight body.
      if (!row) {
        const unchanged = readNoteDraft(draftKey(noteId))?.editId === edit
        if (!sourceSpaceId && canEditNote(current)) {
          if (!unchanged) return restrict(noteId)
          return verifyAccess.current(noteId, false)
        }
        if (unchanged) clearDraft(noteId)
        if (!sourceSpaceId) return revalidate(noteId)
        restrict(noteId)
        if (unchanged) confirmLoss(noteId)
        return
      }
      if (row.can_edit === false && canEditNote(current)) return verifyAccess.current(noteId, true)
      if (activeRef.current && (row.status !== current.status || Date.parse(row.updated_at) !== Date.parse(current.updated_at)
        || row.can_edit !== (current.current_user_can_edit !== false))) await revalidate(noteId)
      if (inScope() && activeRef.current && !blocked.current.has(noteId)) {
        void loadLinks(noteId)
        void loadShares(noteId)
      }
    } catch (error) {
      if (!signal.aborted && inScope() && attempt === verification.current && noteRef.current === current && accessRefusal(error))
        restrict(noteId)
    }
  }, [activeSpaceId, noteId, inScope, notFound, restrict, confirmLoss, sourceSpaceId, clearDraft, revalidate, loadLinks, loadShares])
  useNoteAccessRefresh(activeSpaceId, noteId, tabActive, checkAccess)
  useEffect(() => {
    if (sourceSpaceId && !tabActive) {
      linkSequence.current++
      setLinks([])
      setBacklinks([])
      setShares([])
      setPanel(null)
      setNoteOptions([])
      setWikiOptions([])
    }
    if (sourceSpaceId && tabActive && blocked.current.has(noteId)) void verifyAccess.current(noteId)
    if (sourceSpaceId && tabActive && noteRef.current?.id === noteId) {
      void revalidate(noteId)
      void loadLinks(noteId)
      void loadShares(noteId)
    }
  }, [sourceSpaceId, tabActive, noteId, revalidate, loadLinks, loadShares])

  const wasActive = useRef(tabActive)
  const bodyFocused = useRef(false)
  useEffect(() => {
    if (tabActive && !wasActive.current && bodyFocused.current && !readOnly && !routeHash
      && (document.activeElement === document.body || document.activeElement?.matches('[role="tab"]'))) editorRef.current?.focus({ scrollIntoView: false })
    wasActive.current = tabActive
  }, [tabActive, readOnly, routeHash])

  async function reviewLatest(id: string) {
    const seq = loadSeqRef.current
    setReview('loading')
    try {
      const latest = await readEditor(id)
      if (!inScope() || seq !== loadSeqRef.current || blocked.current.has(id) || latest.id !== id || latest.space_id !== activeSpaceId) return
      if (!canEditNote(latest)) return verifyAccess.current(id)
      setReview({ note: latest, text: editorRef.current?.getPlainText(normalizeNoteDocument(latest)) ?? '' })
    } catch (error) {
      if (!inScope() || seq !== loadSeqRef.current) return
      if (accessRefusal(error)) return verifyAccess.current(id)
      setReview('error')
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

  async function saveDisplayMode(mode: Note['display_mode']) {
    const current = noteRef.current
    if (!current || current.id !== noteId || !inScope() || !canEditNote(current)) return
    try {
      await notesApi.updateReceipt(current.id, { display_mode: mode }, crypto.randomUUID(), requestScope)
      if (!inScope() || noteRef.current?.id !== current.id) return
      const updated = { ...noteRef.current, display_mode: mode }
      noteRef.current = updated
      noteCacheRef.current.set(updated.id, updated)
      setNote(updated)
    } catch {
      if (inScope()) toast.error(t('knowledge_ui.note_input.mode_save_error'))
    }
  }

  function saveMergedDraft(latest: Note) {
    const draft = drafts.current.get(latest.id)
    if (latest.id !== noteId || !draft?.conflicted || sessionEpoch() !== epoch) return
    persistDraft(latest.id, {
      ...draft, editId: crypto.randomUUID(), baseVersion: latest.version, schemaVersion: NOTE_BODY_SCHEMA_VERSION, conflicted: false, pending: undefined, rejected: undefined,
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
      if (tabActive && detail.noteId === noteId && !savingNotes.current.has(noteId)) void revalidate(noteId)
    }),
    [noteId, revalidate, tabActive],
  )

  // Lazily fetch candidates for the link picker (notes + wiki items in this space).
  useEffect(() => {
    if (!activeSpaceId || !tabActive) return
    if (sourceSpaceId && panel !== 'links') { setNoteOptions([]); setWikiOptions([]); return }
    let current = true
    setNoteOptions([])
    setWikiOptions([])
    notesApi.list({ status: 'active', limit: 100 }, requestScope).then(p => { if (current) setNoteOptions(p.items.filter(item => !sourceSpaceId || item.can_read_content)) }).catch(() => {})
    knowledgeApi.list({ status: 'active', limit: 100 }, requestScope).then(p => { if (current) setWikiOptions(p.items) }).catch(() => {})
    return () => { current = false }
  }, [activeSpaceId, requestScope, tabActive, sourceSpaceId, sourceSpaceId ? panel : null])

  // Candidates for the search-backed kinds. Debounced, and guarded against a
  // slow response for an earlier query landing after a newer one.
  useEffect(() => {
    setSearchFailed(false)
    // Nothing to search for: also not searching. The previous run's cleanup
    // only cancels its request; its "searching" would otherwise stand.
    if (!activeSpaceId || !tabActive || (sourceSpaceId && panel !== 'links')) {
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
        ? notesApi.list(params, requestScope).then(p => p.items.filter(item => !sourceSpaceId || item.can_read_content).map(item => ({ value: item.id, label: item.title })))
        : linkKind === 'knowledge_item'
          ? knowledgeApi.list(params, requestScope).then(p => p.items.map(item => ({ value: item.id, label: item.title })))
          : knowledgeApi.search({ query, object_types: [linkKind], max_results: 20 }, requestScope)
            .then(p => p.items.map(item => ({ value: item.object_id, label: item.title })))
      void request.then(rows => { if (!cancelled) setSearchResults(rows) })
        .catch(() => { if (!cancelled) setSearchFailed(true) })
        .finally(() => { if (!cancelled) setSearching(false) })
    }, 250)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [activeSpaceId, requestScope, linkKind, searchQuery, searchAttempt, tabActive, sourceSpaceId, sourceSpaceId ? panel : null])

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

  useEscape(Boolean(bar && tabActive && panel && panel !== 'graph'), () => setPanel(null))
  // Dismiss the open status-bar panel on outside click / Escape.
  useEffect(() => {
    // Beside the text a panel stays while the person writes.
    if (!panel || bar) return
    function onPointerDown(e: MouseEvent) {
      if (panel === 'links' && e.target instanceof Element && e.target.closest('[data-note-link-preview]')) return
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
  }, [panel, Boolean(bar)]) // eslint-disable-line react-hooks/exhaustive-deps -- the bar itself is new on every render

  const duplicateLink = links.some(link => link.source_id === note?.id &&
    link.target_id === linkTargetId && link.target_type === linkKind && link.link_type === linkType)

  async function addLink() {
    if (linking || duplicateLink || readOnly) return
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
      }, undefined, requestScope)
      setLinkTargetId('')
      toast.success('Link added')
      await loadLinks(note.id)
    } catch (e) {
      if (inScope() && noteRef.current === note && accessRefusal(e)) return verifyAccess.current(note.id)
      toast.error(errMsg(e))
    } finally {
      setLinking(false)
    }
  }

  async function runSelectionAction(actionId: NoteSystemActionId) {
    if (!note || readOnly || !selection) return
    setActionBusy(actionId)
    try {
      if (actionId === 'note.promote_to_knowledge') {
        await notesApi.promote(note.id, { content: selection }, undefined, requestScope)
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
        }, undefined, requestScope)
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
    if (!note || readOnly) return
    try {
      await notesApi.deleteLink(note.id, linkId, undefined, requestScope)
      await loadLinks(note.id)
    } catch (e) {
      if (inScope() && noteRef.current === note && accessRefusal(e)) return verifyAccess.current(note.id)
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

  function showBacklinks() {
    setPanel(null)
    const heading = backlinksHeadingRef.current
    heading?.scrollIntoView({ block: 'start' })
    heading?.focus({ preventScroll: true })
  }

  function togglePanel(next: Exclude<StatusPanel, null>) {
    setPanel(cur => cur === next ? null : next)
  }

  const relationError = failed && <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
    {t('knowledge_ui.relation_graph.failed')}
    <Button size="sm" variant="outline" onClick={() => { retry(); void loadLinks(noteId) }}>{t('knowledge_ui.mine.retry')}</Button>
  </div>
  // Keep the editor mounted across note switches: only fall back to the skeleton
  // on the very first load (no note yet). When switching, the previous note stays
  // visible (dimmed) until the new one arrives — no jarring unmount/remount.
  if (restricted === noteId && !notFound) return <div className="flex h-full flex-wrap items-center justify-center gap-2 p-4 text-sm">
    <p role="alert">{t('knowledge_ui.notes_edit.unverified')}</p>
    <Button variant="outline" size="sm" onClick={() => void verifyAccess.current(noteId)}>{t('knowledge_ui.mine.retry')}</Button>
  </div>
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

  const inBar = (content: ReactNode) => bar?.slot && tabActive && note.id === noteId ? createPortal(content, bar.slot) : null
  if (note.can_read_content === false) return <>
    {inBar(<>{bar?.actions}<NoteBarMenu>{bar?.menu}</NoteBarMenu></>)}
    <article className="mx-auto h-full w-full max-w-4xl overflow-y-auto break-words px-[26px] py-5 sm:px-8 sm:py-8">
      <h1 className="text-3xl font-semibold tracking-tight">{note.title || t('knowledge_ui.note_input.untitled')}</h1>
      <p className="mt-3 text-sm text-muted-foreground">{t('knowledge_ui.notes_edit.summary_only')}</p>
      {note.excerpt && <p className="mt-5 whitespace-pre-wrap">{note.excerpt}</p>}
    </article>
  </>

  const panels = <>
    {panel === 'links' && (
      <StatusPanelShell docked={Boolean(bar)} title={t('knowledge_ui.desk.links')} onClose={() => setPanel(null)}>
        <NoteLinkHover scope={referenceScope} className="max-h-[30vh] space-y-2 overflow-y-auto"
          onOpenBeside={() => setPanel(null)}>
          {relationError}
          {!failed && !countsReady && <p role="status">{t('knowledge_ui.relation_graph.loading')}</p>}
          {countsReady && outgoingCount === 0 && <p className="text-sm text-muted-foreground">{t('knowledge_ui.desk.no_links')}</p>}
          {network?.outgoing.map((item, index) => <Link key={item.path + index} to={item.path} onClick={() => setPanel(null)}
            className="block break-words text-sm text-primary hover:underline">{item.title} · {item.space}</Link>)}
          {authored.map(({ href, text, blockNoteId }, index) => (
            <div key={index} className="flex items-center gap-2 text-sm">
              <Badge variant="outline">{t(blockNoteId ? 'knowledge_ui.block_reference.link' : 'knowledge_ui.desk.body')}</Badge>
              <a href={href} target="_blank" rel="noopener noreferrer" className="min-w-0 break-words text-primary underline underline-offset-2"
                onClick={event => { if (handleBodyNoteLink(event.nativeEvent)) setPanel(null) }}>
                {blockNoteId ? titleById.get(blockNoteId) || t('knowledge_ui.block_reference.open_source') : text || href}
              </a>
            </div>
          ))}
          {links.map(l => (
            <div key={l.id} className="flex items-center justify-between gap-2 text-sm">
              <div className="flex min-w-0 items-center gap-2">
                <Badge variant="outline">{l.link_type}</Badge>
                <span className="text-muted-foreground">→</span>
                {renderEndpoint(l.target_type, l.target_id, l.target_title)}
              </div>
              <Button variant="ghost" size="sm" disabled={readOnly} onClick={() => removeLink(l.id)} aria-label="Remove link">
                <Trash2 className="size-3.5" />
              </Button>
            </div>
          ))}
        </NoteLinkHover>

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
            <Button size="sm" variant="outline" onClick={addLink} disabled={readOnly || linking || !linkTargetId || duplicateLink}>
              Add link
            </Button>
          </div>
          {duplicateLink && <p role="status" className="text-sm text-muted-foreground">{t('knowledge_ui.overview.duplicate_link')}</p>}
        </div>
      </StatusPanelShell>
    )}

    {tabActive && panel === 'graph' && note.id === noteId && !loading && (
      <StatusPanelShell docked={Boolean(bar)} title={t('knowledge_ui.relation_graph.title')} onClose={() => setPanel(null)} wide>
        <NoteRelationGraph key={note.id} noteId={note.id} spaceId={sourceSpaceId} resolvePath={resolveRelatedPath} onNavigate={() => setPanel(null)} />
      </StatusPanelShell>
    )}

    {panel === 'shares' && (
      <StatusPanelShell docked={Boolean(bar)} title="Shared with" onClose={() => setPanel(null)}>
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
                disabled={readOnly || revokingProjectId !== null}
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
      <StatusPanelShell docked={Boolean(bar)} title="History" onClose={() => setPanel(null)}>
        <div className="max-h-[50vh] overflow-y-auto">
          <NoteRevisionHistory
            revisions={revisions}
            currentVersion={note.version}
            busy={readOnly || historyBusy || saveState === 'saving'}
            onRollback={toVersion => void rollback(note.id, toVersion)}
          />
        </div>
      </StatusPanelShell>
    )}
  </>

  return (
    <div className="note-layout relative flex h-full min-w-0">
    <div className="flex h-full min-w-0 flex-1 flex-col bg-background">
      {inBar(<>
        {!readOnly && draftStatus !== 'conflict' && draftStatus !== 'rejected' && draftStatus !== 'attachmentUnavailable' && (
          <span className="whitespace-nowrap px-1 text-xs"><SaveStatusIndicator lasting state={saveState} onRetry={() => { void performSave() }} /></span>
        )}
        {bar?.actions}
        <Button size="icon-sm" variant="ghost" aria-pressed={Boolean(panel)} aria-label={t('knowledge_ui.workbench.sidePanel')} title={t('knowledge_ui.workbench.sidePanel')}
          className={cn(phoneCompact, panel && 'bg-accent text-accent-foreground')} onClick={() => setPanel(panel ? null : 'outline')}><PanelRight className="size-4" /></Button>
        <NoteBarMenu note={t('knowledge_ui.desk.updated') + ' ' + fmt(note.updated_at)}>
          {!readOnly && <DropdownMenuItem onSelect={() => setReadingNoteId(reading ? null : noteId)}>
            {reading ? <Pencil className="size-4" /> : <BookOpen className="size-4" />}{t(reading ? 'knowledge_ui.workbench.stopReading' : 'knowledge_ui.workbench.startReading')}
          </DropdownMenuItem>}
          {!readOnly && <NoteDisplayMenu mode={note.display_mode} change={mode => void saveDisplayMode(mode)} />}
          {!readOnly && <DropdownMenuItem className="max-md:hidden" onSelect={() => { setTools(!tools); pinToolbar(!tools) }}>
            <PanelTop className="size-4" />{t(tools ? 'knowledge_ui.workbench.hideToolbar' : 'knowledge_ui.workbench.showToolbar')}
          </DropdownMenuItem>}
          <DropdownMenuItem onSelect={() => { if (panel !== 'history') togglePanel('history') }}><History className="size-4" />{t('knowledge_ui.workbench.panel_history')}</DropdownMenuItem>
          <DropdownMenuItem onSelect={showBacklinks}><CornerDownLeft className="size-4" />
            {t('knowledge_ui.inline_link.note_backlinks')}{countsReady && incomingCount > 0 ? ' ' + incomingCount : ''}</DropdownMenuItem>
          {onGraph && <DropdownMenuItem onSelect={onGraph}><Network className="size-4" />{t('knowledge_ui.relation_graph.title')}</DropdownMenuItem>}
          <DropdownMenuSeparator />
          {bar?.menu}
        </NoteBarMenu>
      </>)}
      <div data-note-scroll-pane className="flex-1 min-h-0 overflow-y-auto"
        onFocusCapture={event => { bodyFocused.current = Boolean((event.target as HTMLElement).closest('.rich-text-editor-surface')) }}>
        <div className="mx-auto flex w-full max-w-4xl flex-col px-[26px] py-5 sm:px-8 sm:py-8">
          {reading ? <h1 className="break-words text-3xl font-semibold tracking-tight">{title || t('knowledge_ui.note_input.untitled')}</h1> : <textarea rows={1} onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.preventDefault() }}
            value={title}
            disabled={note.id !== noteId || loading || historyBusy}
            onChange={e => {
              e.target.value = e.target.value.replace(/[\r\n]+/g, ' ')
              titleRef.current = e.target.value
              setTitle(e.target.value)
              recordEdit(e.target.value)
            }}
            placeholder={t('knowledge_ui.note_input.untitled')}
            aria-label={t('knowledge_ui.workbench.noteTitle')}
            className="note-title w-full bg-transparent text-3xl font-semibold tracking-tight text-foreground outline-none focus-visible:underline focus-visible:decoration-ring/50 focus-visible:underline-offset-4 placeholder:text-muted-foreground/60"
          />}
          {activeSpaceId && <NotePropertiesCard key={note.id} noteId={note.id} spaceId={activeSpaceId}
            active={tabActive && note.id === noteId} editable={!reading && !loading && !historyBusy}
            canApplyTemplate={!drafts.current.has(note.id)} field={
            <FocusAreaField
              sourceSpaceId={sourceSpaceId}
              compact
              hideLabel
              targetKind="object"
              targetId={note.id}
              focusAreaId={note.focus_area_id}
              canEdit={!readOnly && note.current_user_can_classify === true}
              onChanged={(focusAreaId) => {
                if (!inScope() || noteRef.current !== note) return
                const updated = { ...note, focus_area_id: focusAreaId }
                noteCacheRef.current.set(updated.id, updated)
                setNote(updated)
                onNoteResolved(updated)
              }}
            /> } />}
          {!readOnly && note.updated_by_run_id && note.version > 1 && saveState === 'saved' && !drafts.current.has(note.id) && (
            <div className="mt-4">
              <AiEditBanner runId={note.updated_by_run_id} busy={historyBusy} onUndo={() => void rollback(note.id, note.version - 1)} />
            </div>
          )}
          {note.id === noteId && draftStorageFailed && (
            <p role="status" className="mt-3 text-sm text-destructive">{t('knowledge_ui.notes_edit.storage_failed')}</p>
          )}
          {note.id === noteId && draftStatus === 'retained' && (
            <p role="status" className="mt-3 text-sm">{t('knowledge_ui.notes_edit.retained')}</p>
          )}
          {note.id === noteId && (draftStatus === 'rejected' || draftStatus === 'attachmentUnavailable') && (
            <p role="alert" className="mt-3 text-sm text-destructive">{t(`knowledge_ui.notes_edit.${draftStatus}`)}</p>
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
                  <div className="grid gap-2 @lg:grid-cols-2">
                    <div className="max-h-52 overflow-auto rounded-md border border-primary/25 bg-background p-3">
                      <p className="text-xs text-primary">{t('knowledge_ui.desk.mine')}</p>
                      <p className="my-1 break-words font-semibold">{title}</p>
                      <p className="whitespace-pre-wrap break-words">{editorRef.current?.getPlainText()}</p>
                    </div>
                    <div className="max-h-52 overflow-auto rounded-md border border-border bg-background p-3">
                    <p className="text-xs text-muted-foreground">{t('knowledge_ui.notes_edit.version', { version: review.note.version })}</p>
                    <h2 className="my-1 break-words font-semibold">{review.note.title}</h2>
                    <p className="whitespace-pre-wrap break-words">{review.text}</p>
                  </div>
                  </div>
                  <p className="text-muted-foreground">{t('knowledge_ui.notes_edit.merge_help')}</p>
                  <Button size="sm" onClick={() => saveMergedDraft(review.note)}>{t('knowledge_ui.notes_edit.merge_retry')}</Button>
                </>
              )}
            </section>
          )}
          <NoteLinkHover scope={note.id === noteId && !loading && !historyBusy ? referenceScope : null}
            inert={note.id !== noteId || loading || historyBusy} ref={bindBodyNoteLinks} className="mt-2">
            <NoteBlockReferenceScope.Provider value={note.id === noteId && !loading ? referenceScope : null}>
              {invalidPinnedLink && <p role="alert" className="text-sm text-destructive">
                {t('knowledge_ui.block_reference.invalid_version')}
              </p>}
              {sourceSpaceId && historical > 0 && <PointerPreview key={historical} historical
                pointer={{ noteId, spaceId: sourceSpaceId, version: historical, sourceBlockId: null }} />}
              {routePointer?.version != null && <NoteBlockPreview pointer={routePointer} showOrigin={false} />}
              <RichTextEditor
                key={readOnly ? 'readonly' : 'editable'}
                ref={editorRef}
                active={tabActive}
                initialContent={editorDocument}
                noteTools={{
                  scope: note.id, reading, openNotes, quiet: Boolean(bar) && !tools, outlineSlot: panel === 'outline' ? outlineSlot : null,
                  onOutlineJump: () => { if (window.matchMedia?.('(max-width: 767px)').matches) setPanel(null) }, displayMode: note.display_mode, defaultDisplayMode: note.type_display_mode,
                  onDisplayModeChange: readOnly ? undefined : mode => void saveDisplayMode(mode),
                  onReadingChange: readOnly ? undefined : next => setReadingNoteId(next ? noteId : null),
                }}
                targetBlockId={note.id === noteId && !loading && routeHash?.startsWith('#note-block-')
                  ? new URLSearchParams(`id=${routeHash.slice('#note-block-'.length)}`).get('id') ?? undefined
                  : undefined}
                inlineNoteLinks={note.id === noteId && activeSpaceId && !loading
                  ? { scope: `${activeSpaceId}/${noteId}`, search: searchInlineNotes, loadBlocks: loadInlineBlocks }
                  : undefined}
                searchNoteTags={searchNoteTags}
                onNoteLinkGesture={handleBodyNoteLink}
                onMissingBlock={showMissingBlock}
                onCopyBlockLink={note.id === noteId && !loading ? copyBlockLink : undefined}
                variant="page"
                onChange={() => recordEdit()}
              />
            </NoteBlockReferenceScope.Provider>
          </NoteLinkHover>
          {note.id === noteId && !loading && (
            <section aria-label={t('knowledge_ui.inline_link.note_backlinks')}
              className="min-w-0 border-t border-border pt-4">
              <NoteLinkHover scope={referenceScope} className="space-y-3">
                <h2 ref={backlinksHeadingRef} tabIndex={-1}
                  className="flex scroll-mt-4 items-center gap-2 rounded-sm text-sm font-semibold focus-visible:outline-ring">
                  <CornerDownLeft aria-hidden="true" className="size-4 text-primary" />
                  {t('knowledge_ui.inline_link.note_backlinks')}
                </h2>
                {relationError}
                {sourceSpaceId ? !failed && <PersonalBacklinks key={note.id} rows={network === null ? null : network?.incoming}
                  hasNoteLinks={backlinks.length > 0} /> : <NoteBlockBacklinks active={tabActive} key={`${activeSpaceId}/${note.id}`} noteId={note.id} spaceId={sourceSpaceId}
                  hasNoteLinks={backlinks.length > 0} resolvePath={resolveRelatedPath} />}
                {backlinks.length > 0 && (
                  <ul className="space-y-2">
                    {backlinks.map(link => (
                      <li key={link.id} className="flex flex-wrap items-center gap-2 break-words text-sm">
                        {renderEndpoint(link.source_type, link.source_id, link.source_title)}
                        <Badge variant="outline">{link.link_type}</Badge>
                      </li>
                    ))}
                  </ul>
                )}
              </NoteLinkHover>
            </section>
          )}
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

      {!bar && <div ref={statusBarRef} className="relative shrink-0 border-t border-border bg-card/50">
        {panels}

        <div className="note-status flex min-h-10 flex-wrap items-center gap-x-3 px-3 py-1 text-xs sm:px-4">
          <div className="flex min-w-0 items-center gap-2 text-muted-foreground">
            <span className="hidden truncate sm:inline">{t('knowledge_ui.desk.updated')} {fmt(note.updated_at)}</span>
          </div>
          <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-1">
            <StatusChip
              active={panel === 'links'}
              onClick={() => togglePanel('links')}
              icon={<Link2 className="size-3.5" />}
              label={t('knowledge_ui.desk.links')}
              count={countsReady ? outgoingCount : undefined}
            />
            <Button size="sm" variant="ghost" className="h-7 gap-1.5 px-2 text-xs"
              disabled={note.id !== noteId || loading}
              onClick={showBacklinks}>
              <CornerDownLeft aria-hidden="true" className="size-3.5" />
              {t('knowledge_ui.inline_link.note_backlinks')}{sourceSpaceId && countsReady && incomingCount > 0 ? ' ' + incomingCount : ''}
            </Button>
            <Button size="sm" variant="ghost" className="h-7 gap-1.5 px-2 text-xs"
              aria-expanded={panel === 'graph'} onClick={() => onGraph ? onGraph() : togglePanel('graph')}>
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
            {!readOnly && draftStatus !== 'conflict' && draftStatus !== 'rejected' && draftStatus !== 'attachmentUnavailable' && (
              <div className="flex items-center whitespace-nowrap border-l border-border pl-1">
                <SaveStatusIndicator state={saveState} onRetry={() => { void performSave() }} />
              </div>
            )}
          </div>
        </div>
      </div>}
    </div>
    {bar && panel && panel !== 'graph' && !beside && <aside className="note-source note-panel min-w-0 overflow-y-auto border-l border-border bg-card" aria-label={t('knowledge_ui.workbench.sidePanel')}>
      <div className="sticky top-0 z-10 flex items-center gap-1 border-b border-border bg-card px-2 py-2">
        <div className="flex min-w-0 flex-1 flex-wrap gap-1">{(['outline', 'links', ...(shares.length ? ['shares' as const] : []), 'history'] as const).map(name => <Button key={name} size="sm"
          variant="ghost" className={cn('px-2', panel === name && 'bg-accent text-accent-foreground')} aria-pressed={panel === name} onClick={() => { if (panel !== name) togglePanel(name) }}>
          {t('knowledge_ui.workbench.panel_' + name)}{name === 'links' && countsReady && outgoingCount > 0 ? ' ' + outgoingCount : ''}
        </Button>)}</div>
        <Button size="icon-sm" variant="ghost" className="shrink-0 self-start" aria-label={t('knowledge_ui.desk.close')} onClick={() => setPanel(null)}><X className="size-4" /></Button>
      </div>
      {panel === 'outline' ? <div ref={setOutlineSlot} className="p-3" /> : panels}
    </aside>}
    {beside && referenceScope && note.id === noteId && !loading && !historyBusy &&
      <aside className="note-source min-w-0 overflow-y-auto border-l border-border bg-card p-4 pb-16" aria-label={t('knowledge_ui.desk.source')}>
        <div className="mb-4 flex items-center justify-between">
          <Link className="text-primary underline" to={resolveRelatedPath?.(beside.path) ?? beside.path}
            onClick={() => dock?.show(null)}>{t('knowledge_ui.block_reference.open_source')}</Link>
          <Button size="icon" variant="ghost" aria-label={t('knowledge_ui.desk.close')} onClick={() => dock?.show(null)}><X className="size-4" /></Button>
        </div>
        <NoteExcerpt key={beside.path} scope={referenceScope} id={beside.id} expanded hash={sideHash} />
        {sideBlock?.version != null && <NoteBlockReferenceScope.Provider value={referenceScope}>
          <NoteBlockPreview pointer={sideBlock} showOrigin={false} />
        </NoteBlockReferenceScope.Provider>}
      </aside>}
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
  count?: number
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
          count ? 'bg-primary/15 text-accent-foreground' : 'bg-muted text-muted-foreground',
        )}
      >
        {count ?? '—'}
      </span>
    </button>
  )
}

/** The floating panel that rises from a status-bar chip. */
function StatusPanelShell({
  title, onClose, children, wide = false, docked = false,
}: {
  title: string
  /** Inside the panel beside the text, which has its own frame. */
  docked?: boolean
  onClose: () => void
  children: ReactNode
  wide?: boolean
}) {
  if (docked) return <div role="region" aria-label={title} className="p-3">{children}</div>
  return (
    <div role="region" aria-label={title} className={cn(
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
