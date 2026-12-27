import { ProjectFileNoteReferences } from '../knowledge/ObjectNoteReferences'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useMatch, useNavigationType, useParams, useSearchParams } from 'react-router-dom'
import { ArrowLeft, FolderPlus, FilePlus, GitBranch, FileDiff, Info, Loader, RefreshCw, Settings as SettingsIcon, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { SpaceLink as Link, useSpaceNavigate } from '../../core/spaceNav'
import { projectFoldersApi } from '../../api/client'
import { cn, errBody, errMsg, type ApiErrorDetails } from '../../lib/utils'
import type { FileContent, FileNode, GitChangedFile, GitStatus, ProjectFileDraft, ProjectFileDraftSave, ProjectFileRevision, ProjectFolder, WorkspaceLocation } from '../../types/api'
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
import { useConversationOverlay } from '../conversation/mobile/useConversationOverlay'
import { isNarrowViewport } from '../agent_work/useNarrowViewport'
import { useProjectFolderConversation } from '../projects/ProjectFolderConversationContext'
import { subscribeProjectFolderContentChanged } from '../../core/projectFolderEvents'
import { useAppTranslation } from '../../i18n'
import { formatDateTime, formatRelativeTime } from '../../i18n/format'
import { LocationSwitcher, MaterialsSearchForm, READING_PLACE } from '../projects/materials/MaterialsNavigation'
import { activeLocation, listProjectFolders, useFolderLocations } from '../projects/materials/folderPlaces'
import { forgetFile, noteOpenedFile } from '../projects/materials/recentFiles'
import { useSpace } from '../../contexts/SpaceContext'

const iconButton = 'size-8 text-muted-foreground max-md:size-[44px]'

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

type Translate = ReturnType<typeof useAppTranslation>['t']

function readErrorMessage(error: ReadError, t: Translate): string {
  const host = error.host_name ?? t('project_files.error.host')
  switch (error.code) {
    case 'host_offline':
      return t('project_files.error.offline', { host, when: formatRelativeTime(error.last_heartbeat_at, undefined, t('project_files.error.unknown')) })
    case 'host_not_owned':
      return t('project_files.error.not_owned', { host })
    case 'location_unknown_on_host':
      return t('project_files.error.unknown_location', { host })
    case 'unsupported_platform':
      return t('project_files.error.unsupported', { host })
    default:
      return error.message ?? t('project_files.error.other')
  }
}

function isReadErrorRetryable(error: ReadError | null): boolean {
  return !error || (error.code !== 'host_not_owned' && error.code !== 'location_unknown_on_host')
}

function ReadErrorState({ error, onRetry }: { error: ReadError; onRetry: () => void }) {
  const { t } = useAppTranslation()
  return (
    <div role="alert" className="flex flex-col items-start gap-2 p-3 text-xs text-muted-foreground">
      <p>{readErrorMessage(error, t)}</p>
      {isReadErrorRetryable(error) && <Button size="sm" variant="outline" onClick={onRetry}>{t('project_files.retry')}</Button>}
    </div>
  )
}

/** The query without what a phone lays over the page: the open file, the chat and its drawer. */
function withoutPhoneScreens(search: string): string {
  const params = new URLSearchParams(search)
  for (const name of ['fileView', 'projectChat', 'conversationDrawer']) params.delete(name)
  const text = params.toString()
  return text && `?${text}`
}

export default function ProjectFilesPage() {
  const { theme } = useTheme()
  const { t } = useAppTranslation()
  const navigate = useSpaceNavigate()
  const { projectId = '' } = useParams<{ projectId: string }>()
  const [searchParams, setSearchParams] = useSearchParams()
  const preselectedId = searchParams.get('folder')
  const { key: navigationKey, search: navigationSearch } = useLocation()
  const navigationType = useNavigationType()
  const { activeSpaceId, userId } = useSpace()
  const recentScope = activeSpaceId && userId ? { spaceId: activeSpaceId, userId, projectId } : null
  const consumedFolderLink = useRef<string | null>(null)

  const [folders, setFolders] = useState<ProjectFolder[]>([])
  const [selectedFolder, setSelectedFolder] = useState<ProjectFolder | null>(null)
  const { conversationFolderIds, setCurrentFileAttachment } = useProjectFolderConversation()
  const [manuallySelectedFolderId, setManuallySelectedFolderId] = useState<string | null>(null)
  const [dismissedFolderNoticeId, setDismissedFolderNoticeId] = useState<string | null>(null)
  const showFolderSwitchNotice = Boolean(
    manuallySelectedFolderId
    && conversationFolderIds !== null
    && !conversationFolderIds.includes(manuallySelectedFolderId)
    && dismissedFolderNoticeId !== manuallySelectedFolderId,
  )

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
  // On a phone an open file is one step in the browser's history, so the device's Back returns to the list.
  const phoneFile = useConversationOverlay('fileView')
  // What the address says is what is on screen: the Folder being browsed and the file open in it, so a reload,
  // Back and Forward come to the same place, and an older link is never acted on again. The list a phone comes
  // back to names no file. Written from the latest render: a draft may have been saved in between.
  const address = useRef<{ overlay: typeof phoneFile; search: URLSearchParams } | null>(null)
  address.current = { overlay: phoneFile, search: searchParams }
  useEffect(() => () => { address.current = null }, [])
  /** The file asked for last, shown or still opening; null while something else is. */
  const wantedFile = useRef<string | null>(null)
  const writeAddress = (path: string | null, options: { folderId?: string; content?: boolean; line?: string | null } = {}) => {
    const now = address.current, folderId = options.folderId ?? activeFolderId.current
    if (!now || !folderId) return
    const phone = isNarrowViewport()
    const write = (next: URLSearchParams) => {
      next.set('folder', folderId)
      if (path !== null) next.set('path', path); else next.delete('path')
      if (options.line) next.set('line', options.line); else next.delete('line')
    }
    if (options.content && phone && !now.overlay.open) { now.overlay.showWith(write); return }
    if (!options.content && now.overlay.open) { now.overlay.close(undefined, { drop: ['path', 'line'] }); return }
    const next = new URLSearchParams(now.search)
    write(next)
    if (next.toString() !== now.search.toString()) now.overlay.amend(write)
  }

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
      const next = await listProjectFolders(projectId, current)
      if (!next) return
      const collected = new Map(next.map(folder => [folder.id, folder]))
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
      if (target) void handleFolderChange(target.id, true)
      else {
        toast.error(t('project_files.link_unavailable'))
        if (selectedFolder) restoreAddress(selectedFolder.id)
      }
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
      toast.success(t('project_files.unregistered'))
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

  const linkedFile = searchParams.get('path')
  const shownFolderId = useRef<string | null>(null)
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
    // The first Folder to load may be the one a link opens a file in; only a switch starts at the list again.
    wantedFile.current = null
    // Nor does an address that names a file of this Folder: Back or Forward came to it.
    if (shownFolderId.current && phoneFile.open && !(linkedFile && preselectedId === selectedFolder?.id)) phoneFile.close(undefined, { drop: ['path', 'line'] })
    shownFolderId.current = selectedFolder?.id ?? null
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

  // A link without its `path` still being loaded has nothing to show; the list does.
  const phoneContent = phoneFile.open && Boolean(selectedFilePath || linkedFile || centerView.mode !== 'empty')
  const openedLink = useRef<string | null>(null)
  const linkVisit = useRef<{ key: string; search: string } | null>(null)
  const phoneLink = useRef<{ folderId: string; path: string; line: string | null } | null>(null)
  useEffect(() => {
    if (!selectedFolder || foldersLoading || mutationLoading || (preselectedId && selectedFolder.id !== preselectedId)) return
    const waiting = phoneLink.current
    if (waiting && !linkedFile) {
      phoneLink.current = null
      if (waiting.folderId === selectedFolder.id) void handleFileSelect(waiting.path, 'preview', waiting.line)
      return
    }
    if (!linkedFile) return
    const key = `${navigationKey}:${selectedFolder.id}:${linkedFile}`
    const before = linkVisit.current, search = withoutPhoneScreens(navigationSearch)
    linkVisit.current = { key: navigationKey, search }
    if (openedLink.current === key) return
    // Opening or leaving a phone screen over this page is not another visit to the link.
    if (before && before.key !== navigationKey && before.search === search && openedLink.current?.endsWith(`:${selectedFolder.id}:${linkedFile}`)
      && (search !== navigationSearch || navigationType !== 'PUSH')) { openedLink.current = key; return }
    openedLink.current = key
    const phone = isNarrowViewport()
    // The page's own writing, or the file already on screen.
    if (wantedFile.current === linkedFile && (!phone || phoneFile.open)) return
    // A phone opens a link in two steps, the list and the file over it, so Back returns to the list.
    if (phone && !phoneFile.open) {
      phoneLink.current = { folderId: selectedFolder.id, path: linkedFile, line: searchParams.get('line') }
      writeAddress(null)
      return
    }
    // The ordinary selection path preserves draft flushing, ACL failures and stale-read fencing.
    void handleFileSelect(linkedFile, 'preview', searchParams.get('line'))
    // Selection is an explicit URL action, not something edits should repeat.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navigationKey, navigationSearch, navigationType, linkedFile, selectedFolder, foldersLoading, mutationLoading, preselectedId])

  function flushEditorBeforeNavigation(message: string): boolean | Promise<boolean> {
    const editor = editorRef.current
    if (!editor?.hasPendingChanges()) return true
    return editor.flush().then(() => true).catch(() => {
      toast.error(message)
      return false
    })
  }

  /**
   * Puts what is really in view back in the address: the file given, or nothing when a phone shows its list. The
   * editor stays mounted behind that list with its edits, so what it holds is not what is on screen.
   */
  function addressShown(path: string | null, folderId?: string) {
    const inView = !isNarrowViewport() || Boolean(address.current?.overlay.open)
    wantedFile.current = inView ? path : null
    writeAddress(wantedFile.current, { folderId, content: inView && (path !== null || centerView.mode !== 'empty') })
  }

  /** The same, after something the page was asked for could not be opened. */
  function restoreAddress(folderId?: string) {
    addressShown(centerView.mode === 'file' ? centerView.data.path : null, folderId)
  }

  async function handleFileSelect(path: string, mode: 'preview' | 'pinned' = 'preview', line: string | null = null) {
    if (!selectedFolder || mutationLoading) return
    if (mode === 'pinned' && centerView.mode === 'file' && centerView.data.path === path && selectedFilePath === path && openFiles.includes(path)) {
      pinFile(path)
      writeAddress(path, { content: true })
      return
    }
    const ready = flushEditorBeforeNavigation(t('project_files.flush.files'))
    if (ready !== true && !await ready) {
      // Asked for the very file those edits are in: nothing is switched, so show it, or a phone could not get back to them.
      if (centerView.mode === 'file' && centerView.data.path === path) {
        wantedFile.current = path
        writeAddress(path, { content: true, line })
      } else restoreAddress()
      return
    }
    const folderId = selectedFolder.id
    const generation = readGeneration.current
    const selection = ++fileSelectionGeneration.current
    const cacheKey = fileCacheKey(folderId, path)
    const cachedFile = fileCache.current.get(cacheKey)
    setSelectedFilePath(path)
    wantedFile.current = path
    writeAddress(path, { content: true, line })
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
          const ready = flushEditorBeforeNavigation(t('project_files.flush.files'))
          const canSwitch = ready === true || await ready
          if (!isCurrentSelection()) return
          if (!canSwitch) {
            setSelectedFilePath(centerView.mode === 'file' ? centerView.data.path : null)
            restoreAddress()
            return
          }
        }
        fileCache.current.set(cacheKey, fc)
        if (recentScope) noteOpenedFile(recentScope, folderId, path)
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
        const status = e && typeof e === 'object' && 'status' in e ? e.status : undefined
        if (recentScope && (status === 403 || status === 404)) forgetFile(recentScope, folderId, path)
        toast.error(errMsg(e))
        if (!cachedFile) {
          setSelectedFilePath(centerView.mode === 'file' ? centerView.data.path : null)
          restoreAddress()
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
    const ready = flushEditorBeforeNavigation(t('project_files.flush.close'))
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
    wantedFile.current = null
    if (next) await handleFileSelect(next)
    else writeAddress(null)
  }

  async function handleNewFile() {
    if (!selectedFolder) return
    const ready = flushEditorBeforeNavigation(t('project_files.flush.new'))
    if (ready !== true && !await ready) return
    fileSelectionGeneration.current += 1
    setReadError(null)
    setSelectedFilePath(null)
    setFileRevisions([])
    setFileDraft(null)
    setDraftLoading(false)
    setCenterView({ mode: 'new-file' })
    wantedFile.current = null
    writeAddress(null, { content: true })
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
    toast.success(t('project_files.draft_discarded'))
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
        addressShown(result.file.path)
        openFileTab(result.file.path, true)
        setFileRevisions(previous => [result.revision, ...previous.filter(item => item.id !== result.revision.id)])
        await refreshAfterFileMutation(selectedFolder, result.file.path, generation)
      }
      toast.success(t('project_files.saved'))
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
      toast.success(t('project_files.rebased'))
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
    toast.success(t('project_files.converted'))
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
      toast.success(t('project_files.restored'))
    } catch (error) {
      toast.error(errMsg(error))
    }
  }

  async function handleDiffSelect(file: GitChangedFile) {
    if (!selectedFolder) return
    const ready = flushEditorBeforeNavigation(t('project_files.flush.diff'))
    if (ready !== true && !await ready) return
    const folderId = selectedFolder.id
    const generation = readGeneration.current
    const selection = ++fileSelectionGeneration.current
    setSelectedFilePath(file.path)
    wantedFile.current = null
    writeAddress(null, { content: true })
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
  const selectedLocation = activeLocation(locations)
  const otherLocations = useFolderLocations(projectId, folders, selectedFolder?.id)
  const places = useMemo(() => selectedFolder ? new Map(otherLocations).set(selectedFolder.id, selectedLocation) : otherLocations, [otherLocations, selectedFolder, selectedLocation])

  async function handleFolderChange(id: string, fromAddress = false): Promise<void> {
    const nextFolder = folders.find(f => f.id === id) ?? null
    if (nextFolder?.id === selectedFolder?.id) return
    const ready = flushEditorBeforeNavigation(t('project_files.flush.folders'))
    // The edits stay, and so does the Folder they belong to: the address goes back to it.
    if (ready !== true && !await ready) { restoreAddress(); return }
    setManuallySelectedFolderId(nextFolder?.id ?? null)
    setDismissedFolderNoticeId(null)
    setSelectedFolder(nextFolder)
    if (nextFolder && !fromAddress) writeAddress(null, { folderId: nextFolder.id })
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
    <Button size="sm" variant="ghost" className="w-full justify-start gap-1.5 max-md:h-[44px]" asChild>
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

  const backToMaterials = <Button size="sm" variant="ghost" asChild className="m-2 min-h-[44px] px-2 md:min-h-0"><Link to={`/projects/${projectId}/sources`}><ArrowLeft className="size-4" aria-hidden="true" />{t('materials.back')}</Link></Button>

  if (foldersError !== null && folders.length === 0) {
    return (
      <>
        {createFolderDialog}
        {backToMaterials}
        {foldersAlert}
        <div className="flex flex-wrap gap-2 px-3">
          <Button onClick={() => setCreateFolderOpen(true)}>{t('project_files.create_or_connect')}</Button>
          {agentWorkspacesEntry}
        </div>
      </>
    )
  }

  if (!foldersLoading && folders.length === 0) {
    return (
      <>
        {createFolderDialog}
        {backToMaterials}
        <div className="p-6">
          <EmptyState
            title={t('project_files.empty_title')}
            description={t('project_files.empty_help')}
            action={<div className="flex flex-wrap justify-center gap-2">
              <Button onClick={() => setCreateFolderOpen(true)}>{t('project_files.create_or_connect')}</Button>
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
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <h1 className="sr-only">{t('project_files.title')}</h1>
      {foldersAlert}
      {/* This toolbar button acts on whichever Folder is selected rather than
          on one the user pointed at in a list, and unregistering removes the
          registration row outright, so name the target before doing it. */}
      <ConfirmDialog
        open={Boolean(folderToUnregister)}
        onOpenChange={open => { if (!open) setFolderToUnregister(null) }}
        title={t('project_files.unregister_title', { name: folderToUnregister?.name ?? '' })}
        description={t('project_files.unregister_help')}
        confirmLabel={t('project_files.unregister_confirm')}
        onConfirm={() => {
          const target = folderToUnregister
          setFolderToUnregister(null)
          if (target) void unregisterFolder(target)
        }}
      />
      <ConfirmDialog
        open={Boolean(draftsToConfirm)}
        onOpenChange={open => { if (!open) setDraftsToConfirm(null) }}
        title={t('project_files.drafts_title')}
        description={draftsToConfirm
          ? t('project_files.drafts_help', { drafts: t('project_files.drafts', { count: draftsToConfirm.activeDraftCount }), people: t('project_files.people', { count: draftsToConfirm.affectedUserCount }) })
          : ''}
        confirmLabel={t('project_files.drafts_confirm')}
        onConfirm={() => {
          const target = draftsToConfirm?.folder
          if (target) void unregisterFolder(target, true)
        }}
      />
      {showFolderSwitchNotice && (
        <div role="status" aria-live="polite" className="shrink-0 flex items-start gap-2 border-b border-primary/20 bg-primary/5 px-4 py-2 text-xs text-muted-foreground">
          <Info className="mt-0.5 size-3.5 shrink-0 text-primary" aria-hidden="true" />
          <p className="min-w-0 flex-1">
            {t('project_files.switched')}
          </p>
          <button
            type="button"
            className="shrink-0 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            aria-label={t('project_files.dismiss_label')}
            onClick={() => setDismissedFolderNoticeId(manuallySelectedFolderId)}
          >
            {t('project_files.dismiss')}
          </button>
        </div>
      )}

      <div className="flex-1 flex min-h-0">
        {/* A phone shows one level at a time: this list, then the file with a way back. The editor stays mounted behind the list, so a draft is never lost to it. */}
        <aside aria-label={t('materials.browse')} data-testid="files-sidebar" className={cn('flex min-h-0 w-64 shrink-0 flex-col border-r border-border bg-card/50 max-md:w-full max-md:border-r-0', phoneContent && 'max-md:hidden')}>
          <div className="shrink-0 space-y-2 px-2 pt-2">
            <Button size="sm" variant="ghost" asChild className="-ml-1 min-h-[44px] px-2 md:hidden"><Link to={`/projects/${projectId}/sources`}><ArrowLeft className="size-4" aria-hidden="true" />{t('materials.back')}</Link></Button>
            <LocationSwitcher className="w-full max-md:[&_button]:min-h-[44px]" value={selectedFolder?.id ?? ''} folders={folders} locations={places}
              onChange={id => { if (id === READING_PLACE) navigate(`/projects/${projectId}/sources`); else void handleFolderChange(id) }} />
            <MaterialsSearchForm projectId={projectId} />
            {selectedFolder && <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 px-1 text-xs text-muted-foreground">
              {(selectedLocation?.root_path ?? selectedLocation?.display_path) && <span className="min-w-0 max-w-full truncate font-mono" title={selectedLocation?.root_path ?? selectedLocation?.display_path ?? undefined}>{selectedLocation?.root_path ?? selectedLocation?.display_path}</span>}
              {selectedLocation?.execution_host_kind === 'remote' && <span className="min-w-0 truncate">{t('project_files.on_host', { host: selectedLocation.host_name ?? t('project_files.remote_host') })}</span>}
              {gitStatus?.branch && <span className="flex min-w-0 max-w-full items-center gap-1" title={gitStatus.branch}><GitBranch className="size-3 shrink-0" aria-hidden="true" /><span className="truncate">{gitStatus.branch}</span></span>}
            </p>}
            <div className="flex items-center">
              {selectedFolder && <Button size="icon" variant="ghost" className={iconButton} aria-label={t('project_files.new_file')} title={t('project_files.new_file')} onClick={handleNewFile} disabled={mutationLoading}><FilePlus className="size-4" /></Button>}
              <Button size="icon" variant="ghost" className={iconButton} aria-label={t('project_files.new_folder')} title={t('project_files.new_folder')} onClick={() => setCreateFolderOpen(true)}><FolderPlus className="size-4" /></Button>
              {selectedFolder && isReadErrorRetryable(readError) && <Button size="icon" variant="ghost" className={iconButton} aria-label={t('project_files.retry_reads')} title={t('project_files.retry_reads')} onClick={retryReads}><RefreshCw className="size-4" /></Button>}
              {selectedFolder && <Button size="icon" variant="ghost" asChild className={cn(iconButton, 'ml-auto')}><Link to={`/projects/${projectId}/folders/${selectedFolder.id}`} aria-label={t('project_files.settings')} title={t('project_files.settings')}><SettingsIcon className="size-4" /></Link></Button>}
              {selectedFolder && <Button size="icon" variant="ghost" className={cn(iconButton, 'hover:text-destructive')} aria-label={t('project_files.unregister', { name: selectedFolder.name })} title={t('project_files.unregister', { name: selectedFolder.name })} onClick={() => setFolderToUnregister(selectedFolder)}><Trash2 className="size-4" /></Button>}
            </div>
          </div>
          <Tabs value={leftTab} onValueChange={value => setLeftTab(value as LeftTab)} className="flex flex-col flex-1 min-h-0">
            <div className="shrink-0 px-2 pt-2">
              <TabsList className="w-full grid grid-cols-2 h-8 max-md:h-[52px]">
                <TabsTrigger value="files" className="h-6 px-1 py-0 text-xs leading-none max-md:h-[44px] max-md:text-sm">{t('project_files.files')}</TabsTrigger>
                <TabsTrigger value="changes" className="h-6 px-1 py-0 text-xs leading-none max-md:h-[44px] max-md:text-sm">
                  {t('project_files.changes')}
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

            <TabsContent value="files" data-launcher-clearance className="flex-1 overflow-y-auto mt-0 px-1 py-1">
              {!selectedFolder ? (
                <p className="text-xs text-muted-foreground p-3">{t('project_files.no_folder')}</p>
              ) : treeLoading ? (
                <p className="text-xs text-muted-foreground p-3 flex items-center gap-1.5">
                  <Loader className="size-3 animate-spin" /> {t('project_files.loading')}
                </p>
              ) : readError ? (
                <ReadErrorState error={readError} onRetry={retryReads} />
              ) : !fileTree ? null : fileTree.type === 'dir' && (fileTree.children?.length ?? 0) === 0 ? (
                <p className="text-xs text-muted-foreground p-3">{t('project_files.no_files')}</p>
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

            <TabsContent value="changes" data-launcher-clearance className="flex-1 overflow-y-auto mt-0 px-1 py-1">
              {!selectedFolder ? (
                <p className="text-xs text-muted-foreground p-3">{t('project_files.no_folder')}</p>
              ) : gitLoading ? (
                <p className="text-xs text-muted-foreground p-3 flex items-center gap-1.5">
                  <Loader className="size-3 animate-spin" /> {t('project_files.loading')}
                </p>
              ) : readError ? (
                <ReadErrorState error={readError} onRetry={retryReads} />
              ) : !gitStatus?.is_repo ? (
                <p className="text-xs text-muted-foreground p-3">{t('project_files.not_repo')}</p>
              ) : gitStatus.files.length === 0 && !gitStatus.truncated ? (
                <p className="text-xs text-muted-foreground p-3">{t('project_files.clean')}</p>
              ) : (
                <div className="space-y-3">
                  {gitStatus.truncated && (
                    <p role="status" className="text-xs text-warning px-2 py-1">
                      {t('project_files.truncated', { count: gitStatus.files.length })}
                    </p>
                  )}
                  {gitGroupOrder.map(grp => {
                    const files = gitGroups[grp]
                    if (!files?.length) return null
                    return (
                      <div key={grp}>
                        <p className="text-xs font-medium text-muted-foreground px-2 py-1">
                          {t(`project_files.status.${grp}`)} · {files.length}
                        </p>
                        {files.map(f => (
                          <button
                            key={f.path}
                            onClick={() => handleDiffSelect(f)}
                            className={[
                              'w-full flex items-center gap-1.5 py-[3px] px-2 text-xs text-left rounded-sm transition-colors max-md:min-h-[44px] max-md:gap-2.5',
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
        </aside>

        <div data-testid="files-content" className={cn('relative flex-1 min-w-0 flex flex-col min-h-0 bg-background', !phoneContent && 'max-md:hidden')}>
          <Button size="sm" variant="ghost" className="min-h-[44px] shrink-0 self-start px-3 md:hidden" onClick={() => phoneFile.close(undefined, { drop: ['path', 'line'] })}><ArrowLeft className="size-4" aria-hidden="true" />{t('project_files.back_to_list')}</Button>
          {openFiles.length > 0 && (
            <div role="tablist" aria-label={t('project_files.open_files')} className="flex shrink-0 items-end gap-0 overflow-x-auto bg-muted px-2 pt-2 max-md:pt-0">
              {openFiles.map(path => (
                <DocumentTab key={path} fitLabel label={path.split('/').pop() ?? path} title={path}
                  active={selectedFilePath === path && centerView.mode === 'file'} preview={previewFilePath === path}
                  closeLabel={t('project_files.close_tab')} onSelect={() => void handleFileSelect(path)}
                  onDoubleClick={() => pinFile(path)} onClose={() => void closeFile(path)} />
              ))}
            </div>
          )}
          {(centerView.mode === 'new-file' || centerView.mode === 'diff') && (
            <Button size="sm" variant="ghost" className="shrink-0 self-end max-md:h-[44px]" onClick={() => void closeFile(selectedFilePath)}>{t('project_files.close_file')}</Button>
          )}
          {centerLoading && (centerView.mode === 'empty' || centerView.mode === 'new-file') ? (
            <div className="flex items-center justify-center h-full">
              <Loader className="size-5 animate-spin text-muted-foreground" />
            </div>
          ) : (
            <>
              {readError ? (
                <CenterEmpty
                  message={readErrorMessage(readError, t)}
                  action={isReadErrorRetryable(readError)
                    ? <Button size="sm" variant="outline" onClick={retryReads}>{t('project_files.retry')}</Button>
                    : undefined}
                />
              ) : centerView.mode === 'file' ? (
                <>
                  {selectedFolder && <div className="shrink-0 border-b border-border px-3 py-2 max-md:py-0">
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
                <div role="status" aria-label={t('project_files.loading_file')} className="pointer-events-none absolute inset-x-0 top-0 z-10 flex justify-center">
                  <span className="mt-1 flex items-center gap-1.5 rounded-full bg-background/90 px-2 py-0.5 text-xs text-muted-foreground shadow-sm">
                    <Loader className="size-3 animate-spin" /> {t('project_files.opening')}
                  </span>
                </div>
              )}
              {historyOpen && centerView.mode === 'file' && (
                <div role="dialog" aria-label={t('project_files.history')} className="absolute inset-y-2 right-2 z-20 flex w-[min(28rem,calc(100%-1rem))] flex-col overflow-hidden rounded-lg border bg-background shadow-xl">
                  <div className="flex shrink-0 items-center justify-between border-b border-border px-3 py-2">
                    <div><p className="text-xs font-semibold">{t('project_files.history_title')}</p><p className="text-xs text-muted-foreground">{t('project_files.history_help')}</p></div>
                    <Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={() => { previewGeneration.current += 1; setHistoryOpen(false); setRevisionPreview(null) }}>{t('project_files.close')}</Button>
                  </div>
                  <div className="min-h-0 flex-1 overflow-auto p-2">
                    {fileRevisions.length === 0 ? <p className="p-2 text-xs text-muted-foreground">{t('project_files.no_revisions')}</p> : (
                      <div className="space-y-1">
                        {fileRevisions.map(revision => (
                          <button key={revision.id} type="button" className="w-full rounded border px-2 py-1.5 text-left text-xs hover:bg-accent/50" onClick={() => void openRevisionPreview(revision)}>
                            <span className="font-mono">{revision.created_at ? formatDateTime(revision.created_at) : '—'}</span>
                            <span className="ml-2 text-muted-foreground">{t(revision.before_exists ? 'project_files.previous' : 'project_files.creation')}</span>
                          </button>
                        ))}
                      </div>
                    )}
                    {revisionPreview && (
                      <div className="mt-3 rounded border bg-muted/20 p-2">
                        <p className="mb-1 text-xs font-semibold">{t('project_files.preview')}</p>
                        <pre className="max-h-48 overflow-auto whitespace-pre-wrap font-mono text-xs text-muted-foreground">{revisionPreview.content ?? t('project_files.did_not_exist')}</pre>
                        <Button type="button" size="sm" className="mt-2 h-6 text-xs" onClick={() => void restoreRevisionAsDraft()}>{t('project_files.restore')}</Button>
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
