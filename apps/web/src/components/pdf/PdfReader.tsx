import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { CircleHelp, Sparkles } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import { toast } from 'sonner'
import type { PdfAnchor, ReaderFileAnnotation } from '@rainver/protocol'
import { pdfDisplayQuote } from '@rainver/reader-document'
import { readerApi, readerFilesApi } from '../../api/client'
import { refusalCode } from '../../api/transport'
import { useSpace } from '../../contexts/SpaceContext'
import { useMountedSession } from '../../hooks/useMountedSession'
import { useAppTranslation } from '../../i18n'
import { registerInMemoryResidue, sessionEpoch } from '../../lib/sessionResidue'
import { cn, errMsg, isNotFoundError } from '../../lib/utils'
import { publishNoteChanged } from '../../core/noteEvents'
import { spacePath } from '../../core/spacePath'
import type { SelectionRect } from '../editor/ReadOnlyTiptapReader'
import { clearCommentDraft, clearDocumentCommentDrafts, retainCommentDrafts, type ReaderDraftScope } from '../reader/commentDrafts'
import { copyText } from '../reader/readerClipboard'
import { DOCKED_INSPECTOR_MIN_WIDTH, narrowReaderViewport, readReaderLayout, useSoftKeyboardInset, writeReaderLayout } from '../reader/readerLayout'
import type { InspectorEntry } from '../reader/readerModel'
import { ReaderDocumentNote } from '../reader/ReaderDocumentNote'
import { ReaderFocusExit, ReaderFocusToggle, useReaderFocus } from '../reader/readerFocus'
import { ReaderInspector } from '../reader/ReaderInspector'
import { ReaderPanelToggle } from '../reader/ReaderPanelToggle'
import { ReaderRestoreNotice, ReaderSyncStatus } from '../reader/ReaderProgress'
import { ReaderShortcutsDialog } from '../reader/ReaderShortcutsDialog'
import { readerShortcutAction, readerShortcutBlocked, useReaderShortcuts } from '../reader/readerShortcuts'
import { useAnnotationComments } from '../reader/useAnnotationComments'
import { isReaderAccessError } from '../reader/useReaderAnnotations'
import { Button } from '../ui/button'
import { EmptyState } from '../ui/empty-state'
import { PanelResizeHandle } from '../ui/panel-resize-handle'
import { marksAt } from './annotations/geometry'
import { PdfAnnotationTools } from './annotations/PdfAnnotationTools'
import type { AreaTrouble } from './annotations/areaSelection'
import { PdfAreaHint, PdfPageTools } from './annotations/PdfPageTools'
import { PdfSelectionToolbar } from './annotations/PdfSelectionToolbar'
import type { RefusedSelection } from './annotations/selection'
import { PdfVersionNotes } from './annotations/PdfVersionNotes'
import { useFileAnnotations } from './annotations/useFileAnnotations'
import { useWriterNames } from './annotations/useWriterNames'
import type { PdfSurface } from './pdfSurface'
import { PdfQuestionPanel } from './questions/PdfQuestionPanel'
import { useReaderQuestions, type QuestionSubject, type SavedAnswer } from './questions/useReaderQuestions'
import { PdfViewer, type PdfViewerProps } from './PdfViewer'
import { usePdfPosition } from './usePdfPosition'

export interface PdfReaderProps extends Omit<PdfViewerProps, 'onSurface' | 'whole' | 'actions' | 'startPage'> {
  /** The stored version that is read, which annotations and the place belong to; null while an upload has none yet. */
  versionId: string | null
  /** The annotation to open at, from a link. It goes before a page, and a page before the person's own last place. */
  annotationId?: string
  /** An address that opens this version at an annotation. */
  annotationLink?: (annotationId: string, versionId: string) => string
  /** The address of another version from its own (`open_path`), with what the host page keeps in its addresses. */
  versionPath?: (openPath: string) => string
  /** Asked once when the version is refused here: whether this person may still open the file at all. */
  confirmAccess: () => Promise<boolean>
}

/** A PDF with what people keep in it: marks, comments and their place. The viewer inside knows nothing of these. */
export function PdfReader(props: PdfReaderProps) {
  const epoch = useSyncExternalStore(registerInMemoryResidue, sessionEpoch)
  return <OpenReader key={`${epoch}:${props.documentKey}`} {...props} />
}

type Color = ReaderFileAnnotation['color']
/** As long as a new selection needs to settle, so that the one before does not flash up after a drag. */
const SETTLES = 150
/** How long a page is in view before it is asked for its text. */
const RESTS = 300

function OpenReader({ versionId, annotationId, annotationLink, versionPath, confirmAccess, ...viewer }: PdfReaderProps) {
  const { t } = useAppTranslation()
  const { activeSpaceId: spaceId, userId = null } = useSpace()
  const inSession = useMountedSession()
  const { keys, hint } = useReaderShortcuts()
  const root = useRef<HTMLDivElement>(null), row = useRef<HTMLDivElement>(null), pages = useRef<HTMLDivElement>(null), commentInput = useRef<HTMLTextAreaElement>(null)

  const [focused, setFocused] = useReaderFocus()

  /* The open version. The file itself tells it, for its newest one may be later than the host knows. */
  const [opened, setOpened] = useState<{ surface: PdfSurface; version: string | null } | null>(null)
  const surface = opened?.surface ?? null
  const source = useRef(viewer.source)
  source.current = viewer.source
  const onSurface = useCallback((next: PdfSurface | null) => setOpened(next && { surface: next, version: source.current.version?.() ?? null }), [])
  const shownVersion = versionId && (opened?.version ?? versionId)
  const [refusal, setRefusal] = useState<{ version: string; gone: boolean } | null>(null)
  const refused = refusal?.version === shownVersion ? refusal : null
  useSoftKeyboardInset(root, !refused?.gone)
  const version = refused ? null : shownVersion
  const currentVersion = useRef(version)
  currentVersion.current = version
  const scope = useMemo<ReaderDraftScope>(() => ({ userId, spaceId: spaceId ?? '', documentType: 'file_version', documentId: version ?? '' }), [userId, spaceId, version])
  const onRefused = () => {
    const lost = currentVersion.current
    if (!lost) return
    currentVersion.current = null
    position.revoke()
    clearDocumentCommentDrafts(scope)
    setRefusal({ version: lost, gone: false })
    confirmAccess().then(reads => { if (inSession() && !reads) { setRefusal({ version: lost, gone: true }); setFocused(false) } }, () => {})
  }

  /* Where it opens */
  const [target, setTarget] = useState<{ id: string; version: string; space: string | null; found: ReaderFileAnnotation | null } | null>(null)
  const targeted = target && target.id === annotationId && target.version === version && target.space === spaceId ? target : null
  const linked = annotationId && version && !targeted ? undefined : targeted?.found ? 'annotation' : viewer.page ? viewer.page - 1 : false
  const position = usePdfPosition({ version, spaceId, surface, area: pages, linked, onRefused })
  const wantedPage = linked === undefined ? null : targeted?.found ? targeted.found.parts[0]!.page_index + 1 : viewer.page ?? position.page
  const [opening, setOpening] = useState<{ version: string; page: number } | null>(null)
  if (version && wantedPage !== null && opening?.version !== version) setOpening({ version, page: wantedPage })
  const [noticeDismissed, setNoticeDismissed] = useState(false)

  const { items, status, canShare, outdated, earlier, put, drop, reload } = useFileAnnotations({ version, spaceId, opening: opening && opening.version === version ? opening.page : null, onRefused })

  /* The selected annotation and its comments */
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const selected = items.find(item => item.id === selectedId) ?? null
  const [wholeQuote, setWholeQuote] = useState<{ id: string; text: string } | null>(null)
  const [focusComment, setFocusComment] = useState(false)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  /** This annotation is no longer the person's to see. Whether that is so for the whole version, its list tells. */
  const lose = (id: string) => {
    const of = currentVersion.current
    if (!of) return
    drop(of, id)
    if (selectedId === id) deselect()
    reload()
  }
  const reread = async (id: string) => {
    const of = version
    if (!of) return
    try {
      const found = await readerFilesApi.annotation(of, id, { spaceId: spaceId ?? undefined })
      if (inSession() && currentVersion.current === of) put(of, found)
    } catch (error) { if (inSession() && currentVersion.current === of && isReaderAccessError(error)) lose(id) }
  }
  const comments = useAnnotationComments({
    scope, documentKey: JSON.stringify(scope), selectedId,
    onAccessLost: (id, error) => { if (!inSession()) return; toast.error(errMsg(error)); lose(id) },
    onCommented: id => void reread(id),
  })
  const showComments = comments.show
  function deselect() { setSelectedId(null); setFocusComment(false); showComments(null) }
  // What was chosen, typed or found out belongs to the version it was in.
  useEffect(() => { setSelectedId(null); setFocusComment(false); setSelection(null); setUnmarkable(null); setLabel(''); setTextless(null) }, [version])
  useEffect(() => { if (version && !status) retainCommentDrafts(scope, items.map(item => item.id)) }, [version, status, items, scope])
  // Gone from a list that is complete. While the list still arrives, the selected one may be on its way.
  useEffect(() => { if (selectedId && !selected && !status) deselect() }, [selectedId, selected, status]) // eslint-disable-line react-hooks/exhaustive-deps
  const truncated = selected?.quote_truncated ? selected.id : null
  useEffect(() => {
    if (!truncated || !version) return
    const controller = new AbortController()
    readerFilesApi.annotation(version, truncated, { signal: controller.signal, spaceId: spaceId ?? undefined })
      .then(({ quote_text }) => { if (!controller.signal.aborted) setWholeQuote({ id: truncated, text: quote_text }) }, () => {})
    return () => controller.abort()
  }, [truncated, version, spaceId])

  /* The panel, docked beside the pages or over them */
  const [panelOpen, setPanelOpen] = useState(() => !narrowReaderViewport() && readReaderLayout().inspector)
  const [panelWidth, setPanelWidth] = useState(() => readReaderLayout().inspectorWidth)
  const [rowWidth, setRowWidth] = useState(() => window.innerWidth)
  const overlay = rowWidth < DOCKED_INSPECTOR_MIN_WIDTH, widest = Math.floor(Math.max(280, Math.min(480, rowWidth - 412))), width = Math.min(panelWidth, widest)
  const panelChosen = useRef(false)
  useEffect(() => {
    if (!row.current || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => {
      const now = entry!.contentRect.width
      if (!now) return
      setRowWidth(now)
      // Remembered as open beside the pages; over them it opens only when asked for.
      if (now < DOCKED_INSPECTOR_MIN_WIDTH && !panelChosen.current) setPanelOpen(false)
    })
    observer.observe(row.current)
    return () => observer.disconnect()
  }, [])
  /** Which of the two the panel shows. */
  const [questioning, setQuestioning] = useState(false)
  const showPanel = (what: 'annotations' | 'questions' = 'annotations') => { panelChosen.current = true; setQuestioning(what === 'questions'); setPanelOpen(true) }
  const choosePanel = (open: boolean) => {
    panelChosen.current = true
    setPanelOpen(open)
    if (!narrowReaderViewport()) writeReaderLayout({ inspector: open })
  }
  useEffect(() => { if (focusComment && panelOpen && selected && commentInput.current) { commentInput.current.focus(); setFocusComment(false) } }, [focusComment, panelOpen, selected])

  /* Focus mode clears the panel away; asked for meanwhile, it opens all the same. */
  const panelBefore = useRef(false)
  const chooseFocus = (on: boolean) => {
    if (on) { panelBefore.current = panelOpen; setPanelOpen(false) } else if (panelBefore.current && !overlay && !narrowReaderViewport()) setPanelOpen(true)
    setFocused(on)
  }

  /* The page that is read */
  const [page, setPage] = useState(0)
  useEffect(() => surface?.onCurrentPage(setPage), [surface])
  const bookmark = items.find(item => item.is_mine && item.annotation_type === 'bookmark' && item.parts[0]!.page_index === page) ?? null
  const [textless, setTextless] = useState<number | null>(null)
  useEffect(() => {
    if (!surface || !panelOpen || !version) return
    let current = true
    // Not of every page that rushes by.
    const timer = window.setTimeout(() => surface.hasText(page).then(has => { if (current) setTextless(has ? null : page) }, () => {}), RESTS)
    return () => { current = false; window.clearTimeout(timer) }
  }, [surface, panelOpen, version, page])

  const select = (item: ReaderFileAnnotation, go?: typeof position.go) => {
    setSelectedId(item.id); setSelection(null)
    if (item.id !== selectedId) showComments(item.id)
    showPanel()
    const { page_index, rects } = item.parts[0]!
    go?.({ page_index, ...(rects.length ? { rect: rects[0] } : {}) })
  }
  const selectLatest = useRef(select)
  selectLatest.current = select

  /* A link to an annotation */
  useEffect(() => {
    if (!annotationId || !version) return
    const controller = new AbortController(), { signal } = controller
    readerFilesApi.annotation(version, annotationId, { signal, spaceId: spaceId ?? undefined }).then(found => {
      if (signal.aborted) return
      put(version, found); setTarget({ id: annotationId, version, space: spaceId, found })
    }, error => {
      if (signal.aborted) return
      setTarget({ id: annotationId, version, space: spaceId, found: null })
      toast.error(isNotFoundError(error) ? t('pdf_viewer.annotation_gone') : errMsg(error))
    })
    return () => controller.abort()
  }, [annotationId, version, spaceId, put]) // eslint-disable-line react-hooks/exhaustive-deps
  const visited = useRef<typeof targeted>(null), { visit } = position
  useEffect(() => {
    if (!surface || !targeted?.found || visited.current === targeted) return
    visited.current = targeted
    selectLatest.current(targeted.found, visit)
  }, [surface, targeted, visit])

  /* The selected text */
  const [selection, setSelection] = useState<PdfAnchor | null>(null)
  const [unmarkable, setUnmarkable] = useState<RefusedSelection | null>(null)
  const [rect, setRect] = useState<SelectionRect | null>(null)
  const [dragging, setDragging] = useState(false)
  const toolbarPressed = useRef(false)
  /** The browser has no selection any more, but what was selected is still in use here. */
  const kept = useRef(false)
  const onToolbarPress = useCallback((down: boolean) => { toolbarPressed.current = down }, [])
  useEffect(() => {
    setSelection(null); setUnmarkable(null)
    return surface?.onSelection((next, why) => {
      // A press on the toolbar takes the browser's selection away on a touch screen before the action runs, and so does typing its label in the panel.
      if (!next && !why && (toolbarPressed.current || document.activeElement?.closest('.reader-inspector'))) { kept.current = true; return }
      kept.current = false
      setSelection(next); setUnmarkable(why ?? null)
      if (next) deselect()
    })
  }, [surface]) // eslint-disable-line react-hooks/exhaustive-deps
  const clearSelection = () => {
    // The toolbar goes away with the button that has the keyboard.
    if (document.activeElement?.closest('.reader-selection-toolbar')) surface?.focus()
    kept.current = false; setSelection(null); setUnmarkable(null); document.getSelection()?.removeAllRanges()
  }
  useEffect(() => {
    if (!surface || !selection) return
    const measure = () => setRect(surface.rectOf(selection.parts))
    measure()
    window.addEventListener('resize', measure)
    const off = surface.onPlace(measure)
    return () => { off(); window.removeEventListener('resize', measure) }
  }, [surface, selection])
  useEffect(() => {
    if (!dragging) return
    let timer = 0
    const end = () => { timer = window.setTimeout(() => setDragging(false), SETTLES) }
    window.addEventListener('pointerup', end); window.addEventListener('pointercancel', end)
    return () => { window.clearTimeout(timer); window.removeEventListener('pointerup', end); window.removeEventListener('pointercancel', end) }
  }, [dragging])

  /* Questions to the Assistant */
  const navigate = useNavigate()
  const questions = useReaderQuestions({ version, spaceId, surface, onRefused }), { about: askAbout } = questions
  const askedPlace = questioning && panelOpen ? questions.subject?.anchor ?? null : null
  /** Where the keyboard was when the questions opened, and gets back to when the panel closes with it. */
  const askedFrom = useRef<Element | null>(null), asking = panelOpen && questioning, latest = useRef({ surface, panelOpen })
  latest.current = { surface, panelOpen }
  useEffect(() => {
    if (!asking) return
    return () => {
      if (!root.current || document.activeElement !== document.body) return
      // The annotations are in its place: the keyboard stays in the panel.
      if (latest.current.panelOpen) return row.current?.querySelector<HTMLElement>('.reader-inspector')?.focus({ preventScroll: true })
      if (askedFrom.current?.isConnected) (askedFrom.current as HTMLElement).focus()
      // A toolbar is gone by now, and the page tools may be hidden.
      if (document.activeElement === document.body) latest.current.surface?.focus()
    }
  }, [asking])
  const openQuestions = (subject?: QuestionSubject) => {
    askedFrom.current = document.activeElement
    clearSelection(); deselect(); showPanel('questions')
    if (subject) askAbout(subject)
  }
  const onAnswerSaved = ({ annotation, note }: SavedAnswer) => {
    // Of a version that is closed or refused by now nothing is said.
    if (!version || currentVersion.current !== version) return
    if (annotation) {
      put(version, annotation)
      toast.success(t('pdf_questions.saved_annotation'), { action: { label: t('reading.view'), onClick: () => { if (inSession() && currentVersion.current === version) selectLatest.current(annotation, position.go) } } })
    } else {
      publishNoteChanged({ noteId: note.id, projectId: null, reason: 'edit' })
      toast.success(t('reading.addedToNote'), { action: { label: t('knowledge_ui.reading_notes.open_note'), onClick: () => navigate(spacePath(note.space_id, `/knowledge/notes/${encodeURIComponent(note.id)}`)) } })
    }
  }

  /* Marks */
  const marks = useMemo(() => items.map(({ id, color, parts, annotation_type }) => ({ id, color, parts, selected: id === selectedId, area: annotation_type === 'area' })), [items, selectedId])
  // What is asked about is framed while the panel shows it. It is no annotation: a press goes through it.
  useEffect(() => { surface?.setMarks(askedPlace ? [...marks, { id: 'question', color: 'blue', parts: askedPlace.parts as typeof marks[number]['parts'], selected: true, area: true }] : marks) }, [surface, marks, askedPlace])
  const drawn = useRef({ marks, items, selectedId })
  drawn.current = { marks, items, selectedId }
  useEffect(() => surface?.onPagePress(({ page_index, x, y }) => {
    const { marks, items, selectedId } = drawn.current, hit = marksAt(marks, page_index, x, y)
    // The smallest first, and at each further press the next one that lies there.
    const next = hit[(hit.findIndex(mark => mark.id === selectedId) + 1) % hit.length]
    if (next) selectLatest.current(items.find(item => item.id === next.id)!); else if (selectedId) deselect()
  }), [surface]) // eslint-disable-line react-hooks/exhaustive-deps

  /* Changes */
  const [color, setColor] = useState<Color>('yellow')
  const [label, setLabel] = useState('')
  const creating = useRef<Promise<void> | null>(null)
  const [pending, setPending] = useState(false)
  const quote = selection?.quote ? pdfDisplayQuote(selection.quote.exact) : ''
  const create = async (kind: 'highlight' | 'comment' | 'area' | 'bookmark', anchor: PdfAnchor | null, chosen: Color = color) => {
    const of = version, current = () => inSession() && currentVersion.current === of
    // An area is drawn and a page is bookmarked beside a highlight that is still being saved, so each waits for it.
    if (kind === 'area' || kind === 'bookmark') while (creating.current) await creating.current
    // A ref: two presses inside one render make one annotation.
    if (!of || !anchor || creating.current || !current()) return
    let done!: () => void
    creating.current = new Promise(resolve => { done = resolve }); setPending(true)
    try {
      const made = await readerFilesApi.createAnnotation(kind === 'bookmark' ? { document_id: of, annotation_type: kind, anchor }
        : kind === 'area' ? { document_id: of, annotation_type: kind, anchor, color: chosen }
          : { document_id: of, annotation_type: 'highlight', anchor, color: chosen, ...(label.trim() ? { label: label.trim() } : {}) })
      if (!current()) return
      put(of, made)
      // The page's bookmark shows it.
      if (kind === 'bookmark') return
      if (kind !== 'area') { setLabel(''); clearSelection() }
      if (kind === 'comment') {
        setSelectedId(made.id); showComments(made.id, { fetch: false }); showPanel(); setFocusComment(true)
      } else toast.success(t(kind === 'area' ? 'pdf_viewer.area_saved' : 'reading.saved_highlight'), { action: { label: t('reading.view'), onClick: () => { if (current()) selectLatest.current(made, position.go) } } })
    } catch (error) {
      if (!current()) return
      toast.error(errMsg(error))
      // It may be saved all the same, or the version may be refused: the list tells.
      reload()
    } finally { creating.current = null; done(); if (inSession()) setPending(false) }
  }
  /** What a tool answers while the file is not stored yet. */
  const notYet = () => { toast.info(t('pdf_viewer.after_upload')) }
  const area = useRef<AbortController | null>(null)
  const [selectingArea, setSelectingArea] = useState(false), [areaTrouble, setAreaTrouble] = useState<AreaTrouble | null>(null)
  const endArea = () => area.current?.abort()
  useEffect(() => endArea, [version])
  /** Marks one, or with `then` gives it to that instead; null when there is none. */
  const markArea = async (then?: (anchor: PdfAnchor | null) => void) => {
    if (area.current) return endArea()
    if (!surface || !version) return
    const mine = area.current = new AbortController()
    clearSelection(); deselect(); setSelectingArea(true); setAreaTrouble(null)
    // Over the pages it would hide them.
    if (overlay || narrowReaderViewport()) setPanelOpen(false)
    const anchor = await surface.selectArea(mine.signal, setAreaTrouble).catch((error: unknown) => { if (inSession() && currentVersion.current === version) toast.error(errMsg(error)); return null })
    if (area.current === mine) area.current = null
    if (!inSession()) return
    setSelectingArea(area.current !== null)
    if (then) { if (currentVersion.current === version) then(mine.signal.aborted ? null : anchor) } else if (!mine.signal.aborted) void createLatest.current('area', anchor)
  }
  const createLatest = useRef(create)
  createLatest.current = create
  const toggling = useRef(false)
  const toggleBookmark = async () => {
    if (!surface || !version || toggling.current) return
    toggling.current = true
    try {
      if (bookmark) return void await remove(bookmark.id)
      // Reading the page takes a moment, after which this version may be closed or refused.
      const anchor = await surface.pageAnchor(page)
      if (inSession() && currentVersion.current === version) await createLatest.current('bookmark', anchor)
    } catch (error) { if (inSession() && currentVersion.current === version) toast.error(errMsg(error)) } finally { toggling.current = false }
  }
  const update = async (item: ReaderFileAnnotation, body: { color: Color }) => {
    const of = version
    if (!of) return
    const current = () => inSession() && currentVersion.current === of
    try {
      const changed = await readerFilesApi.updateAnnotation(item.id, { expected_revision: item.revision, ...body })
      if (current()) put(of, changed)
    } catch (error) {
      if (!current()) return
      const elsewhere = refusalCode(error) === 'annotation_changed'
      if (elsewhere) await reread(item.id); else if (isReaderAccessError(error)) lose(item.id)
      throw elsewhere ? new Error(t('pdf_viewer.annotation_changed')) : error
    }
  }
  const restore = async (of: string, id: string, revision: number) => {
    const current = () => inSession() && currentVersion.current === of
    const back = (found: ReaderFileAnnotation) => { put(of, found); toast.success(t('reading.annotationRestored')) }
    try {
      const restored = await readerFilesApi.updateAnnotation(id, { expected_revision: revision, status: 'active' })
      if (current()) back(restored)
    } catch (error) {
      if (!current()) return
      const code = refusalCode(error)
      // The page has a new one by now, as was asked for.
      if (code === 'bookmark_exists') return
      let refused = error
      if (code === 'annotation_changed') {
        // It may be back already, from another window, or closed to this person by now.
        const found = await readerFilesApi.annotation(of, id, { spaceId: spaceId ?? undefined }).catch((again: unknown) => { refused = again; return null })
        if (!current()) return
        if (found) return back(found)
      }
      const lost = isReaderAccessError(refused)
      toast.error(code === 'annotation_changed' || lost ? t('pdf_viewer.annotation_not_restored') : errMsg(error))
      if (lost) reload()
    }
  }
  const remove = async (id: string) => {
    const of = version, item = items.find(each => each.id === id)
    if (!of || !item) return
    const revision = await readerApi.deleteAnnotation(id) ?? item.revision + 1
    clearCommentDraft(scope, id)
    if (!inSession() || currentVersion.current !== of) return
    drop(of, id)
    if (selectedId === id) deselect()
    let used = false
    toast.success(t('reading.annotationRemoved'), { action: { label: t('reading.undo'), onClick: () => {
      if (used || !inSession() || currentVersion.current !== of) return
      used = true
      void restore(of, id, revision)
    } } })
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!surface || readerShortcutBlocked(event, root.current)) return
      const action = readerShortcutAction(event.key, event.shiftKey, keys)
      const run = (does: () => void) => { event.preventDefault(); if (!event.repeat) does() }
      if (action === 'find') run(surface.openFind)
      else if (action === 'outline') run(surface.toggleOutline)
      else if (action === 'inspector' && version) run(() => choosePanel(!panelOpen))
      else if ((action === 'highlight' || action === 'comment') && version) run(() => {
        if (selection) void create(action, selection)
        else if (!unmarkable) surface.hasText(page).then(has => { if (!has && inSession() && currentVersion.current === version) toast.info(t('pdf_viewer.page_without_text')) }, () => {})
      })
      else if (action === 'area' && !refused) run(() => { if (version) void markArea(); else notYet() })
      else if (action === 'bookmark' && !refused) run(() => { if (version) void toggleBookmark(); else notYet() })
      else if (action === 'focus') run(() => chooseFocus(!focused))
      else if (action === 'help') run(() => setShortcutsOpen(true))
      else if (action === 'escape') {
        if (selectingArea) endArea()
        else if (selection || unmarkable) clearSelection()
        else if (selected) deselect()
        else if (panelOpen && (overlay || narrowReaderViewport())) choosePanel(false)
        else if (focused) chooseFocus(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  })

  const known = useMemo(() => new Map([...items.map(item => [item.author.user_id, item.author.display_name] as const), ...(userId ? [[userId, t('pdf_viewer.you')] as const] : [])]), [items, userId, t])
  const nameOf = useWriterNames(spaceId, comments.threads, known)
  const entry = (item: ReaderFileAnnotation): InspectorEntry => ({
    id: item.id, type: item.annotation_type, label: item.label, ...(item.annotation_type === 'bookmark' ? {} : { color: item.color }), comments: item.comments.count,
    place: t('pdf_viewer.page_label', { page: item.parts[0]!.page_label || item.parts[0]!.page_index + 1 }),
    quote: wholeQuote?.id === item.id ? wholeQuote.text : item.quote,
    ...(item.shared ? { visibility: 'space_shared', audience: t('pdf_viewer.in_project') } : { visibility: 'private' }),
    ...(item.is_mine ? {} : { author: item.author.display_name }), generated: item.origin === 'agent',
  })
  const entries = useMemo(() => items.map(entry), [items, wholeQuote, t]) // eslint-disable-line react-hooks/exhaustive-deps
  const copyLink = async (address: string) => {
    if (await copyText(new URL(address, window.location.origin).href)) toast.success(t('pdf_viewer.annotation_link_copied')); else toast.error(t('pdf_viewer.link_not_copied'))
  }

  if (refused?.gone) return <EmptyState title={t('pdf_viewer.no_access')} description={t('pdf_viewer.no_access_hint')} />
  const note = unmarkable ? t(`pdf_viewer.selection_${unmarkable}`) : !version ? t('pdf_viewer.after_upload') : undefined
  const later = !version
  return <div ref={root} className={cn('flex h-full min-h-0 flex-col', focused && 'reader-focus-mode')}>
    {refused && <p role="status" className="shrink-0 border-b border-border px-4 py-1.5 text-xs text-muted-foreground">{t('pdf_viewer.annotations_refused')}</p>}
    {version && !noticeDismissed && !focused && <ReaderRestoreNotice position={position} onDone={() => setNoticeDismissed(true)} />}
    <div ref={row} className="relative flex min-h-0 flex-1 overflow-hidden" style={{ '--reader-inspector-width': `${width}px` } as CSSProperties}>
      <div ref={pages} className="min-w-0 flex-1" onPointerDownCapture={event => {
        if (kept.current) clearSelection()
        if (event.button === 0) setDragging(true)
      }}>
        <PdfViewer {...viewer} startPage={opening && opening.version === version ? opening.page : undefined} onSurface={onSurface} whole={root} actions={<>
          {version && <ReaderSyncStatus position={position} />}
          {!refused && <PdfPageTools selectingArea={selectingArea} bookmarked={bookmark !== null} later={later} disabled={!surface} onArea={later ? notYet : () => void markArea()} onBookmark={later ? notYet : () => void toggleBookmark()} />}
          {!refused && <Button variant="ghost" size="icon-sm" className={cn('max-md:hidden aria-pressed:bg-accent aria-pressed:text-accent-foreground', later && 'opacity-50')} disabled={!surface} aria-disabled={later || undefined} aria-pressed={!later && panelOpen && questioning}
            aria-label={t('pdf_questions.open')} title={t('pdf_questions.open')} onClick={later ? notYet : () => { if (panelOpen && questioning) choosePanel(false); else openQuestions() }}><Sparkles className="size-4" /></Button>}
          <Button variant="ghost" size="icon-sm" className="max-md:hidden" aria-label={t('reading.shortcutsTitle')} title={hint(t('reading.shortcutsTitle'), 'help')} onClick={() => setShortcutsOpen(true)}><CircleHelp className="size-4" /></Button>
          <ReaderFocusToggle on={focused} onChange={chooseFocus} />
          {!refused && <ReaderPanelToggle panelOpen={!later && panelOpen} togglePanel={later ? notYet : () => choosePanel(!panelOpen)} unsentComments={items.filter(item => comments.drafts.has(item.id)).length} />}
        </>} />
      </div>
      {/* Right after the pages, so that Tab leads from them to it. */}
      {!refused && (selection || unmarkable) && !dragging && <PdfSelectionToolbar rect={selection && rect} note={note} pending={pending} color={color} onPressChange={onToolbarPress}
        onHighlight={next => { setColor(next); void create('highlight', selection, next) }} onComment={() => void create('comment', selection)}
        onAsk={() => { if (selection) openQuestions({ about: 'text', anchor: selection }) }}
        onCopy={selection ? () => void copyText(quote).then(done => done ? toast.success(t('reading.copied')) : toast.error(t('reading.copyFailed'))) : undefined} />}
      {version && panelOpen && !overlay && <PanelResizeHandle className="reader-panel-resize" label={t('reading.resizeInspector')} width={width} min={280} max={widest} side="right"
        onChange={value => { setPanelWidth(value); writeReaderLayout({ inspectorWidth: value }) }} />}
      {version && panelOpen && questioning && <PdfQuestionPanel questions={questions} pageName={index => surface?.pageLabel(index) || String(index + 1)}
        onGoTo={({ anchor }, page_index) => { const rect = anchor?.parts.find(part => part.page_index === page_index)?.rects[0]; position.go({ page_index, ...(rect ? { rect: rect as [number, number, number, number] } : {}) }) }}
        onArea={() => void markArea(anchor => { showPanel('questions'); if (anchor) askAbout({ about: 'area', anchor }) })}
        onSaved={onAnswerSaved} onAnnotations={() => setQuestioning(false)} overlay={overlay} onClose={() => choosePanel(false)} />}
      {version && panelOpen && !questioning && <ReaderInspector annotations={entries} annotationsStatus={status} selection={selection && { quoteText: quote }} selectionHint={t('pdf_viewer.selection_hint')}
        selectedAnnotation={selected && entry(selected)}
        selectedTools={selected && <PdfAnnotationTools key={selected.id} annotation={selected} spaceId={spaceId} canShare={canShare} onCopyLink={annotationLink && (() => void copyLink(annotationLink(selected.id, version)))}
          onColor={next => update(selected, { color: next })} onShared={() => reread(selected.id)} />}
        documentTools={spaceId && <>
          <Button variant="ghost" size="icon-sm" aria-label={t('pdf_questions.open')} title={t('pdf_questions.open')} onClick={() => openQuestions()}><Sparkles className="size-4" /></Button>
          <ReaderDocumentNote spaceId={spaceId} documentType="file_version" documentId={version} />
        </>}
        notices={<>
          {textless === page && <p className="text-xs text-muted-foreground">{t('pdf_viewer.page_without_text')}</p>}
          <PdfVersionNotes key={version} earlier={earlier} outdated={outdated} versionPath={versionPath} />
        </>}
        threads={comments.threads} threadsStatus={comments.status} draftAnnotationIds={comments.drafts} createLabel={label} onCreateLabelChange={setLabel}
        commentInputRef={commentInput} commentDraft={comments.draft} onCommentDraftChange={comments.setDraft} commentPending={comments.pending}
        onSubmitComment={selected && selected.annotation_type !== 'bookmark' ? () => void comments.submit(selected.id) : undefined}
        commentAuthor={id => nameOf(id) ?? t('pdf_viewer.someone')} maySetThreadStatus={thread => Boolean(selected?.is_mine) || thread.created_by_user_id === userId}
        onSelectAnnotation={id => { const item = items.find(each => each.id === id); if (item) select(item, position.go) }}
        onArchiveAnnotation={selected?.is_mine ? remove : undefined}
        onSetThreadStatus={(threadId, next) => selected ? comments.setStatus(selected.id, threadId, next) : Promise.resolve()}
        overlay={overlay} onClose={() => choosePanel(false)} />}
    </div>
    {selectingArea && <PdfAreaHint trouble={areaTrouble} onEnd={endArea} />}
    <ReaderShortcutsDialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
    {focused && !selectingArea && !panelOpen && <ReaderFocusExit onExit={() => chooseFocus(false)} />}
  </div>
}
