import { phoneCompact } from '../../components/ui/phoneCompact'
import { sessionEpoch } from '../../lib/sessionResidue'
import { forwardRef, useContext, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import { UNSAFE_DataRouterContext, useBlocker } from 'react-router-dom'
import { FileCode, FilePlus, History, Save, Trash2, WandSparkles } from 'lucide-react'
import type { ConversationInputResourcePart, InputResourceSelection } from '@rainver/protocol'
import type { FileContent, ProjectFileDraft, ProjectFileDraftSave } from '../../types/api'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { ConfirmDialog } from '../../components/ui/dialog'
import { CodeMirrorEditor, CodeMirrorMerge } from './CodeMirrorEditor'
import { languageForPath } from './codeMirrorLanguages'
import { toast } from 'sonner'
import { cn, errMsg } from '../../lib/utils'
import i18n, { useAppTranslation } from '../../i18n'
import { formatBytes } from '../../i18n/format'
import { ProjectFileDraftController, conflictingDraft, sha256Utf8, type DraftControllerSnapshot, type DraftMutationInput } from './draftController'
import type { CurrentFileAttachment } from '../projects/ProjectFolderConversationContext'

interface ProjectFileEditorProps {
  initialLine?: number
  colorMode?: 'light' | 'dark'
  file: FileContent | null
  draft: ProjectFileDraft | null
  draftLoading?: boolean
  saving?: boolean
  onDraftUpsert: (input: DraftMutationInput) => Promise<ProjectFileDraft>
  onDraftDiscard: (draft: ProjectFileDraft) => Promise<void>
  onDraftSave: (draft: ProjectFileDraft, options?: { confirmMixedLineEndingNormalization?: boolean; retryIntentId?: string }) => Promise<ProjectFileDraftSave>
  onCloseFailedSave?: (intentId: string, draft: ProjectFileDraft) => Promise<void>
  onDraftRebase: (input: DraftMutationInput) => Promise<ProjectFileDraft>
  onConvert?: () => Promise<void>
  onHistory?: () => void
  onCancel?: () => void
  onEdit?: () => void
  projectFolderId?: string | null
  workspaceLocationId?: string | null
  workspaceLocationAvailable?: boolean
  onAttachmentStateChange?: (attachment: CurrentFileAttachment | null) => void
}

export interface ProjectFileEditorHandle {
  flush: () => Promise<void>
  hasPendingChanges: () => boolean
  flushForSend: () => Promise<ConversationInputResourcePart | null>
}

function lineEndingMode(file: FileContent | null): 'lf' | 'crlf' | 'mixed' | 'none' {
  if (file?.line_ending_mode) return file.line_ending_mode
  const content = file?.content ?? ''
  const crlf = /\r\n/u.test(content)
  const loneLf = /(^|[^\r])\n/u.test(content)
  const loneCr = /\r(?!\n)/u.test(content)
  if (!crlf && !loneLf && !loneCr) return 'none'
  if ((crlf ? 1 : 0) + (loneLf || loneCr ? 1 : 0) > 1 || loneCr) return 'mixed'
  return crlf ? 'crlf' : 'lf'
}

function statusLabel(snapshot: DraftControllerSnapshot, draftLoading: boolean, savePending: boolean): string {
  if (draftLoading) return i18n.t('management_ui.file_editor.status.checking')
  if (savePending) return i18n.t('management_ui.file_editor.status.saving_folder')
  switch (snapshot.status) {
    case 'dirty': return i18n.t('management_ui.file_editor.status.dirty')
    case 'saving': return i18n.t('management_ui.file_editor.status.saving')
    case 'saved': return i18n.t('management_ui.file_editor.status.saved')
    case 'error': return i18n.t('management_ui.file_editor.status.error')
    case 'conflict': return i18n.t('management_ui.file_editor.status.conflict')
    default: return i18n.t('management_ui.file_editor.status.clean')
  }
}

/** True when the server would read this file back as an admissible UTF-8 body. */
function isUtf8Body(file: FileContent | null): boolean {
  if (!file) return false
  return !file.encoding || file.encoding === 'utf8'
}

function isEditable(file: FileContent | null, converted: boolean): boolean {
  if (!file) return true
  if (converted) return true
  return file.writable !== false && (!file.encoding || file.encoding === 'utf8')
}

function hasUnacknowledgedChanges(controller: ProjectFileDraftController): boolean {
  const { status } = controller.snapshot()
  return status !== 'clean' && status !== 'saved'
}

function folderRetryIntent(error: unknown): string | undefined {
  const detail = (error as { payload?: { error?: { metadata?: Record<string, unknown> } } } | null)?.payload?.error?.metadata
  if (detail?.io_status !== 'needs_attention' && detail?.code !== 'folder_io_needs_attention') return undefined
  return typeof detail.intent_id === 'string' && detail.intent_id ? detail.intent_id : undefined
}

function DraftNavigationGuard({ controller, epoch }: { controller: ProjectFileDraftController; epoch: number }) {
  const { t } = useAppTranslation()
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    currentLocation.pathname !== nextLocation.pathname && sessionEpoch() === epoch && hasUnacknowledgedChanges(controller),
  )
  useEffect(() => {
    if (blocker.state !== 'blocked') return
    let active = true
    const refuse = () => {
      blocker.reset()
      toast.error(t('management_ui.file_editor.draft_not_saved'))
    }
    void controller.flush().then(() => {
      if (!active) return
      if (hasUnacknowledgedChanges(controller)) refuse()
      else blocker.proceed()
    }).catch(() => {
      if (active) refuse()
    })
    return () => { active = false }
  }, [blocker, controller, t])
  return null
}

export const ProjectFileEditor = forwardRef<ProjectFileEditorHandle, ProjectFileEditorProps>(function ProjectFileEditor({
  file,
  draft,
  draftLoading = false,
  saving = false,
  onDraftUpsert,
  onDraftDiscard,
  onDraftSave,
  onCloseFailedSave,
  onDraftRebase,
  onConvert,
  onHistory,
  onCancel,
  onEdit,
  colorMode = 'dark',
  initialLine,
  projectFolderId = null,
  workspaceLocationId = null,
  workspaceLocationAvailable = true,
  onAttachmentStateChange,
}: ProjectFileEditorProps, ref) {
  const { t } = useAppTranslation()
  const dataRouter = useContext(UNSAFE_DataRouterContext)
  const [path, setPath] = useState(file?.path ?? draft?.relative_path ?? '')
  const [activeDraft, setActiveDraft] = useState<ProjectFileDraft | null>(draft)
  const activeDraftRef = useRef<ProjectFileDraft | null>(draft)
  const [saveInFlight, setSaveInFlight] = useState(false)
  const savingToFolderRef = useRef(false)
  const [retrySave, setRetrySave] = useState<{ intentId: string; draft: ProjectFileDraft; confirmed: boolean } | null>(null)
  const [converted, setConverted] = useState(false)
  const [confirmMixedSave, setConfirmMixedSave] = useState(false)
  const [confirmCloseSave, setConfirmCloseSave] = useState(false)
  const [selection, setSelection] = useState<InputResourceSelection | undefined>(undefined)
  const selectionRef = useRef<InputResourceSelection | undefined>(undefined)
  const [snapshot, setSnapshot] = useState<DraftControllerSnapshot>(() => ({
    status: draft ? 'saved' : 'clean',
    content: draft?.content ?? file?.content ?? '',
    draft,
    generation: 0,
    acknowledgedGeneration: 0,
    error: null,
  }))
  const controllerRef = useRef<ProjectFileDraftController | null>(null)
  const latestFileRef = useRef(file)
  latestFileRef.current = file
  const pathRef = useRef(path)
  pathRef.current = path

  const baseFile = file
  const editable = isEditable(baseFile, converted)
  const savePending = saving || saveInFlight
  const language = languageForPath(path)
  const lineMode = activeDraft?.line_ending_mode ?? lineEndingMode(baseFile)
  const hostConflict = Boolean(
    !savePending
    && activeDraft
    && baseFile?.sha256
    && activeDraft.base_exists
    && activeDraft.base_sha256
    && baseFile.sha256 !== activeDraft.base_sha256,
  )
  const draftConflict = snapshot.status === 'conflict' && Boolean(activeDraft)

  const mediaType = 'text/plain'
  const currentSourceKey = `${projectFolderId ?? activeDraft?.project_folder_id ?? ''}:${workspaceLocationId ?? activeDraft?.workspace_location_id ?? ''}:${path.trim()}`

  const resourcePart = async (currentSnapshot: DraftControllerSnapshot): Promise<ConversationInputResourcePart | null> => {
    const currentDraft = activeDraftRef.current
    const relativePath = pathRef.current.trim()
    const folderId = projectFolderId ?? currentDraft?.project_folder_id ?? null
    const locationId = workspaceLocationId ?? currentDraft?.workspace_location_id ?? null
    if (!relativePath || !folderId || !locationId) return null
    const currentSelection = selectionRef.current
    if (currentDraft) {
      if (currentDraft.relative_path !== relativePath) return null
      return {
        kind: 'input_resource',
        source_state: 'draft',
        draft_id: currentDraft.id,
        draft_version: currentDraft.version,
        content_sha256: currentDraft.content_sha256,
        display_name: relativePath.split(/[\\/]+/u).pop() ?? relativePath,
        media_type: mediaType,
        byte_size: currentDraft.byte_size,
        ...(currentSelection ? { selection: currentSelection } : {}),
      }
    }
    const currentFile = latestFileRef.current
    if (!currentFile?.sha256 || currentSnapshot.status === 'dirty' || currentSnapshot.status === 'saving' || currentSnapshot.status === 'error' || currentSnapshot.status === 'conflict') return null
    // A converted UTF-16 preview is only editable as a draft; the server reads
    // the Folder file without conversion, so there is no saved body to freeze.
    if (!isUtf8Body(currentFile)) return null
    // The message freezes the decoded UTF-8 body, so admission compares the
    // body's size and digest. `file.size`/`file.sha256` describe the bytes on
    // disk, which differ from the body whenever the file carries a BOM.
    const body = currentFile.content
    return {
      kind: 'input_resource',
      source_state: 'saved',
      project_folder_id: folderId,
      workspace_location_id: locationId,
      relative_path: relativePath,
      display_name: relativePath.split(/[\\/]+/u).pop() ?? relativePath,
      media_type: mediaType,
      byte_size: new TextEncoder().encode(body).byteLength,
      sha256: await sha256Utf8(body),
      ...(currentSelection ? { selection: currentSelection } : {}),
    }
  }

  const flushForSend = async (): Promise<ConversationInputResourcePart | null> => {
    await controller.flush()
    const current = controller.snapshot()
    if (current.status === 'conflict' || current.status === 'error') {
      throw current.error instanceof Error ? current.error : new Error(t('management_ui.file_editor.draft_not_saved'))
    }
    return resourcePart(current)
  }

  const attachmentState = useMemo<CurrentFileAttachment | null>(() => {
    const currentDraft = activeDraftRef.current
    const relativePath = path.trim()
    const folderId = projectFolderId ?? currentDraft?.project_folder_id ?? null
    const locationId = workspaceLocationId ?? currentDraft?.workspace_location_id ?? null
    if (!relativePath || !folderId || !locationId || (!baseFile && !currentDraft) || !editable) return null
    const sourceState = currentDraft || snapshot.status === 'dirty' || snapshot.status === 'saving' || snapshot.status === 'error' ? 'draft' : 'saved'
    const status = hostConflict || draftConflict
      ? 'conflict'
      : baseFile && !currentDraft && !isUtf8Body(baseFile)
        ? 'unsupported'
      : !workspaceLocationAvailable && !currentDraft
        ? 'offline'
      : savePending || snapshot.status === 'saving'
        ? 'saving'
        : sourceState === 'draft' || snapshot.status === 'dirty' || snapshot.status === 'error'
          ? 'draft'
          : 'clean'
    return {
      sourceKey: currentSourceKey,
      projectFolderId: folderId,
      workspaceLocationId: locationId,
      relativePath,
      displayName: relativePath.split(/[\\/]+/u).pop() ?? relativePath,
      mediaType,
      sourceState,
      byteSize: currentDraft?.byte_size ?? new TextEncoder().encode(snapshot.content).byteLength,
      sha256: currentDraft?.content_sha256 ?? baseFile?.sha256 ?? null,
      draftId: currentDraft?.id ?? null,
      draftVersion: currentDraft?.version ?? null,
      contentSha256: currentDraft?.content_sha256 ?? null,
      ...(selection ? { selection } : {}),
      status,
      flushForSend,
    }
  }, [baseFile, currentSourceKey, draftConflict, editable, hostConflict, path, projectFolderId, savePending, selection, snapshot, workspaceLocationAvailable, workspaceLocationId])

  const buildMutation = useMemo(() => async (content: string, currentDraft: ProjectFileDraft | null): Promise<Omit<DraftMutationInput, 'content' | 'content_sha256' | 'byte_size'> | null> => {
    const currentFile = latestFileRef.current
    const relativePath = pathRef.current.trim()
    if (!relativePath || relativePath.includes('\0')) throw new Error(t('management_ui.file_editor.draft_not_saved'))
    const sourceEncoding = currentDraft?.source_encoding
      ?? (converted ? 'utf8' : currentFile?.encoding === 'utf16le' || currentFile?.encoding === 'utf16be' ? currentFile.encoding : 'utf8')
    return {
      expected_version: currentDraft?.version ?? null,
      target_kind: currentFile ? 'existing' : 'new',
      relative_path: relativePath,
      base_exists: currentDraft?.base_exists ?? Boolean(currentFile),
      base_sha256: currentDraft?.base_sha256 ?? currentFile?.sha256 ?? null,
      source_encoding: sourceEncoding,
      preserve_bom: currentDraft?.preserve_bom ?? (converted ? false : Boolean(currentFile?.has_bom)),
      line_ending_mode: currentDraft?.line_ending_mode ?? lineMode,
    }
  }, [converted, lineMode, t])

  const draftSessionEpoch = useRef(sessionEpoch())
  const buildMutationRef = useRef(buildMutation)
  buildMutationRef.current = buildMutation

  if (!controllerRef.current) {
    controllerRef.current = new ProjectFileDraftController({
      initialContent: file?.content ?? '',
      initialDraft: draft,
      // Through the ref: the controller outlives every rebuild of this
      // callback, and a captured one kept sending the pre-conversion
      // `source_encoding` after "Convert to UTF-8", which the draft API
      // rejects.
      buildMutation: (content, currentDraft) => buildMutationRef.current(content, currentDraft),
      save: async input => {
        try {
          if (draftSessionEpoch.current !== sessionEpoch()) throw new Error("The session changed before the draft could be saved")
          const next = await onDraftUpsert(input)
          activeDraftRef.current = next
          setActiveDraft(next)
          return next
        } catch (error) {
          // Rebase and discard act on this draft, so it follows the version
          // the refusal reports rather than the one this tab last saw.
          const current = conflictingDraft(error)
          if (current !== undefined) {
            activeDraftRef.current = current
            setActiveDraft(current)
          }
          throw error
        }
      },
      onChange: next => setSnapshot(next),
    })
  }
  const controller = controllerRef.current

  useImperativeHandle(ref, () => ({
    flush: () => controller.flush(),
    flushForSend,
    hasPendingChanges: () => hasUnacknowledgedChanges(controller),
  }), [controller])

  useEffect(() => {
    onAttachmentStateChange?.(attachmentState)
  }, [attachmentState, onAttachmentStateChange])

  useEffect(() => () => onAttachmentStateChange?.(null), [onAttachmentStateChange])

  useEffect(() => () => {
    const { status } = controller.snapshot()
    if (draftSessionEpoch.current === sessionEpoch() && (status === 'dirty' || status === 'saving')) {
      void controller.flush().catch(error => toast.error(errMsg(error))).finally(() => controller.destroy())
    } else {
      controller.destroy()
    }
  }, [controller])

  useEffect(() => {
    if (draft === activeDraftRef.current) return
    activeDraftRef.current = draft
    setActiveDraft(draft)
    controller.hydrate(draft)
  }, [controller, draft])

  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (snapshot.status === 'clean' || snapshot.status === 'saved') return
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [snapshot.status])

  async function saveToFolder(confirmMixedLineEndingNormalization = false, retry = false): Promise<void> {
    if (savingToFolderRef.current) return
    savingToFolderRef.current = true
    try {
      await controller.flush()
      const current = activeDraftRef.current
      if (!current) return
      if (current.relative_path !== pathRef.current.trim()) {
        toast.error(t('management_ui.file_editor.draft_not_saved'))
        return
      }
      if (retry && (!retrySave || current.id !== retrySave.draft.id || current.version !== retrySave.draft.version)) return
      if (current.line_ending_mode === 'mixed' && !confirmMixedLineEndingNormalization) {
        setConfirmMixedSave(true)
        return
      }
      setSaveInFlight(true)
      try {
        const result = await onDraftSave(current, {
          confirmMixedLineEndingNormalization,
          ...(retry && retrySave ? { retryIntentId: retrySave.intentId } : {}),
        })
        setRetrySave(null)
        activeDraftRef.current = 'current_draft' in result?result.current_draft??null:result.newer_draft_retained ? current : null
        setActiveDraft(activeDraftRef.current)
        controller.commitCanonical(result.file.content, activeDraftRef.current)
      } catch (error) {
        const intentId = folderRetryIntent(error)
        if (intentId) setRetrySave({ intentId, draft: current, confirmed: confirmMixedLineEndingNormalization })
      } finally {
        setSaveInFlight(false)
      }
    } catch {
      // The controller exposes conflict/error status; the page-level toast is
      // responsible for transport details.
    } finally {
      savingToFolderRef.current = false
    }
  }

  async function discardDraft(): Promise<void> {
    const current = activeDraftRef.current
    if (!current) return
    try {
      await onDraftDiscard(current)
    } catch (error) {
      toast.error(errMsg(error))
      return
    }
    activeDraftRef.current = null
    setActiveDraft(null)
    // Adopted outright: the person chose the Folder file over the unsaved
    // edits, which `hydrate` would keep and later save as a new draft.
    controller.adopt(null)
  }

  async function rebaseDraft(): Promise<void> {
    const current = activeDraftRef.current
    if (!current) return
    const mutation = await buildMutation(snapshot.content, current)
    if (!mutation) return
    let next: ProjectFileDraft
    try {
      next = await onDraftRebase({
        ...mutation,
        expected_version: current.version,
        target_kind: current.target_kind,
        base_exists: Boolean(baseFile),
        base_sha256: baseFile?.sha256 ?? null,
        source_encoding: 'utf8',
        preserve_bom: Boolean(baseFile?.has_bom),
        content: snapshot.content,
        content_sha256: await sha256Utf8(snapshot.content),
        byte_size: new TextEncoder().encode(snapshot.content).byteLength,
      })
    } catch {
      // The page reports a refused rebase.
      return
    }
    activeDraftRef.current = next
    setActiveDraft(next)
    controller.adopt(next)
  }

  async function convertFile(): Promise<void> {
    if (!onConvert) return
    await onConvert()
    setConverted(true)
  }

  useEffect(() => {
    if (draft || snapshot.status === 'dirty' || snapshot.status === 'saving') return
    controller.setCanonicalContent(file?.content ?? '')
  }, [controller, draft, file?.content, snapshot.status])

  const hasDraft = Boolean(activeDraft)
  const canEdit = editable && !savePending
  const draftContent = snapshot.content
  const canSave = Boolean(path.trim()) && hasDraft && snapshot.status !== 'saving' && snapshot.status !== 'conflict' && !hostConflict
  const canRetrySave = Boolean(retrySave && activeDraft && snapshot.status === 'saved' && !hostConflict
    && activeDraft.id === retrySave.draft.id && activeDraft.version === retrySave.draft.version
    && path.trim() === retrySave.draft.relative_path)
  const canCloseFailedSave = Boolean(onCloseFailedSave && retrySave && path.trim() === retrySave.draft.relative_path)

  async function closeFailedSave(): Promise<void> {
    if (!onCloseFailedSave || !retrySave || !canCloseFailedSave || savingToFolderRef.current) return
    savingToFolderRef.current = true
    setSaveInFlight(true)
    try {
      await onCloseFailedSave(retrySave.intentId, retrySave.draft)
      setRetrySave(null)
    } catch {
      // The page reports the refusal. Keep the retry and close controls available.
    } finally {
      savingToFolderRef.current = false
      setSaveInFlight(false)
    }
  }

  return (
    <>
    {dataRouter && <DraftNavigationGuard controller={controller} epoch={draftSessionEpoch.current} />}
    <ConfirmDialog
      open={confirmMixedSave}
      onOpenChange={setConfirmMixedSave}
      title={t('management_ui.file_editor.normalize_title')}
      description={t('management_ui.file_editor.normalize_description')}
      confirmLabel={t('management_ui.file_editor.normalize_confirm')}
      variant="default"
      onConfirm={() => { void saveToFolder(true) }}
    />
    <ConfirmDialog
      open={confirmCloseSave}
      onOpenChange={setConfirmCloseSave}
      title={t('management_ui.file_editor.close_failed_save_title')}
      description={t('management_ui.file_editor.close_failed_save_description')}
      confirmLabel={t('management_ui.file_editor.close_failed_save')}
      variant="default"
      onConfirm={() => { void closeFailedSave() }}
    />
    <div className="flex h-full min-h-0 flex-1 flex-col bg-background">
      <div className="shrink-0 flex flex-wrap items-center gap-3 border-b border-border bg-background px-4 py-3 max-md:gap-y-1 max-md:pb-0.5 max-md:pt-1.5">
        {file ? <FileCode className="size-3.5 text-muted-foreground" /> : <FilePlus className="size-3.5 text-muted-foreground" />}
        {file ? (
          <div role="group" aria-label={t('management_ui.file_editor.file_path')} title={path}
            className="min-w-0 max-w-md truncate select-text font-mono text-xs">
            {path}
          </div>
        ) : (
          <Input
            aria-label={t('management_ui.file_editor.file_path')}
            value={path}
            onChange={event => {
              if (savingToFolderRef.current) return
              const nextPath = event.target.value
              const changed = nextPath.trim() !== pathRef.current.trim()
              pathRef.current = nextPath
              setPath(nextPath)
              const current = controller.snapshot()
              if (changed && (current.draft || current.status !== 'clean')) {
                // A new draft's path and body are versioned together. Queue
                // a new draft version even when only its path changed.
                controller.setContent(current.content)
              }
            }}
            placeholder="path/to/file.txt"
            className="h-7 max-w-md font-mono text-xs max-md:h-[44px]"
            disabled={savePending}
            autoFocus
          />
        )}
        <span role="status" className="text-xs text-muted-foreground">{statusLabel(snapshot, draftLoading, savePending)}</span>
        <span className="ml-auto flex flex-wrap items-center gap-1.5">
          {onHistory && <Button type="button" size="sm" variant="ghost" className={cn('h-8 gap-1.5 px-2.5 text-xs', phoneCompact)} onClick={onHistory}><History className="size-3" /> {t('management_ui.file_editor.history')}</Button>}
          {onCancel && !file && <Button type="button" size="sm" variant="ghost" className={cn('h-8 px-2.5 text-xs', phoneCompact)} onClick={onCancel}>{t('management_ui.file_editor.cancel')}</Button>}
          {hasDraft && <Button type="button" size="sm" variant="ghost" className={cn('h-8 gap-1.5 px-2.5 text-xs', phoneCompact)} onClick={() => void discardDraft()} disabled={savePending}><Trash2 className="size-3" /> {t('management_ui.file_editor.discard')}</Button>}
          {canCloseFailedSave && <Button type="button" size="sm" variant="ghost" className={cn('h-8 px-2.5 text-xs', phoneCompact)} onClick={() => setConfirmCloseSave(true)} disabled={savePending}>{t('management_ui.file_editor.close_failed_save')}</Button>}
          <Button type="button" size="sm" className={cn('h-8 gap-1.5 px-2.5 text-xs', phoneCompact)} onClick={() => {
            if (canRetrySave && retrySave) void saveToFolder(retrySave.confirmed, true)
            else void saveToFolder()
          }} disabled={!canSave || savePending}><Save className="size-3" /> {t(canRetrySave ? 'management_ui.file_editor.retry_save' : 'management_ui.file_editor.save_to_folder')}</Button>
        </span>
      </div>
      {(hostConflict || draftConflict) && activeDraft && baseFile && (
        <div className="shrink-0 border-b border-warning/30 bg-warning/5 px-4 py-2 text-[11px] text-muted-foreground">
          <p className="mb-1">{hostConflict ? t('management_ui.file_editor.conflict_host') : t('management_ui.file_editor.conflict_tab')}</p>
          <div className="mb-2 h-40 min-h-0 overflow-hidden rounded border">
            <CodeMirrorMerge colorMode={colorMode} original={baseFile.content} current={draftContent} language={language} />
          </div>
          <div className="flex gap-2">
            <Button type="button" size="sm" variant="outline" className={cn('h-6 text-[10px]', phoneCompact)} onClick={() => void rebaseDraft()}>{t('management_ui.file_editor.keep_rebase')}</Button>
            <Button type="button" size="sm" variant="ghost" className={cn('h-6 text-[10px]', phoneCompact)} onClick={() => void discardDraft()}>{t('management_ui.file_editor.use_server_file')}</Button>
          </div>
        </div>
      )}
      {/* A wide screen ends with the status row. A phone's lower edge belongs to the floating chat and capture
          buttons, so there the row sits above the text, and the text ends with room to scroll clear of them. */}
      <div data-testid="file-status" className="flex shrink-0 flex-wrap items-center gap-2 border-border bg-card/50 px-4 py-2 max-md:border-b max-md:py-1.5 md:order-last md:border-t text-xs text-muted-foreground">
        <span>{formatBytes(new TextEncoder().encode(draftContent).byteLength)} · {language}</span>
        <span>· {lineMode === 'mixed' ? t('management_ui.file_editor.mixed_line_endings') : t('management_ui.file_editor.line_endings', { mode: lineMode.toUpperCase() })}</span>
        {baseFile?.encoding && <Badge variant="muted" className="px-1.5 text-[10px]">{converted ? t('management_ui.file_editor.utf8_converted') : baseFile.encoding}</Badge>}
        {hostConflict && <span className="text-warning">{t('management_ui.file_editor.host_changed')}</span>}
        {!editable && onConvert && <Button type="button" size="sm" variant="outline" className="h-5 gap-1 px-2 text-[10px] max-md:h-[44px] max-md:text-xs" onClick={() => void convertFile()}><WandSparkles className="size-3" /> {t('management_ui.file_editor.convert_utf8')}</Button>}
      </div>
      <div className="min-h-0 flex-1 max-md:[&_.cm-content]:!pb-[var(--launcher-clearance,0px)]">
        <CodeMirrorEditor
          colorMode={colorMode}
          initialLine={initialLine}
          value={draftContent}
          language={language}
          readOnly={!canEdit || hostConflict || draftConflict || !path.trim()}
          lineSeparator={lineMode === 'crlf' ? '\r\n' : '\n'}
          indent={detectIndentUnit(draftContent)}
          ariaLabel={t('management_ui.file_editor.file_content')}
          onChange={content => { onEdit?.(); controller.setContent(content) }}
          onSelectionChange={next => {
            const nextSelection: InputResourceSelection = {
              start_line: next.startLine,
              start_column: next.startColumn,
              end_line: next.endLine,
              end_column: next.endColumn,
            }
            selectionRef.current = nextSelection
            setSelection(nextSelection)
          }}
          onBlur={() => { void controller.flush().catch(() => {}) }}
          onSave={() => { void saveToFolder() }}
        />
      </div>
    </div>
    </>
  )
})

function detectIndentUnit(content: string): string {
  const match = content.match(/^( +|\t+)/mu)
  if (!match) return '  '
  if (match[1]!.includes('\t')) return '\t'
  return match[1]!.length >= 4 ? '    ' : '  '
}
