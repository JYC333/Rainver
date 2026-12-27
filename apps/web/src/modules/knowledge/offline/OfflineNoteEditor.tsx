import { FocusAreaField } from '../../focusAreas/FocusAreaField'
import { NotePropertiesCard } from '../NotePropertiesCard'
import { noteMetadataApi } from '../../../api/noteMetadata'
import { noteFieldLabel, noteMetadataKey, renderNoteValue } from '../NotePropertyValue'
import { NOTE_BODY_SCHEMA_VERSION } from '@rainver/reader-document'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { BookOpen, Network, PanelRight, PanelTop, Paperclip, PencilLine, X } from 'lucide-react'
import { createPortal } from 'react-dom'
import { toast } from 'sonner'
import { OFFLINE_ATTACHMENT_MAX_BYTES, type OfflineBody, type OfflineNoteMetadata } from '@rainver/protocol'
import { RichTextEditor, type RichTextEditorHandle } from '../../../components/editor'
import { inlineBlockChoices } from '../../../components/editor/inlineBlockChoices'
import { NoteBlockReferenceScope } from '../../../components/editor/NoteBlockReference'
import { noteBlockHash, parseNoteBlockHash } from '../../../components/editor/noteBlockReferenceLinks'
import { bodyNoteLink, NoteLinkHover } from '../../../components/editor/NoteLinkHover'
import { Button } from '../../../components/ui/button'
import { DropdownMenuItem, DropdownMenuSeparator } from '../../../components/ui/dropdown-menu'
import { phoneCompact } from '../../../components/ui/phoneCompact'
import { cn } from '../../../lib/utils'
import { Input } from '../../../components/ui/input'
import { useAppTranslation } from '../../../i18n'
import { spacePath } from '../../../core/spacePath'
import { NoteBarMenu, NoteDisplayMenu, pinToolbar, toolbarPinned, useEscape, type NoteBar } from '../NoteBar'
import { noteDraftKey, readNoteDraft, writeNoteDraft } from '../noteDraft'
import { localGraph, localPreview, projectNote, type LocalEntry } from './localNotesView'
import { OfflineReview } from './OfflineReview'
import { stable, type OfflineNotes } from './engine'
import { deviceFailure, storageFailure, type StorageFailure } from './storageFailure'

type Props = {
  bar: NoteBar; row: LocalEntry; rows: Map<string, LocalEntry>; engine: OfflineNotes; active: boolean; hash?: string
  account: string
  online: boolean; changed: () => void; openOnline?: () => void; openGraph: () => void
}
type SaveState = 'idle' | 'saving' | 'failed' | 'retained'
type TitleDraft = {
  id: string
  text: string
  accessEpoch: string | undefined
  retained: Promise<{ key: string; revision: string } | undefined>
}
type Recoveries = Awaited<ReturnType<OfflineNotes['recoveries']>>

export function OfflineNoteEditor({ bar, row, rows, engine, active, hash, account, online, openOnline, openGraph, changed }: Props) {
  const { t, locale } = useAppTranslation()
  const navigate = useNavigate()
  const { id, space_id: space } = row.note
  const bodyJournal = useRef<{ id: string; baseline: LocalEntry } | undefined>(undefined)
  const editor = useRef<RichTextEditorHandle>(null)
  const titleInput = useRef<HTMLInputElement>(null)
  const surface = useRef<HTMLElement>(null)
  const loaded = useRef(row)
  const titleBase = useRef(row.note.title)
  const [mounted, setMounted] = useState(() => ({ snapshot: row, key: crypto.randomUUID() }))
  const mountedDocument = mounted.snapshot
  const mountedView = useRef(mounted)
  const [title, setTitle] = useState(row.note.title)
  const [templateRefreshing, setTemplateRefreshing] = useState(false)
  const [status, setStatus] = useState<SaveState>('idle')
  // Why this device stopped the last save, when that is the reason.
  const [stopped, setStopped] = useState<StorageFailure>()
  const [reviewReload, setReviewReload] = useState<'unavailable' | StorageFailure>()
  const [reading, setReading] = useState(false)
  const [tools, setTools] = useState(toolbarPinned)
  const [outline, setOutline] = useState(false)
  const [outlineSlot, setOutlineSlot] = useState<HTMLElement | null>(null)
  useEscape(outline && active, () => setOutline(false))
  const [defaultDisplay, setDefaultDisplay] = useState<'outline' | 'document'>()
  const searchNoteTags = useCallback((query: string, signal: AbortSignal) =>
    noteMetadataApi.tags(space, query, signal), [space])
  const [recoveries, setRecoveries] = useState<Recoveries>([])
  const [review, setReview] = useState<{ snapshot: LocalEntry; drafts: Recoveries }>()
  const openingReview = useRef(false)
  const [missing, setMissing] = useState(false)
  const titleDraft = useRef<TitleDraft | null>(null)
  const outstanding = useRef(0)
  const [committedLocally, setCommittedLocally] = useState(false)
  const unsaved = useRef<OfflineBody | undefined>(undefined)
  const stale = useRef(false)
  const serial = useRef(Promise.resolve())
  const live = useRef(true)
  const activeRef = useRef(active)
  activeRef.current = active
  const pointer = parseNoteBlockHash(id, hash ?? '')
  const pinned = hash?.startsWith('#note-version-')
  const path = (note: string, suffix = '') => spacePath(space, '/knowledge/notes/' + note + suffix)
  const scope = useMemo(() => ({
    spaceId: space, hostNoteId: id, personal: true, personalSpaceId: space, reading, online, projectId: row.note.project_id,
    isCurrent: () => activeRef.current && live.current,
    localPreview: (pointer: Parameters<typeof localPreview>[2]) => localPreview(rows, space, pointer),
  }), [active, id, online, reading, row.note.project_id, rows, space])

  useEffect(() => {
    live.current = true
    const preventLoss = (event: BeforeUnloadEvent) => {
      if (outstanding.current || unsaved.current || titleDraft.current) event.preventDefault()
    }
    window.addEventListener('beforeunload', preventLoss)
    return () => { live.current = false; window.removeEventListener('beforeunload', preventLoss) }
  }, [])
  useEffect(() => {
    if (!active) return
    let current = true
    void engine.recoveries(id).then(value => { if (current) setRecoveries(value) }, () => {})
    return () => { current = false }
  }, [active, engine, id, rows, status])
  useEffect(() => {
    const key = noteDraftKey(account, space, id)
    const draft = readNoteDraft(key)
    if (!draft || !Array.isArray(draft.document.content)) return
    const baseline = loaded.current
    const original = baseline.value.server?.base.version === draft.baseVersion ? baseline.value.server.detail : undefined
    void (async () => {
      await engine.retainDraft(id, draft.editId, {
        note: id, body: draft.document as OfflineBody, schemaVersion: draft.schemaVersion ?? 1,
        original: original?.content_json as OfflineBody | undefined,
      }, baseline.value.accessEpoch)
      if (draft.title !== baseline.note.title) await engine.retainDraft(id, draft.editId + ':title', {
        note: id, title: draft.title, originalTitle: typeof original?.title === 'string' ? original.title : undefined,
      }, baseline.value.accessEpoch)
      if (readNoteDraft(key)?.editId === draft.editId) writeNoteDraft(key, null)
      changed()
    })().catch(error => {
      if (!live.current) return
      setStatus('failed')
      setStopped(deviceFailure(error))
    })
  }, [account, changed, engine, id, space])
  useLayoutEffect(() => {
    if (mountedView.current === mounted) return
    mountedView.current = mounted
    bodyJournal.current = undefined
    loaded.current = mountedDocument
  }, [mounted, mountedDocument])
  useEffect(() => {
    const idle = () => !review && !outstanding.current && !unsaved.current &&
      (!stale.current || reviewReload) && !titleDraft.current
    if (!idle()) return
    let current = true
    // Catalog reads run independently of the editor's SQLite writes. A
    // delayed render must not replace the editor with an earlier draft.
    void engine.get(id).then(fresh => {
      if (!current || !idle() || fresh?.revision !== row.revision) return
      if (reviewReload) {
        // A completed review can remove the row before the catalog catches up.
        // Resume with a new editor only after SQLite confirms the catalog row.
        setMounted({ snapshot: row, key: crypto.randomUUID() })
        stale.current = false
        setStatus('idle')
        setReviewReload(undefined)
      } else if (stable(loaded.current.note.body) === stable(row.note.body)) loaded.current = row
      else {
        const focused = document.activeElement
        if (focused instanceof HTMLElement && focused.isContentEditable && surface.current?.contains(focused)) return
        setMounted({ snapshot: row, key: crypto.randomUUID() })
      }
      if (document.activeElement !== titleInput.current) {
        setTitle(row.note.title)
        titleBase.current = row.note.title
      }
      setCommittedLocally(false)
    }, () => {})
    return () => { current = false }
  }, [engine, id, review, reviewReload, row])
  useEffect(() => setMissing(false), [hash])

  const saveBody = useCallback((body: OfflineBody) => {
    const journal = bodyJournal.current ??= {
      id: crypto.randomUUID(), baseline: mountedView.current === mounted ? loaded.current : mountedDocument,
    }
    unsaved.current = body
    outstanding.current += 1
    setStatus('saving')
    // Post the input to SQLite before any asynchronous refresh or CAS read.
    // This draft belongs to the editor and survives even when a session
    // boundary closes the view while the normal queue write is in flight.
    let cause: StorageFailure | undefined
    const recovery = engine.retainDraft(id, journal.id, {
      note: id, original: journal.baseline.note.body, body, schemaVersion: NOTE_BODY_SCHEMA_VERSION,
    }, journal.baseline.value.accessEpoch).catch((error: unknown) => { cause = deviceFailure(error); return undefined })
    serial.current = serial.current.then(async () => {
      const retained = await recovery
      if (unsaved.current !== body) {
        // Every input is journaled, but only the newest waiting snapshot
        // needs the compare-and-swap and catalog refresh.
        outstanding.current -= 1
        return
      }
      const sameEditor = mountedView.current === mounted
      const source = sameEditor ? loaded.current : mountedDocument
      let terminal: SaveState = 'idle'
      try {
        if (stale.current || !sameEditor) throw new Error('Draft requires review')
        const next = await engine.enqueueEditorEdit(id, body, fresh => {
          if (mountedView.current !== mounted) return false
          const current = fresh.value
          const projected = projectNote(id, space, current)
          if (!projected || projected.status === 'deleted' || projected.status !== source.note.status ||
              stable(projected.body) !== stable(source.note.body) ||
              stable(current.conflict) !== stable(source.value.conflict) ||
              current.accessEpoch !== source.value.accessEpoch || current.rejection !== source.value.rejection) return false
          if (fresh.revision === source.revision) return true
          const before = source.value.server?.base
          const after = current.server?.base
          const sameBaseline = before?.bodyScope === after?.bodyScope &&
            before?.generation === after?.generation && before?.stateHash === after?.stateHash
          // The receipt must acknowledge a body operation in this editor's
          // loaded row. A remote refresh alone cannot grant a new baseline.
          const ownReceipt = current.bodyReceipt && source.value.queue.some(job => job.operation === current.bodyReceipt) &&
            (!before || before.bodyScope === after?.bodyScope)
          return Boolean(sameBaseline || ownReceipt)
        })
        if (mountedView.current === mounted) {
          loaded.current = { ...next, note: projectNote(id, space, next.value)! }
          if (live.current) setCommittedLocally(true)
        }
        if (retained) await engine.removeDraft(retained.key, retained.revision).catch(() => {
          // A newer input keeps this key. Otherwise a failed cleanup leaves
          // a recovery that the next input must not replace.
          if (unsaved.current === body && bodyJournal.current === journal) bodyJournal.current = undefined
        })
      } catch (error) {
        cause = deviceFailure(error) ?? cause
        // The device kept nothing and no other change got in the way, so
        // Retry can save this input. Every other refusal needs a review.
        if (mountedView.current === mounted && (retained || !cause)) stale.current = true
        terminal = retained ? 'retained' : 'failed'
      } finally {
        outstanding.current -= 1
        if (unsaved.current === body && terminal !== 'failed') unsaved.current = undefined
        if (!outstanding.current) {
          if (live.current) {
            setStatus(terminal)
            setStopped(terminal === 'idle' ? undefined : cause)
          }
          if (terminal !== 'failed') changed()
        }
      }
    })
  }, [changed, mounted, mountedDocument, engine, id, space])

  const rename = useCallback(() => {
    const draft = titleDraft.current
    if (!draft) return
    titleDraft.current = null
    outstanding.current += 1
    setStatus('saving')
    serial.current = serial.current.then(async () => {
      const retained = await draft.retained
      let terminal: SaveState = 'idle'
      let cause: StorageFailure | undefined
      try {
        const next = draft.text.trim()
        if (next && next !== titleBase.current) {
          const fresh = await engine.get(id)
          const note = fresh && projectNote(id, space, fresh.value)
          if (!fresh || fresh.value.accessEpoch !== draft.accessEpoch || !note || note.title !== titleBase.current || note.status === 'deleted') throw new Error('Changed title')
          await engine.enqueue(id, fresh.revision, { kind: 'rename', title: next })
          titleBase.current = next
          if (live.current) setCommittedLocally(true)
        }
        if (retained) await engine.removeDraft(retained.key, retained.revision).catch(() => {})
        if (live.current && !titleDraft.current) setTitle(titleBase.current)
      } catch (error) {
        cause = deviceFailure(error)
        terminal = retained ? 'retained' : 'failed'
        if (!retained) titleDraft.current ??= draft
      } finally {
        outstanding.current -= 1
        if (live.current && !outstanding.current) {
          setStatus(terminal)
          setStopped(cause)
        }
        if (terminal !== 'failed') changed()
      }
    })
  }, [changed, engine, id, space])

  useLayoutEffect(() => rename, [rename])
  useLayoutEffect(() => {
    if (!active || pinned) rename()
  }, [active, pinned, rename])

  function editTitle(text: string) {
    setTitle(text)
    setStatus('saving')
    // A submitted rename keeps its own journal revision while a new
    // sequence can start typing, even before that rename finishes.
    const draft = titleDraft.current
    const editId = draft?.id ?? crypto.randomUUID()
    const accessEpoch = draft ? draft.accessEpoch : loaded.current.value.accessEpoch
    // Removing a focused input need not fire blur. Keep the title in the
    // same account-scoped SQLite recovery store as body edits from this tab.
    const retained = text.trim()
      ? engine.retainDraft(id, editId, {
        note: id, originalTitle: titleBase.current, title: text.trim(),
      }, accessEpoch).catch(() => undefined)
      : draft?.retained ?? Promise.resolve(undefined)
    titleDraft.current = { id: editId, text, accessEpoch, retained }
  }

  async function attach(file?: File) {
    if (!file) return
    if (file.size > OFFLINE_ATTACHMENT_MAX_BYTES) { toast.error(t('knowledge_ui.offline.tooLarge')); return }
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      let binary = ''
      for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
      const entry = await engine.get(id)
      if (!entry) throw new Error('Unavailable')
      await engine.enqueue(id, entry.revision, { kind: 'upload', filename: file.name, data: btoa(binary) })
      changed()
    } catch (error) { toast.error(t('knowledge_ui.offline.' + (deviceFailure(error) ?? 'unsaved'))) }
  }

  async function openFile(file: { id: string; filename: string }, data?: string) {
    try {
      const encoded = data ?? await engine.download(id, file.id)
      changed()
      const url = URL.createObjectURL(new Blob([Uint8Array.from(atob(encoded), char => char.charCodeAt(0))], { type: 'application/octet-stream' }))
      const link = document.createElement('a')
      link.href = url
      link.download = file.filename
      link.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 5000)
    } catch (error) { toast.error(t('knowledge_ui.offline.' + storageFailure(error))) }
  }

  async function reviewCurrent() {
    if (openingReview.current) return
    openingReview.current = true
    try {
      rename()
      const pending = serial.current
      await pending
      if (serial.current !== pending || unsaved.current || titleDraft.current || !live.current) return
      const [entry, drafts] = await Promise.all([engine.get(id), engine.recoveries(id)])
      const note = entry && projectNote(id, space, entry.value)
      if (!entry || !note || serial.current !== pending || titleDraft.current || !live.current) return
      setRecoveries(drafts)
      if (drafts.length || entry.value.conflict || entry.value.rejection || entry.value.queue[0]?.backoff)
        setReview({ snapshot: { ...entry, note }, drafts })
    } catch (error) { toast.error(t('knowledge_ui.offline.' + storageFailure(error))) }
    finally { openingReview.current = false }
  }

  async function finishReview() {
    // Successful review retires the previous journal even if the latest
    // projection is temporarily unavailable. Unreviewed drafts stay on disk.
    bodyJournal.current = undefined
    try {
      const entry = await engine.get(id)
      if (!live.current) return
      const note = entry && projectNote(id, space, entry.value)
      if (entry && note) {
        if (stale.current || loaded.current.value.accessEpoch !== entry.value.accessEpoch ||
          stable(loaded.current.note.body) !== stable(note.body))
          setMounted({ snapshot: { ...entry, note }, key: crypto.randomUUID() })
        else loaded.current = { ...entry, note }
        titleBase.current = note.title
        setTitle(note.title)
        stale.current = false
        setStatus('idle')
      } else {
        setReviewReload('unavailable')
      }
    } catch (error) {
      if (live.current) setReviewReload(storageFailure(error))
    } finally {
      changed()
    }
  }

  const relations = useMemo(() => localGraph(rows, new URLSearchParams({ root: id })), [rows, id])
  if (reviewReload && !review) return <div className="note-layout relative flex h-full min-w-0"><section data-offline-note-editor="" className="min-w-0 flex-1 p-4 text-sm">
    <p role="status">{t('knowledge_ui.offline.' + reviewReload)}</p>
    {reviewReload !== 'unavailable' && <Button size="sm" variant="outline" onClick={changed} className="mt-2">
      {t('knowledge_ui.offline.retry')}
    </Button>}
  </section></div>

  const files = [...(row.value.server?.files ?? []), ...row.value.queue.flatMap(job => job.intent.kind === 'upload'
    ? [{ id: job.operation, filename: job.intent.filename, size: 0, data: job.intent.data }] : [])]
  const blocked = row.value.conflict || row.value.rejection || row.value.queue[0]?.backoff
  const needsReview = blocked || recoveries.length > 0
  async function displayMode(mode: 'outline' | 'document' | null) {
    try {
      const entry = await engine.get(id)
      if (!entry || !live.current) return
      await engine.enqueue(id, entry.revision, { kind: 'display', mode })
      if (live.current) changed()
    } catch {
      if (live.current) toast.error(t('knowledge_ui.note_input.mode_save_error'))
    }
  }
  const detail = row.value.server?.detail
  const domain = typeof detail?.focus_area_id === 'string' ? detail.focus_area_id : null
  const editable = !templateRefreshing && !pinned && row.note.status !== 'deleted' &&
    Number(row.value.server?.detail.content_schema_version ?? 1) <= NOTE_BODY_SCHEMA_VERSION
  const metadata = row.value.server?.detail.note_metadata as OfflineNoteMetadata | undefined
  return <div className="note-layout relative flex h-full min-w-0"><section ref={surface} className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-y-auto px-3 md:px-6" data-offline-note-editor="" data-note-scroll-pane="">
    {active && bar.slot && createPortal(<>
      <p role="status" className="px-1 text-xs text-muted-foreground max-sm:max-w-32 sm:text-end">{t('knowledge_ui.offline.' +
        (status === 'saving' ? 'saving' : status === 'failed' ? 'unsaved' : status === 'retained' ? (stopped ? 'draftKept' : 'stale') :
          row.value.queue.length || recoveries.length || committedLocally ? 'savedLocal' : 'savedCloud'))}
        {stopped && (status === 'failed' || status === 'retained') && ' ' + t('knowledge_ui.offline.' + stopped)}</p>
      {status === 'failed' && <Button size="sm" variant="outline" onClick={() => {
        if (unsaved.current) saveBody(unsaved.current)
        else rename()
      }}>{t('knowledge_ui.offline.retry')}</Button>}
      {!!needsReview && <Button size="sm" variant="outline" onClick={() => void reviewCurrent()}>
        {t(blocked ? 'knowledge_ui.offline.conflict' : 'knowledge_ui.offline.reviewDraft')}
      </Button>}
      {bar.actions}
      {!pinned && <Button size="icon-sm" variant="ghost" aria-pressed={outline} aria-label={t('knowledge_ui.workbench.sidePanel')} title={t('knowledge_ui.workbench.sidePanel')}
        className={cn(phoneCompact, outline && 'bg-accent text-accent-foreground')} onClick={() => setOutline(!outline)}><PanelRight className="size-4" /></Button>}
      <NoteBarMenu>
        {editable && <DropdownMenuItem onSelect={() => setReading(!reading)}>
          {reading ? <PencilLine className="size-4" /> : <BookOpen className="size-4" />}{t(reading ? 'knowledge_ui.workbench.stopReading' : 'knowledge_ui.workbench.startReading')}
        </DropdownMenuItem>}
        {editable && <NoteDisplayMenu mode={row.note.display_mode} change={mode => void displayMode(mode)} />}
        {editable && <DropdownMenuItem className="max-md:hidden" onSelect={() => { setTools(!tools); pinToolbar(!tools) }}>
          <PanelTop className="size-4" />{t(tools ? 'knowledge_ui.workbench.hideToolbar' : 'knowledge_ui.workbench.showToolbar')}
        </DropdownMenuItem>}
        <DropdownMenuItem onSelect={openGraph}><Network className="size-4" />{t('knowledge_ui.workbench.graph')}</DropdownMenuItem>
        {online && openOnline && !needsReview && !row.value.queue.length && status === 'idle' &&
          <DropdownMenuItem onSelect={openOnline}>{t('knowledge_ui.offline.onlineTools')}</DropdownMenuItem>}
        {bar.menu && <DropdownMenuSeparator />}
        {bar.menu}
      </NoteBarMenu>
    </>, bar.slot)}
    {pinned ? <p role="alert" className="p-3 text-sm">{t('knowledge_ui.offline.fixedUnavailable')}</p> : <>
      <Input ref={titleInput} value={title} disabled={!editable} onChange={event => editTitle(event.target.value)}
        maxLength={512} onBlur={rename} onKeyDown={event => {
        if (event.key === 'Enter') event.currentTarget.blur()
      }} aria-label={t('knowledge_ui.workbench.noteTitle')} className="my-3 h-auto border-transparent px-1 text-xl font-semibold shadow-none" />
      {online && <NotePropertiesCard noteId={id} spaceId={space} active={active} editable={editable && !reading && !blocked}
        field={<FocusAreaField sourceSpaceId={space} targetKind="object" targetId={id} focusAreaId={domain} compact hideLabel
          canEdit={editable && !reading && detail?.current_user_can_classify === true}
          onChanged={() => void engine.refreshNote(id).then(changed, error => toast.error(String(error)))} />}
        onTemplateApplied={async () => {
          setTemplateRefreshing(true)
          try { await engine.refreshNote(id); changed() }
          finally { setTemplateRefreshing(false) }
        }}
        onDefaultDisplay={setDefaultDisplay} canApplyTemplate={!row.value.queue.length && !unsaved.current && status === 'idle'} />}
      {!online && <details className="mb-3 rounded-lg bg-muted p-3 text-sm">
        <summary className="cursor-pointer">{t('knowledge_ui.desk.properties')}</summary>
        <p className="mt-2 text-muted-foreground">{t('knowledge_ui.metadata.offline')}</p>
        <dl className="mt-2 grid grid-cols-2 gap-2">
          <dt>{t('focus_area.label')}</dt>
          <dd>{typeof detail?.focus_area_name === 'string' ? detail.focus_area_name : t(domain ? 'focus_area.unavailable' : 'focus_area.none')}</dd>
        </dl>
        {metadata && <>
          <p className="my-2 font-medium">{(locale.startsWith('zh') && metadata.type_name_zh) || metadata.type_name || t(noteMetadataKey('typeNone'))}</p>
          <dl className="grid grid-cols-2 gap-2">
            {Object.values(metadata.values).filter(value => value.definition.show !== 'hidden' && value.definition.kind !== 'note').map(value =>
              <div className="contents" key={value.definition.id}><dt>{noteFieldLabel(value.definition, locale)}</dt>
                <dd className="break-words">{renderNoteValue(value, locale, t(noteMetadataKey('yes')), t(noteMetadataKey('no')))}</dd></div>)}
          </dl>
          {!!metadata.tags.length && <p className="mt-2 break-words text-muted-foreground">{metadata.tags.map(tag => '#' + tag.tag).join(' · ')}</p>}
        </>}
      </details>}

      <NoteBlockReferenceScope.Provider value={scope}>
        <NoteLinkHover scope={scope}>
        <RichTextEditor key={mounted.key} ref={editor} initialContent={mountedDocument.note.body} variant="page" active={active}
          noteTools={{ scope: space + id, reading: reading || !editable, quiet: !tools, onReadingChange: setReading, outlineSlot: outline ? outlineSlot : null,
            onOutlineJump: () => { if (window.matchMedia?.('(max-width: 767px)').matches) setOutline(false) },
            displayMode: row.note.display_mode, defaultDisplayMode: defaultDisplay, onDisplayModeChange: editable ? mode => void displayMode(mode) : undefined }}
          searchNoteTags={online ? searchNoteTags : undefined}
          targetBlockId={pointer?.version === null ? pointer.sourceBlockId : undefined} onMissingBlock={() => setMissing(true)}
          onNoteLinkGesture={event => {
            const target = bodyNoteLink(event.target, space)
            if (!target) return false
            navigate(path(target.id, target.anchor.hash))
            return true
          }}
          onCopyBlockLink={(blockId, pinned) => {
            if (pinned && (!row.note.version || row.value.queue.length)) return
            void navigator.clipboard.writeText(new URL(path(id, noteBlockHash(blockId, pinned ? row.note.version : null)), location.origin).href)
          }}
          inlineNoteLinks={{
            scope: space,
            search: async query => [...rows.values()].filter(({ note }) => note.status === 'active' && note.title.toLocaleLowerCase().includes(query.toLocaleLowerCase()))
              .slice(0, 30).map(({ note }) => ({ id: note.id, spaceId: space, label: note.title, href: path(note.id) })),
            loadBlocks: async (noteId, _signal, source) => !source || source === space ? inlineBlockChoices(rows.get(noteId)?.note.body ?? null) : [],
          }}
          onChange={() => {
            const body = editor.current?.getSnapshot().content_json as OfflineBody | undefined
            if (body && editable) saveBody(body)
          }} />
        </NoteLinkHover>
      </NoteBlockReferenceScope.Provider>
      {missing && <p role="status" className="text-sm text-muted-foreground">{t('knowledge_ui.block_reference.unavailable')}</p>}
      <div className="space-y-2 border-t border-border py-3">
        {editable && <label className="relative inline-flex cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-sm hover:bg-accent focus-within:ring-2 focus-within:ring-ring">
          <Paperclip className="size-4" />{t('knowledge_ui.offline.attach')}
          <input className="sr-only" type="file" onChange={event => {
            void attach(event.currentTarget.files?.[0]); event.currentTarget.value = ''
          }} />
        </label>}
        {files.length > 0 && <ul aria-label={t('knowledge_ui.offline.attachments')} className="space-y-1">
          {files.map(file => {
            const data = ('data' in file ? file.data as string : undefined) ?? row.value.downloads?.[file.id]
            return <li key={file.id}><Button size="sm" variant="outline" disabled={!data && !online}
              onClick={() => void openFile(file, data)}>{file.filename}{!data && ' · ' + t('knowledge_ui.offline.download')}</Button></li>
          })}
        </ul>}
        {relations.incoming.length > 0 && <div className="space-y-1 text-sm"><h3 className="font-medium">{t('knowledge_ui.offline.links')}</h3>
          {relations.incoming.map(link => <Link className="block text-primary underline" key={link.id} to={link.path}>{link.title}</Link>)}
        </div>}
      </div>
    </>}
    {review && <OfflineReview row={review.snapshot} engine={engine} recoveries={review.drafts} online={online}
      close={() => setReview(undefined)} changed={finishReview} open={note => navigate(path(note))} />}
  </section>
    {outline && !pinned && <aside className="note-source note-panel min-w-0 overflow-y-auto border-l border-border bg-card" aria-label={t('knowledge_ui.workbench.sidePanel')}>
      <div className="sticky top-0 z-10 flex items-center gap-1 border-b border-border bg-card px-3 py-2">
        <h2 className="text-sm font-medium">{t('knowledge_ui.workbench.panel_outline')}</h2>
        <Button size="icon-sm" variant="ghost" className="ms-auto" aria-label={t('knowledge_ui.desk.close')} onClick={() => setOutline(false)}><X className="size-4" /></Button>
      </div>
      <div ref={setOutlineSlot} className="p-3" />
    </aside>}
  </div>
}
