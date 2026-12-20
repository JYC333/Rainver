import { ProjectFileNoteReferences } from '../knowledge/ObjectNoteReferences'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useMatch, useParams, useSearchParams } from 'react-router-dom'
import { Folder, FolderPlus, FilePlus, GitBranch, FileDiff, Info, Loader, RefreshCw, Settings as SettingsIcon, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { SpaceLink as Link } from '../../core/spaceNav'
import { projectFoldersApi } from '../../api/client'
import { errBody, errMsg, type ApiErrorDetails } from '../../lib/utils'
import type { FileContent, FileNode, GitChangedFile, GitStatus, ProjectFileDraft, ProjectFileDraftSave, ProjectFileRevision, ProjectFolder, WorkspaceLocation } from '../../types/api'
import { Badge } from '../../components/ui/badge'
import { Select } from '../../components/ui/select'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '../../components/ui/tabs'
import { EmptyState } from '../../components/ui/empty-state'
import { DocumentTab } from '../../components/ui/document-tab'
import { useTheme } from '../../contexts/ThemeContext'
import { Button } from '../../components/ui/button'
import { ConfirmDialog } from '../../components/ui/dialog'
import { CenterEmpty, DiffViewer, FileTreeNode, STATUS_VARIANT, changeIndex } from './ProjectFilesParts'
import { ProjectFileEditor, type ProjectFileEditorHandle } from './ProjectFileEditor'
import type { DraftMutationInput } from './draftController'
import { CreateProjectFolderDialog } from './CreateProjectFolderDialog'
import { useProjectFolderConversation } from '../projects/ProjectFolderConversationContext'
import { subscribeProjectFolderContentChanged } from '../../core/projectFolderEvents'
import { useAppTranslation } from '../../i18n'

type CenterView =
  | { mode: 'empty' }
  | { mode: 'file'; data: FileContent }
  | { mode: 'new-file' }
  | { mode: 'diff'; diff: string; path: string }

type LeftTab = 'files' | 'changes'
type ReadError = ApiErrorDetails

function fileCacheKey(folderId: string, path: string): string {
  return `${folderId}\u0000${path}`
}

function relativeLastSeen(value: string | null | undefined): string {
  if (!value) return 'unknown'
  const timestamp = Date.parse(value)
  if (!Number.isFinite(timestamp)) return 'unknown'
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000))
  if (seconds < 60) return `${seconds}s ago`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.round(hours / 24)}d ago`
}

/** The unregister refusal carries counts that `ApiErrorDetails` does not model. */
function activeDraftConfirmation(error: unknown): { activeDraftCount: number; affectedUserCount: number } | null {
  const body=(error as {payload?:Record<string,unknown>}|null)?.payload??{}
  const operation=body.error as {metadata?:Record<string,unknown>}|undefined
  const payload=operation?.metadata??body
  if(payload.code!=='active_drafts_require_confirmation')return null
  return {
    activeDraftCount: Number(payload.active_draft_count ?? 0),
    affectedUserCount: Number(payload.affected_user_count ?? 0),
  }
}

function readErrorMessage(error: ReadError): string {
  const host = error.host_name ?? 'the paired host'
  switch (error.code) {
    case 'host_offline':
      return `This Folder is on ${host}, which is offline (last seen ${relativeLastSeen(error.last_heartbeat_at)}).`
    case 'host_not_owned':
      return `This Folder is on ${host}'s machine. Only its owner can browse it here.`
    case 'location_unknown_on_host':
      return `The daemon on ${host} no longer knows this directory. Run rainver-host workspace add there.`
    case 'unsupported_platform':
      return `Files cannot be read safely on ${host}'s operating system. Browse this Folder from a Linux or macOS host.`
    default:
      return error.message ?? 'The Folder could not be read.'
  }
}

function isReadErrorRetryable(error: ReadError | null): boolean {
  return !error || (error.code !== 'host_not_owned' && error.code !== 'location_unknown_on_host')
}

function ReadErrorState({ error, onRetry }: { error: ReadError; onRetry: () => void }) {
  return (
    <div role="alert" className="flex flex-col items-start gap-2 p-3 text-xs text-muted-foreground">
      <p>{readErrorMessage(error)}</p>
      {isReadErrorRetryable(error) && <Button size="sm" variant="outline" onClick={onRetry}>Retry</Button>}
    </div>
  )
}

export default function ProjectFilesPage() {
  const { theme } = useTheme()
  const { t } = useAppTranslation()
  const { projectId = '' } = useParams<{ projectId: string }>()
  const [searchParams, setSearchParams] = useSearchParams()
  const preselectedId = searchParams.get('folder')
  const navigationKey = useLocation().key
  const consumedFolderLink = useRef<string | null>(null)

  const [folders, setFolders] = useState<ProjectFolder[]>([])
  const [selectedFolder, setSelectedFolder] = useState<ProjectFolder | null>(null)
  const { conversationFolderIds, setSelectedFolderId, setCurrentFileAttachment } = useProjectFolderConversation()
  const [manuallySelectedFolderId, setManuallySelectedFolderId] = useState<string | null>(null)
  const [dismissedFolderNoticeId, setDismissedFolderNoticeId] = useState<string | null>(null)
  const showFolderSwitchNotice = Boolean(
    manuallySelectedFolderId
    && conversationFolderIds !== null
    && !conversationFolderIds.includes(manuallySelectedFolderId)
    && dismissedFolderNoticeId !== manuallySelectedFolderId,
  )

  useEffect(() => {
    setSelectedFolderId(selectedFolder?.id ?? null)
  }, [selectedFolder?.id, setSelectedFolderId])
  const [locations, setLocations] = useState<WorkspaceLocation[]>([])
  const [foldersLoading, setFoldersLoading] = useState(true)
  const [foldersError, setFoldersError] = useState<string | null>(null)
  const foldersRequest = useRef(0)
  const currentProjectId = useRef(projectId)
  currentProjectId.current = projectId
  const [createFolderOpen, setCreateFolderOpen] = useState(false)

  // `?setup=folder` opens the connect dialog on arrival — the way Pulse and
  // the conversation preflight send someone here — and is consumed so a
  // reload does not reopen it. Same shape as the Inquiry Area's `?setup=goal`.
  useEffect(() => {
    if (searchParams.get('setup') !== 'folder') return
    setCreateFolderOpen(true)
    const params = new URLSearchParams(searchParams)
    params.delete('setup')
    setSearchParams(params, { replace: true })
  }, [searchParams, setSearchParams])
  const [folderToUnregister, setFolderToUnregister] = useState<ProjectFolder | null>(null)
  const [draftsToConfirm, setDraftsToConfirm] = useState<
    { folder: ProjectFolder; activeDraftCount: number; affectedUserCount: number } | null
  >(null)

  const [fileTree, setFileTree] = useState<FileNode | null>(null)
  const [gitStatus, setGitStatus] = useState<GitStatus | null>(null)
  const [fileTabs, setFileTabs] = useState<{ paths: string[]; preview: string | null }>({ paths: [], preview: null })
  const { paths: openFiles, preview: previewFilePath } = fileTabs
  function setOpenFiles(update: string[] | ((paths: string[]) => string[])) {
    setFileTabs(current => {
      const paths = typeof update === 'function' ? update(current.paths) : update
      return { paths, preview: current.preview && paths.includes(current.preview) ? current.preview : null }
    })
  }
  function pinFile(path: string) {
    setFileTabs(current => current.preview === path ? { ...current, preview: null } : current)
  }
  function openFileTab(path: string, pinned: boolean) {
    setFileTabs(current => {
      if (current.paths.includes(path)) return pinned && current.preview === path ? { ...current, preview: null } : current
      const paths = !pinned && current.preview ? current.paths.filter(item => item !== current.preview) : current.paths
      return { paths: [...paths, path], preview: pinned ? current.preview : path }
    })
  }
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null)
  const [leftTab, setLeftTab] = useState<LeftTab>('files')
  const [treeLoading, setTreeLoading] = useState(false)
  const [gitLoading, setGitLoading] = useState(false)
  const [readError, setReadError] = useState<ReadError | null>(null)
  const [fileRevisions, setFileRevisions] = useState<ProjectFileRevision[]>([])
  const [fileDraft, setFileDraft] = useState<ProjectFileDraft | null>(null)
  const [draftLoading, setDraftLoading] = useState(false)
  const [mutationLoading, setMutationLoading] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [revisionPreview, setRevisionPreview] = useState<{ revision: ProjectFileRevision; content: string | null } | null>(null)
  const editorRef = useRef<ProjectFileEditorHandle | null>(null)
  const previewGeneration = useRef(0)
  const readGeneration = useRef(0)
  const activeFolderId = useRef<string | null>(null)
  const fileSelectionGeneration = useRef(0)
  const fileCache = useRef(new Map<string, FileContent>())
  // A response only counts if it belongs to the Folder still on screen and
  // to the latest load/retry round; anything older would overwrite newer state.
  const isCurrent = (folderId: string, generation: number): boolean =>
    generation === readGeneration.current && activeFolderId.current === folderId

  const [centerView, setCenterView] = useState<CenterView>({ mode: 'empty' })
  const [centerLoading, setCenterLoading] = useState(false)

  const publishCurrentFileAttachment = useCallback((attachment: Parameters<typeof setCurrentFileAttachment>[0]) => {
    setCurrentFileAttachment(attachment)
  }, [setCurrentFileAttachment])

  useEffect(() => {
    if (centerView.mode === 'file' || centerView.mode === 'new-file') return
    setCurrentFileAttachment(null)
  }, [centerView.mode, setCurrentFileAttachment])

  useEffect(() => () => setCurrentFileAttachment(null), [setCurrentFileAttachment])

  const loadFolders = useCallback(async () => {
    if (!projectId || projectId !== currentProjectId.current) return
    const request = ++foldersRequest.current
    const current = () => request === foldersRequest.current && projectId === currentProjectId.current
    setFoldersLoading(true)
    setFoldersError(null)
    try {
      const limit = 200
      const collected = new Map<string, ProjectFolder>()
      for (let offset = 0; ; offset += limit) {
        const page = await projectFoldersApi.list(projectId, {
          limit: String(limit),
          ...(offset > 0 ? { offset: String(offset) } : {}),
        })
        if (!current()) return
        for (const folder of page.items) collected.set(folder.id, folder)
        if (page.items.length < limit || offset + page.items.length >= page.total) break
      }
      const next = [...collected.values()]
      setFolders(next)
      setSelectedFolder(current => {
        if (current && collected.has(current.id)) return current
        return (preselectedId ? collected.get(preselectedId) : undefined) ?? next[0] ?? null
      })
    } catch (e) {
      if (current()) setFoldersError(errMsg(e))
    } finally {
      if (current()) setFoldersLoading(false)
    }
    // preselectedId only picks the first selection; changing it must not reload the folders.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId])

  useEffect(() => {
    void loadFolders()
    return () => { foldersRequest.current += 1 }
  }, [loadFolders])

  // Consume each URL action once; a later manual Folder selection must stay selected.
  useEffect(() => {
    if (foldersLoading || foldersError !== null || !preselectedId || consumedFolderLink.current === navigationKey) return
    consumedFolderLink.current = navigationKey
    if (selectedFolder?.id !== preselectedId) {
      const target = folders.find(folder => folder.id === preselectedId)
      if (target) void handleFolderChange(target.id)
      else toast.error('The linked Folder is unavailable or you no longer have access')
    }
    // Use the same draft-flushing path as the Folder picker, once per navigation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navigationKey, preselectedId, foldersLoading, foldersError])

  async function unregisterFolder(folder: ProjectFolder, confirm = false) {
    try {
      await projectFoldersApi.unregister(projectId, folder.id, confirm)
      setDraftsToConfirm(null)
      setFolders(current => current.filter(item => item.id !== folder.id))
      setSelectedFolder(current => current?.id === folder.id ? null : current)
      setManuallySelectedFolderId(current => current === folder.id ? null : current)
      toast.success('Project Folder unregistered')
      await loadFolders()
    } catch (e) {
      // The server reports the active drafts it would remove and refuses until
      // they are acknowledged. Do not skip that step. A Folder with any live
      // draft could not be unregistered from here at all.
      const drafts = confirm ? null : activeDraftConfirmation(e)
      if (drafts) {
        setDraftsToConfirm({ folder, ...drafts })
        return
      }
      toast.error(errMsg(e))
    }
  }

  const loadTree = useCallback(async (folder: ProjectFolder, generation = readGeneration.current) => {
    setTreeLoading(true)
    setFileTree(null)
    try {
      const tree = await projectFoldersApi.tree(projectId, folder.id)
      if (isCurrent(folder.id, generation)) setFileTree(tree)
    } catch (error) {
      if (isCurrent(folder.id, generation)) {
        setReadError(errBody(error) ?? { message: errMsg(error) })
      }
    } finally {
      if (isCurrent(folder.id, generation)) setTreeLoading(false)
    }
  }, [projectId])

  const loadGitStatus = useCallback(async (folder: ProjectFolder, generation = readGeneration.current) => {
    setGitLoading(true)
    try {
      const status = await projectFoldersApi.gitStatus(projectId, folder.id)
      if (isCurrent(folder.id, generation)) setGitStatus(status)
    } catch (error) {
      if (isCurrent(folder.id, generation)) {
        setGitStatus(null)
        setReadError(errBody(error) ?? { message: errMsg(error) })
      }
    } finally {
      if (isCurrent(folder.id, generation)) setGitLoading(false)
    }
  }, [projectId])

  const loadLocations = useCallback(async (folder: ProjectFolder, generation = readGeneration.current) => {
    try {
      const nextLocations = await projectFoldersApi.locations(projectId, folder.id)
      if (isCurrent(folder.id, generation)) setLocations(nextLocations)
    } catch (error) {
      if (isCurrent(folder.id, generation)) {
        setLocations([])
        setReadError(errBody(error) ?? { message: errMsg(error) })
      }
    }
  }, [projectId])

  useEffect(() => {
    setOpenFiles([])
    if (!selectedFolder) {
      setCenterView({ mode: 'empty' })
      setSelectedFilePath(null)
      fileSelectionGeneration.current += 1
      readGeneration.current += 1
      activeFolderId.current = null
      setLocations([])
      setGitStatus(null)
      setFileRevisions([])
      setFileDraft(null)
      setDraftLoading(false)
      setHistoryOpen(false)
      setRevisionPreview(null)
      setReadError(null)
      setCenterLoading(false)
      setCurrentFileAttachment(null)
      return
    }
    const generation = ++readGeneration.current
    activeFolderId.current = selectedFolder.id
    fileSelectionGeneration.current += 1
    fileCache.current.clear()
    setCenterView({ mode: 'empty' })
    setCurrentFileAttachment(null)
    setSelectedFilePath(null)
    setCenterLoading(false)
    setLocations([])
    setGitStatus(null)
    setFileRevisions([])
    setFileDraft(null)
    setDraftLoading(false)
    setHistoryOpen(false)
    setRevisionPreview(null)
    setReadError(null)
    void loadLocations(selectedFolder, generation)
    void loadTree(selectedFolder, generation)
    void loadGitStatus(selectedFolder, generation)
  }, [selectedFolder, loadLocations, loadTree, loadGitStatus])

  const loadFileRevisions = useCallback(async (folder: ProjectFolder, path: string, generation = readGeneration.current) => {
    try {
      const revisions = await projectFoldersApi.fileRevisions(projectId, folder.id, path)
      if (isCurrent(folder.id, generation)) setFileRevisions(revisions)
    } catch {
      // The file itself remains usable when history is temporarily unavailable.
      if (isCurrent(folder.id, generation)) setFileRevisions([])
    }
  }, [projectId])

  const refreshAfterFileMutation = useCallback(async (folder: ProjectFolder, path: string, generation = readGeneration.current) => {
    setReadError(null)
    void loadTree(folder, generation)
    void loadGitStatus(folder, generation)
    await loadFileRevisions(folder, path, generation)
  }, [loadFileRevisions, loadGitStatus, loadTree])

  const retryReads = useCallback(() => {
    if (!selectedFolder) return
    const generation = ++readGeneration.current
    activeFolderId.current = selectedFolder.id
    setLocations([])
    setGitStatus(null)
    setFileRevisions([])
    setReadError(null)
    void loadLocations(selectedFolder, generation)
    void loadTree(selectedFolder, generation)
    void loadGitStatus(selectedFolder, generation)
  }, [selectedFolder, loadLocations, loadTree, loadGitStatus])

  useEffect(() => {
    if (!selectedFolder) return
    return subscribeProjectFolderContentChanged(({ projectFolderIds }) => {
      if (!projectFolderIds.includes(selectedFolder.id)) return
      const generation = ++readGeneration.current
      activeFolderId.current = selectedFolder.id
      fileCache.current.clear()
      setReadError(null)
      void loadTree(selectedFolder, generation)
      void loadGitStatus(selectedFolder, generation)
    })
  }, [selectedFolder, loadGitStatus, loadTree])

  const linkedFile = searchParams.get('path')
  const openedLink = useRef<string | null>(null)
  useEffect(() => {
    if (!linkedFile || !selectedFolder || foldersLoading || mutationLoading || (preselectedId && selectedFolder.id !== preselectedId)) return
    const key = `${navigationKey}:${selectedFolder.id}:${linkedFile}`
    if (openedLink.current === key) return
    openedLink.current = key
    // The ordinary selection path preserves draft flushing, ACL failures and stale-read fencing.
    void handleFileSelect(linkedFile)
    // Selection is an explicit URL action, not something edits should repeat.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navigationKey, linkedFile, selectedFolder, foldersLoading, mutationLoading, preselectedId])

  function flushEditorBeforeNavigation(message: string): boolean | Promise<boolean> {
    const editor = editorRef.current
    if (!editor?.hasPendingChanges()) return true
    return editor.flush().then(() => true).catch(() => {
      toast.error(message)
      return false
    })
  }

  async function handleFileSelect(path: string, mode: 'preview' | 'pinned' = 'preview') {
    if (!selectedFolder || mutationLoading) return
    if (mode === 'pinned' && centerView.mode === 'file' && centerView.data.path === path && selectedFilePath === path && openFiles.includes(path)) {
      pinFile(path)
      return
    }
    const ready = flushEditorBeforeNavigation('Save the current draft before switching files')
    if (ready !== true && !await ready) return
    const folderId = selectedFolder.id
    const generation = readGeneration.current
    const selection = ++fileSelectionGeneration.current
    const cacheKey = fileCacheKey(folderId, path)
    const cachedFile = fileCache.current.get(cacheKey)
    setSelectedFilePath(path)
    // Draft and revision state follow the displayed file, until the next
    // file can actually be shown.
    const showFile = (data: FileContent) => {
      openFileTab(path, mode === 'pinned')
      setCenterView({ mode: 'file', data })
      setCenterLoading(false)
      setHistoryOpen(false)
      setRevisionPreview(null)
      setFileRevisions([])
      setFileDraft(null)
      setDraftLoading(typeof projectFoldersApi.draft === 'function')
    }
    if (cachedFile) {
      showFile(cachedFile)
    } else {
      setCenterLoading(true)
    }
    // Revision history is supplementary: start it with the file read, but do
    // not make the file viewer wait for a second round trip before appearing.
    const revisionsPromise = projectFoldersApi.fileRevisions(projectId, folderId, path)
      .catch(() => [] as ProjectFileRevision[])
    const draftPromise = typeof projectFoldersApi.draft === 'function'
      ? projectFoldersApi.draft(projectId, folderId, path).catch(() => null)
      : Promise.resolve(null)
    const isCurrentSelection = () => (
      selection === fileSelectionGeneration.current
      && isCurrent(folderId, generation)
    )
    try {
      const fc = await projectFoldersApi.file(projectId, folderId, path).catch(error => {
        const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined
        if (!cachedFile || status === 401 || status === 403 || status === 404) throw error
        if (isCurrentSelection()) toast.error(errMsg(error))
        return null
      })
      if (!isCurrentSelection()) return
      if (fc) {
        if (!cachedFile) {
          const ready = flushEditorBeforeNavigation('Save the current draft before switching files')
          const canSwitch = ready === true || await ready
          if (!isCurrentSelection()) return
          if (!canSwitch) {
            setSelectedFilePath(centerView.mode === 'file' ? centerView.data.path : null)
            return
          }
        }
        fileCache.current.set(cacheKey, fc)
        if (!cachedFile) showFile(fc)
        else setCenterView({ mode: 'file', data: fc })
      }
      const draft = await draftPromise
      if (isCurrentSelection()) {
        setFileDraft(draft)
        setDraftLoading(false)
      }
      const revisions = await revisionsPromise
      if (isCurrentSelection()) setFileRevisions(revisions)
    } catch (e) {
      if (isCurrentSelection()) {
        toast.error(errMsg(e))
        if (!cachedFile) {
          setSelectedFilePath(centerView.mode === 'file' ? centerView.data.path : null)
        }
      }
    } finally {
      if (isCurrentSelection()) {
        setCenterLoading(false)
        setDraftLoading(false)
      }
    }
  }

  async function closeFile(path: string | null) {
    if (mutationLoading) return
    if (path !== selectedFilePath && !(centerView.mode === 'file' && centerView.data.path === path)) {
      setOpenFiles(current => current.filter(item => item !== path))
      return
    }
    const ready = flushEditorBeforeNavigation('Save the current draft before closing the file')
    if (ready !== true && !await ready) return
    fileSelectionGeneration.current += 1
    const remaining = openFiles.filter(item => item !== path)
    setOpenFiles(remaining)
    setCenterView({ mode: 'empty' })
    setSelectedFilePath(null)
    setCenterLoading(false)
    setFileDraft(null)
    setDraftLoading(false)
    setHistoryOpen(false)
    setRevisionPreview(null)
    setCurrentFileAttachment(null)
    const next = remaining[Math.max(0, openFiles.indexOf(path ?? '') - 1)] ?? remaining[0]
    if (next) await handleFileSelect(next)
  }

  async function handleNewFile() {
    if (!selectedFolder) return
    const ready = flushEditorBeforeNavigation('Save the current draft before opening a new file')
    if (ready !== true && !await ready) return
    fileSelectionGeneration.current += 1
    setReadError(null)
    setSelectedFilePath(null)
    setFileRevisions([])
    setFileDraft(null)
    setDraftLoading(false)
    setCenterView({ mode: 'new-file' })
  }

  const draftSpaceId = useMatch('/spaces/:spaceId/*')?.params.spaceId
  async function handleDraftUpsert(input: DraftMutationInput): Promise<ProjectFileDraft> {
    if (!selectedFolder || typeof projectFoldersApi.upsertDraft !== 'function') throw new Error('Draft autosave is unavailable')
    try {
      return await (draftSpaceId
        ? projectFoldersApi.upsertDraft(projectId, selectedFolder.id, input, undefined, draftSpaceId)
        : projectFoldersApi.upsertDraft(projectId, selectedFolder.id, input))
    } catch (error) {
      toast.error(errMsg(error))
      throw error
    }
  }

  async function handleDraftDiscard(draft: ProjectFileDraft): Promise<void> {
    if (!selectedFolder || typeof projectFoldersApi.discardDraft !== 'function') throw new Error('Draft discard is unavailable')
    await projectFoldersApi.discardDraft(projectId, selectedFolder.id, draft.id, draft.version)
    toast.success('Draft discarded')
  }

  async function handleDraftSave(
    draft: ProjectFileDraft,
    options: { confirmMixedLineEndingNormalization?: boolean; retryIntentId?: string } = {},
  ): Promise<ProjectFileDraftSave> {
    if (!selectedFolder || typeof projectFoldersApi.saveDraft !== 'function') throw new Error('Draft save is unavailable')
    setMutationLoading(true)
    try {
      const result = await projectFoldersApi.saveDraft(
        projectId,
        selectedFolder.id,
        draft.id,
        draft.version,
        options.confirmMixedLineEndingNormalization === true,
        undefined,
        { spaceId: draft.space_id, retryIntentId: options.retryIntentId },
      )
      const generation = readGeneration.current
      if (isCurrent(selectedFolder.id, generation)) {
        setReadError(null)
        if('current_draft' in result)setFileDraft(result.current_draft??null)
        else if (result.draft_deleted) setFileDraft(null)
        fileCache.current.set(fileCacheKey(selectedFolder.id, result.file.path), result.file)
        setCenterView({ mode: 'file', data: result.file })
        setSelectedFilePath(result.file.path)
        openFileTab(result.file.path, true)
        setFileRevisions(previous => [result.revision, ...previous.filter(item => item.id !== result.revision.id)])
        await refreshAfterFileMutation(selectedFolder, result.file.path, generation)
      }
      toast.success('File saved to the Project Folder')
      return result
    } catch (error) {
      toast.error(errMsg(error))
      throw error
    } finally {
      setMutationLoading(false)
    }
  }

  async function handleDraftRebase(input: DraftMutationInput): Promise<ProjectFileDraft> {
    if (!selectedFolder || typeof projectFoldersApi.rebaseDraft !== 'function') throw new Error('Draft rebase is unavailable')
    const expectedVersion = input.expected_version
    if (expectedVersion === undefined || expectedVersion === null) throw new Error('Draft rebase requires an acknowledged version')
    try {
      const result = await projectFoldersApi.rebaseDraft(projectId, selectedFolder.id, {
        ...input,
        expected_version: expectedVersion,
      })
      toast.success('Draft rebased on the current Folder file')
      return result
    } catch (error) {
      toast.error(errMsg(error))
      throw error
    }
  }

  async function handleCloseFailedSave(intentId: string, draft: ProjectFileDraft): Promise<void> {
    try {
      await projectFoldersApi.closeFailedDraftSave(draft.project_id, draft.project_folder_id, intentId, draft.space_id)
    } catch (error) {
      toast.error(errMsg(error))
      throw error
    }
  }

  async function handleConvertFile(): Promise<void> {
    if (!selectedFolder || centerLoading || centerView.mode !== 'file') return
    const folderId = selectedFolder.id
    const path = centerView.data.path
    const generation = readGeneration.current
    const selection = fileSelectionGeneration.current
    const converted = await projectFoldersApi.file(projectId, folderId, path, { convertUtf8: true })
    if (selection !== fileSelectionGeneration.current || !isCurrent(folderId, generation)) return
    setCenterView({ mode: 'file', data: converted })
    fileCache.current.set(fileCacheKey(folderId, path), converted)
    toast.success('UTF-16 preview converted to an editable UTF-8 draft')
  }

  async function openRevisionPreview(revision: ProjectFileRevision): Promise<void> {
    if (!selectedFolder || centerLoading || typeof projectFoldersApi.previewRevision !== 'function') return
    const folderId = selectedFolder.id
    const generation = readGeneration.current
    const selection = fileSelectionGeneration.current
    const request = ++previewGeneration.current
    const isCurrentPreview = () => request === previewGeneration.current
      && selection === fileSelectionGeneration.current && isCurrent(folderId, generation)
    setRevisionPreview(null)
    try {
      const preview = await projectFoldersApi.previewRevision(projectId, folderId, revision.id)
      if (isCurrentPreview()) setRevisionPreview(preview)
    } catch (error) {
      if (isCurrentPreview()) toast.error(errMsg(error))
    }
  }

  async function restoreRevisionAsDraft(): Promise<void> {
    if (!selectedFolder || centerLoading || !revisionPreview || typeof projectFoldersApi.restoreRevisionAsDraft !== 'function') return
    const folderId = selectedFolder.id
    const generation = readGeneration.current
    const selection = fileSelectionGeneration.current
    const request = ++previewGeneration.current
    try {
      const draft = await projectFoldersApi.restoreRevisionAsDraft(projectId, folderId, revisionPreview.revision.id)
      if (request !== previewGeneration.current || selection !== fileSelectionGeneration.current || !isCurrent(folderId, generation)) return
      setFileDraft(draft)
      setHistoryOpen(false)
      setRevisionPreview(null)
      toast.success('Revision restored as a draft')
    } catch (error) {
      toast.error(errMsg(error))
    }
  }

  async function handleDiffSelect(file: GitChangedFile) {
    if (!selectedFolder) return
    const ready = flushEditorBeforeNavigation('Save the current draft before opening a diff')
    if (ready !== true && !await ready) return
    const folderId = selectedFolder.id
    const generation = readGeneration.current
    const selection = ++fileSelectionGeneration.current
    setSelectedFilePath(file.path)
    setCenterLoading(true)
    try {
      const { diff } = await projectFoldersApi.gitDiff(projectId, selectedFolder.id, file.path)
      if (selection === fileSelectionGeneration.current && isCurrent(folderId, generation)) {
        setCenterView({ mode: 'diff', diff, path: file.path })
      }
    } catch (e) {
      if (selection === fileSelectionGeneration.current && isCurrent(folderId, generation)) toast.error(errMsg(e))
    } finally {
      if (selection === fileSelectionGeneration.current && isCurrent(folderId, generation)) setCenterLoading(false)
    }
  }

  const treeChanges = useMemo(() => changeIndex(gitStatus?.files ?? []), [gitStatus])
  const gitGroups: Record<string, GitChangedFile[]> = {}
  for (const f of gitStatus?.files ?? []) {
    ;(gitGroups[f.status] ??= []).push(f)
  }
  const gitGroupOrder = ['modified', 'added', 'deleted', 'untracked', 'renamed'] as const
  // Dispatch binds the Folder's sole active Location. Stale/archived copies
  // remain visible in settings but are never implicit execution targets.
  const selectedLocation = locations.find(location => location.status === 'active') ?? null

  async function handleFolderChange(id: string): Promise<void> {
    const nextFolder = folders.find(f => f.id === id) ?? null
    if (nextFolder?.id === selectedFolder?.id) return
    const ready = flushEditorBeforeNavigation('Save the current draft before switching Folders')
    if (ready !== true && !await ready) return
    setManuallySelectedFolderId(nextFolder?.id ?? null)
    setDismissedFolderNoticeId(null)
    setSelectedFolder(nextFolder)
  }

  // One dialog instance, at the same tree position whichever branch renders:
  // opened on arrival (`?setup=folder`) it is already showing while Folders
  // load, and the switch to the empty state must not unmount it and mount a
  // second one — that played the open animation twice.
  const createFolderDialog = (
    <CreateProjectFolderDialog
      projectId={projectId}
      open={createFolderOpen}
      onOpenChange={setCreateFolderOpen}
      onCreated={() => { void loadFolders() }}
    />
  )

  // Secondary entry: Agent workspaces are execution records, not Project Folders.
  const agentWorkspacesEntry = (
    <Button size="sm" variant="ghost" className="w-full justify-start gap-1.5" asChild>
      <Link to={`/projects/${projectId}/files/workspaces`}>
        <GitBranch className="size-3.5" aria-hidden="true" />
        {t('agent_workspaces_ui.entry')}
      </Link>
    </Button>
  )

  const foldersAlert = foldersError !== null && (
    <div role="alert" className="space-y-2 p-3 text-sm text-destructive">
      <p>{foldersError}</p>
      <Button size="sm" variant="outline" onClick={() => void loadFolders()}>{t('pagination.retry')}</Button>
    </div>
  )

  if (foldersError !== null && folders.length === 0) {
    return (
      <>
        {createFolderDialog}
        {foldersAlert}
        <div className="flex flex-wrap gap-2 px-3">
          <Button onClick={() => setCreateFolderOpen(true)}>Create or connect Folder</Button>
          {agentWorkspacesEntry}
        </div>
      </>
    )
  }

  if (!foldersLoading && folders.length === 0) {
    return (
      <>
        {createFolderDialog}
        <div className="p-6">
          <EmptyState
            title="No Project Folders yet"
            description="Create a managed Folder, clone a repository, or connect an allowed existing directory. Chat and non-file workflows remain available without a Folder."
            action={<div className="flex flex-wrap justify-center gap-2">
              <Button onClick={() => setCreateFolderOpen(true)}>Create or connect Folder</Button>
              {agentWorkspacesEntry}
            </div>}
          />
        </div>
      </>
    )
  }

  return (
    <>
    {createFolderDialog}
    <div className="flex flex-col overflow-hidden" style={{ height: 'calc(100vh - 56px)' }}>
      {foldersAlert}
      {/* This toolbar button acts on whichever Folder is selected rather than
          on one the user pointed at in a list, and unregistering removes the
          registration row outright, so name the target before doing it. */}
      <ConfirmDialog
        open={Boolean(folderToUnregister)}
        onOpenChange={open => { if (!open) setFolderToUnregister(null) }}
        title={`Unregister “${folderToUnregister?.name ?? ''}”?`}
        description="This Project stops tracking the Folder. The directory itself is never deleted, moved, or rewritten."
        confirmLabel="Unregister Folder"
        onConfirm={() => {
          const target = folderToUnregister
          setFolderToUnregister(null)
          if (target) void unregisterFolder(target)
        }}
      />
      <ConfirmDialog
        open={Boolean(draftsToConfirm)}
        onOpenChange={open => { if (!open) setDraftsToConfirm(null) }}
        title="Discard unsaved recovery drafts?"
        description={draftsToConfirm
          ? `${draftsToConfirm.activeDraftCount} unsaved recovery ${draftsToConfirm.activeDraftCount === 1 ? 'draft' : 'drafts'} from ${draftsToConfirm.affectedUserCount} ${draftsToConfirm.affectedUserCount === 1 ? 'person' : 'people'} will be removed with the registration. Files on disk are untouched.`
          : ''}
        confirmLabel="Unregister and discard drafts"
        onConfirm={() => {
          const target = draftsToConfirm?.folder
          if (target) void unregisterFolder(target, true)
        }}
      />
      <div className="@container/files-toolbar shrink-0 border-b border-border bg-card" data-testid="files-toolbar">
        <div className="flex min-h-[3.25rem] min-w-0 items-center gap-2 px-3 py-2.5 @lg/files-toolbar:gap-3 @lg/files-toolbar:px-4">
          <div
            className="hidden size-8 shrink-0 items-center justify-center rounded-lg @lg/files-toolbar:flex"
            style={{ background: 'color-mix(in oklch, var(--primary) 12%, transparent)', border: '1px solid color-mix(in oklch, var(--primary) 30%, transparent)' }}
          >
            <Folder className="size-4 text-primary" />
          </div>
          <h1 className="min-w-0 shrink-0 whitespace-nowrap text-sm font-semibold">Files &amp; Code</h1>

          {folders.length > 0 && (
            <div className="min-w-0 w-40 shrink @lg/files-toolbar:ml-2 @2xl/files-toolbar:shrink-0">
              <Select
                size="sm"
                value={selectedFolder?.id ?? ''}
                onChange={id => { void handleFolderChange(id) }}
                options={folders.map(f => ({ value: f.id, label: f.name }))}
                className="w-full"
              />
            </div>
          )}

          {((selectedLocation?.root_path ?? selectedLocation?.display_path) || selectedLocation?.execution_host_kind === 'remote') && (
            <div className="hidden min-w-0 items-center gap-1.5 @2xl/files-toolbar:flex">
              {(selectedLocation?.root_path ?? selectedLocation?.display_path) && (
                <span className="text-[10px] text-muted-foreground font-mono truncate max-w-[260px]">
                  {selectedLocation?.root_path ?? selectedLocation?.display_path}
                </span>
              )}
              {selectedLocation?.execution_host_kind === 'remote' && (
                <Badge variant="muted" className="min-w-0 max-w-40 px-1.5 text-[10px]" title={selectedLocation.host_name ?? 'remote host'}>
                  <span className="min-w-0 truncate">on {selectedLocation.host_name ?? 'remote host'}</span>
                </Badge>
              )}
            </div>
          )}

          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            <Button size="sm" variant="outline" className="px-1.5 @lg/files-toolbar:px-2.5" aria-label="New Folder" title="New Folder" onClick={() => setCreateFolderOpen(true)}>
              <FolderPlus className="size-3.5" />
              <span className="hidden @lg/files-toolbar:inline">New Folder</span>
            </Button>
            {selectedFolder && (
              <Button size="sm" variant="outline" className="px-1.5 @lg/files-toolbar:px-2.5" aria-label="New File" title="New File" onClick={handleNewFile} disabled={mutationLoading}>
                <FilePlus className="size-3.5" />
                <span className="hidden @lg/files-toolbar:inline">New File</span>
              </Button>
            )}
            {selectedFolder && (
              <button
                onClick={() => setFolderToUnregister(selectedFolder)}
                title={`Unregister ${selectedFolder.name}`}
                className="flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-destructive"
              >
                <Trash2 className="size-3" />
              </button>
            )}
            {selectedFolder && (
              <Link
                to={`/projects/${projectId}/folders/${selectedFolder.id}`}
                className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
              >
                <SettingsIcon className="size-3" />
              </Link>
            )}
            {selectedFolder && isReadErrorRetryable(readError) && (
              <button
                onClick={retryReads}
                className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
                aria-label="Retry Folder reads"
              >
                <RefreshCw className="size-3" />
              </button>
            )}
            {gitStatus?.branch && (
              <Badge variant="muted" className="max-w-24 gap-1 px-1.5 text-[10px]" title={gitStatus.branch}>
                <GitBranch className="size-2.5 shrink-0" />
                <span className="hidden truncate @lg/files-toolbar:inline">{gitStatus.branch}</span>
              </Badge>
            )}
          </div>
        </div>
      </div>

      {showFolderSwitchNotice && (
        <div role="status" aria-live="polite" className="shrink-0 flex items-start gap-2 border-b border-primary/20 bg-primary/5 px-4 py-2 text-xs text-muted-foreground">
          <Info className="mt-0.5 size-3.5 shrink-0 text-primary" aria-hidden="true" />
          <p className="min-w-0 flex-1">
            Folder switched. This conversation remains pinned to its original execution context and will not switch automatically. Start a new conversation or attach the new Folder explicitly to work there.
          </p>
          <button
            type="button"
            className="shrink-0 text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            aria-label="Dismiss Folder context notice"
            onClick={() => setDismissedFolderNoticeId(manuallySelectedFolderId)}
          >
            Dismiss
          </button>
        </div>
      )}

      <div className="flex-1 flex min-h-0">
        <div className="w-64 shrink-0 border-r border-border flex flex-col min-h-0 bg-card/50">
          <Tabs value={leftTab} onValueChange={value => setLeftTab(value as LeftTab)} className="flex flex-col flex-1 min-h-0">
            <div className="shrink-0 px-2 pt-2">
              <TabsList className="w-full grid grid-cols-2 h-8 text-[10px]">
                <TabsTrigger value="files" className="text-[10px] px-1 h-6 py-0 leading-none">Files</TabsTrigger>
                <TabsTrigger value="changes" className="text-[10px] px-1 h-6 py-0 leading-none">
                  Changes
                  {(gitStatus?.files.length ?? 0) > 0 && (
                    <span className="ml-1.5 inline-flex items-center justify-center min-w-4 h-4 px-1.5 rounded-full bg-accent text-accent-foreground text-xs font-semibold leading-none tabular-nums">
                      {gitStatus!.files.length}
                    </span>
                  )}
                </TabsTrigger>
              </TabsList>
              {/* Secondary entry beside the Folder's own Files/Changes: Agent
                  workspaces are execution records, not another Project Folder. */}
              <div className="mt-1">{agentWorkspacesEntry}</div>
            </div>

            <TabsContent value="files" className="flex-1 overflow-y-auto mt-0 px-1 py-1">
              {!selectedFolder ? (
                <p className="text-xs text-muted-foreground p-3">No Folder selected</p>
              ) : treeLoading ? (
                <p className="text-xs text-muted-foreground p-3 flex items-center gap-1.5">
                  <Loader className="size-3 animate-spin" /> Loading…
                </p>
              ) : readError ? (
                <ReadErrorState error={readError} onRetry={retryReads} />
              ) : !fileTree ? null : fileTree.type === 'dir' && (fileTree.children?.length ?? 0) === 0 ? (
                <p className="text-xs text-muted-foreground p-3">No files found</p>
              ) : (
                <FileTreeNode
                  node={fileTree}
                  key={selectedFolder?.id}
                  depth={0}
                  selectedPath={selectedFilePath}
                  onFileSelect={handleFileSelect}
                  changes={treeChanges}
                  loadDirectory={(path, offset) => projectFoldersApi.tree(projectId, selectedFolder!.id, path, offset)}
                />
              )}
            </TabsContent>

            <TabsContent value="changes" className="flex-1 overflow-y-auto mt-0 px-1 py-1">
              {!selectedFolder ? (
                <p className="text-xs text-muted-foreground p-3">No Folder selected</p>
              ) : gitLoading ? (
                <p className="text-xs text-muted-foreground p-3 flex items-center gap-1.5">
                  <Loader className="size-3 animate-spin" /> Loading…
                </p>
              ) : readError ? (
                <ReadErrorState error={readError} onRetry={retryReads} />
              ) : !gitStatus?.is_repo ? (
                <p className="text-xs text-muted-foreground p-3">Not a git repository</p>
              ) : gitStatus.files.length === 0 && !gitStatus.truncated ? (
                <p className="text-xs text-muted-foreground p-3">Working tree clean</p>
              ) : (
                <div className="space-y-3">
                  {gitStatus.truncated && (
                    <p role="status" className="text-xs text-warning px-2 py-1">
                      Showing the first {gitStatus.files.length} changed files; the list is incomplete.
                    </p>
                  )}
                  {gitGroupOrder.map(grp => {
                    const files = gitGroups[grp]
                    if (!files?.length) return null
                    return (
                      <div key={grp}>
                        <p className="text-[9px] font-bold uppercase tracking-widest text-muted-foreground px-2 py-1">
                          {grp} · {files.length}
                        </p>
                        {files.map(f => (
                          <button
                            key={f.path}
                            onClick={() => handleDiffSelect(f)}
                            className={[
                              'w-full flex items-center gap-1.5 py-[3px] px-2 text-xs text-left rounded-sm transition-colors',
                              selectedFilePath === f.path
                                ? 'bg-primary/10 text-primary'
                                : 'text-muted-foreground hover:text-foreground hover:bg-accent/50',
                            ].join(' ')}
                          >
                            <span className={`text-xs font-semibold px-1 rounded ${STATUS_VARIANT[f.status] ?? ''}`}>
                              {f.status[0].toUpperCase()}
                            </span>
                            <span className="truncate font-mono text-xs">{f.path}</span>
                          </button>
                        ))}
                      </div>
                    )
                  })}
                </div>
              )}
            </TabsContent>
          </Tabs>
        </div>

        <div className="relative flex-1 min-w-0 flex flex-col min-h-0 bg-background">
          {openFiles.length > 0 && (
            <div role="tablist" aria-label="Open files" className="flex shrink-0 items-end gap-0 overflow-x-auto bg-muted px-2 pt-2">
              {openFiles.map(path => (
                <DocumentTab key={path} fitLabel label={path.split('/').pop() ?? path} title={path}
                  active={selectedFilePath === path && centerView.mode === 'file'} preview={previewFilePath === path}
                  closeLabel="Close tab" onSelect={() => void handleFileSelect(path)}
                  onDoubleClick={() => pinFile(path)} onClose={() => void closeFile(path)} />
              ))}
            </div>
          )}
          {(centerView.mode === 'new-file' || centerView.mode === 'diff') && (
            <Button size="sm" variant="ghost" className="shrink-0 self-end" onClick={() => void closeFile(selectedFilePath)}>Close file</Button>
          )}
          {centerLoading && (centerView.mode === 'empty' || centerView.mode === 'new-file') ? (
            <div className="flex items-center justify-center h-full">
              <Loader className="size-5 animate-spin text-muted-foreground" />
            </div>
          ) : (
            <>
              {readError ? (
                <CenterEmpty
                  message={readErrorMessage(readError)}
                  action={isReadErrorRetryable(readError)
                    ? <Button size="sm" variant="outline" onClick={retryReads}>Retry</Button>
                    : undefined}
                />
              ) : centerView.mode === 'file' ? (
                <>
                  {selectedFolder && <div className="shrink-0 border-b border-border px-3 py-2">
                    <ProjectFileNoteReferences project={projectId} folder={selectedFolder.id} file={centerView.data.path} />
                  </div>}
                  <ProjectFileEditor
                    colorMode={theme}
                    ref={editorRef}
                    // Keyed on the file being rendered, never on the pending
                    // selection: the previous file stays visible while the next
                    // one loads, and remounting early pinned the editor's path
                    // state to the file it was replacing.
                    key={`file:${selectedFolder?.id ?? ''}:${centerView.data.path}`}
                    file={centerView.data}
                    initialLine={linkedFile === centerView.data.path ? Number(searchParams.get('line')) || undefined : undefined}
                    draft={fileDraft}
                    draftLoading={draftLoading}
                    saving={mutationLoading}
                    onDraftUpsert={handleDraftUpsert}
                    onDraftDiscard={handleDraftDiscard}
                    onDraftSave={handleDraftSave}
                    onCloseFailedSave={handleCloseFailedSave}
                    onDraftRebase={handleDraftRebase}
                    onConvert={centerView.data.conversion_available ? handleConvertFile : undefined}
                    onHistory={() => { setHistoryOpen(true); setRevisionPreview(null) }}
                    projectFolderId={selectedFolder?.id}
                    workspaceLocationId={selectedLocation?.id}
                    workspaceLocationAvailable={Boolean(selectedLocation?.execution_ready && selectedLocation.host_online)}
                    onAttachmentStateChange={publishCurrentFileAttachment}
                    onEdit={() => pinFile(centerView.data.path)}
                  />
                </>
              ) : centerView.mode === 'new-file' ? (
                <ProjectFileEditor
                  colorMode={theme}
                  ref={editorRef}
                  key={`new:${selectedFolder?.id ?? ''}`}
                  file={null}
                  draft={fileDraft}
                  draftLoading={draftLoading}
                  saving={mutationLoading}
                  onDraftUpsert={handleDraftUpsert}
                  onDraftDiscard={handleDraftDiscard}
                  onDraftSave={handleDraftSave}
                  onCloseFailedSave={handleCloseFailedSave}
                  onDraftRebase={handleDraftRebase}
                  onCancel={() => void closeFile(null)}
                  projectFolderId={selectedFolder?.id}
                  workspaceLocationId={selectedLocation?.id}
                  workspaceLocationAvailable={Boolean(selectedLocation?.execution_ready && selectedLocation.host_online)}
                  onAttachmentStateChange={publishCurrentFileAttachment}
                />
              ) : centerView.mode === 'diff' ? (
                <div className="flex flex-col h-full">
                  <div className="shrink-0 flex items-center gap-2 px-4 py-2 border-b border-border bg-muted/30">
                    <FileDiff className="size-3.5 text-muted-foreground" />
                    <span className="text-xs font-mono text-muted-foreground">{centerView.path}</span>
                  </div>
                  <div className="flex-1 min-h-0 overflow-auto">
                    <DiffViewer diff={centerView.diff} />
                  </div>
                </div>
              ) : <CenterEmpty />}
              {centerLoading && (
                <div role="status" aria-label="Loading file" className="pointer-events-none absolute inset-x-0 top-0 z-10 flex justify-center">
                  <span className="mt-1 flex items-center gap-1.5 rounded-full bg-background/90 px-2 py-0.5 text-[10px] text-muted-foreground shadow-sm">
                    <Loader className="size-3 animate-spin" /> Opening…
                  </span>
                </div>
              )}
              {historyOpen && centerView.mode === 'file' && (
                <div role="dialog" aria-label="File history" className="absolute inset-y-2 right-2 z-20 flex w-[min(28rem,calc(100%-1rem))] flex-col overflow-hidden rounded-lg border bg-background shadow-xl">
                  <div className="flex shrink-0 items-center justify-between border-b border-border px-3 py-2">
                    <div><p className="text-xs font-semibold">History</p><p className="text-[10px] text-muted-foreground">Restore a revision as a draft; the Folder file is never changed here.</p></div>
                    <Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-[10px]" onClick={() => { previewGeneration.current += 1; setHistoryOpen(false); setRevisionPreview(null) }}>Close</Button>
                  </div>
                  <div className="min-h-0 flex-1 overflow-auto p-2">
                    {fileRevisions.length === 0 ? <p className="p-2 text-xs text-muted-foreground">No retained revisions.</p> : (
                      <div className="space-y-1">
                        {fileRevisions.map(revision => (
                          <button key={revision.id} type="button" className="w-full rounded border px-2 py-1.5 text-left text-[10px] hover:bg-accent/50" onClick={() => void openRevisionPreview(revision)}>
                            <span className="font-mono">{revision.created_at || 'revision'}</span>
                            <span className="ml-2 text-muted-foreground">{revision.before_exists ? 'previous content' : 'file creation'}</span>
                          </button>
                        ))}
                      </div>
                    )}
                    {revisionPreview && (
                      <div className="mt-3 rounded border bg-muted/20 p-2">
                        <p className="mb-1 text-[10px] font-semibold">Preview</p>
                        <pre className="max-h-48 overflow-auto whitespace-pre-wrap font-mono text-[10px] text-muted-foreground">{revisionPreview.content ?? '(file did not exist before this revision)'}</pre>
                        <Button type="button" size="sm" className="mt-2 h-6 text-[10px]" onClick={() => void restoreRevisionAsDraft()}>Restore as draft</Button>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
    </>
  )
}
