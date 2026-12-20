import { useProjectPluginLayout } from '../plugins/ProjectPluginNavigation'
import { isNotFoundError } from '../../lib/utils'
import ProjectDetailPage from './ProjectDetailPage'
import {useSpace} from '../../contexts/SpaceContext'
import {registerInMemoryResidue,sessionEpoch} from '../../lib/sessionResidue'
import { NoteDock } from '../../components/editor/NoteDock'
import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import {useProjectLiveRefresh} from '../../hooks/useProjectLiveRefresh'
import { useAppTranslation } from '../../i18n'
import { Outlet, useLocation, useMatch, useParams } from 'react-router-dom'
import { projectsApi } from '../../api/client'
import type { Project, ProjectOverview } from '../../types/api'
import { cn } from '../../lib/utils'
import ProjectChatSidecar from './sidecar/ProjectChatSidecar'
import { REVIEW_ATTENTION_CHANGED_EVENT } from '../../core/reviewAttention'
import { useDeclareProjectCaptureProject } from '../../contexts/CaptureContext'
import { ProjectAttentionLinks, ProjectNavigation } from './ProjectNavigation'
import { ProjectFolderConversationProvider } from './ProjectFolderConversationContext'
import { useProjectContentEdge } from './useProjectContentEdge'

/**
 * What the Area routes read from this layout. `OverviewPage` is the Project's
 * index page, which this layout already loads statically for the no-access
 * view; the index route renders it from here instead of through its own lazy
 * boundary, because a second Suspense reveal is throttled by React for 300 ms.
 */
export interface ProjectAreaOutletContext {
  onAccessChanged: () => void
  snapshot: {
    project: Project | null
    failed?: boolean
    overview: ProjectOverview | null
    setProject: Dispatch<SetStateAction<Project | null>>
    setOverview: Dispatch<SetStateAction<ProjectOverview | null>>
  }
  OverviewPage: typeof ProjectDetailPage
  pluginLayout?: ReturnType<typeof useProjectPluginLayout>
}

export default function ProjectAreaLayout() {
  const { t } = useAppTranslation()
  const { projectId = '', spaceId = '' } = useParams()
  const { pathname } = useLocation()
  const boardArea = pathname.replace(/\/$/, '').endsWith(`/projects/${projectId}/board`)
  const notesArea = useMatch('/spaces/:spaceId/projects/:projectId/notes/*')
  // Board lanes and the Notes editor need a bounded viewport at every width.
  const areaOwnsScroll = boardArea || Boolean(notesArea)
  const {userId,activeSpaceName}=useSpace()
  const scope=`${spaceId}:${userId}:${projectId}`
  const [loadedScope,setLoadedScope]=useState('')
  const [cleared,setCleared]=useState(0)
  useEffect(()=>registerInMemoryResidue(()=>{setLoadedScope('');setOverviewScope('');setProject(null);setOverview(null);setCleared(n=>n+1)}),[])
  const [project, setProject] = useState<Project | null>(null)
  const [overview, setOverview] = useState<ProjectOverview | null>(null)

  const overviewVersion = useRef(0)
  const [overviewScope, setOverviewScope] = useState('')
  const [metadataGeneration, setMetadataGeneration] = useState(0)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let live = true
    const epoch = sessionEpoch()
    projectsApi.get(projectId).then(metadata => {
      if (!live || epoch !== sessionEpoch()) return
      setLoadedScope(scope)
      setProject(metadata)
      setFailed(false)
      if (metadata.current_user_can_read === false) setOverview(null)
      setMetadataGeneration(generation => generation + 1)
    }).catch(error => {
      if (!live || epoch !== sessionEpoch()) return
      setLoadedScope(scope); setProject(null); setOverview(null)
      setFailed(!isNotFoundError(error) && ![401,403].includes(Number(error?.status)))
    })
    return () => { live = false; overviewVersion.current++ }
  }, [scope, projectId, pathname, cleared])

  const refreshOverview = useCallback(async () => {
    if (loadedScope !== scope || !project || project.current_user_can_read === false) return
    const version = ++overviewVersion.current, epoch = sessionEpoch()
    const current = () => version === overviewVersion.current && epoch === sessionEpoch()
    try {
      const next = await projectsApi.getOverview(projectId)
      if (current()) { setOverview(next); setFailed(false); setOverviewScope(scope) }
    } catch (error) {
      if (!current()) return
      if (isNotFoundError(error) || [401,403].includes(Number((error as {status?: number})?.status))) {
        setOverview(null); setProject(current => current ? { ...current, current_user_can_read: false } : null)
      } else if (overviewScope !== scope) { setFailed(true); setOverviewScope(scope) }
    }
  }, [projectId, scope, loadedScope, project, overviewScope])
  useEffect(()=>{
    const refresh=()=>{void refreshOverview()}
    window.addEventListener(REVIEW_ATTENTION_CHANGED_EVENT,refresh)
    return()=>window.removeEventListener(REVIEW_ATTENTION_CHANGED_EVENT,refresh)
  },[refreshOverview])
  // The sidebar remains mounted on every Area. It must observe Agent-created,
  // updated and closed Tasks even when the person never changes the route.
  useProjectLiveRefresh(projectId, refreshOverview, loadedScope === scope && !!project && project.current_user_can_read !== false, refreshOverview, metadataGeneration)

  // Capture is one affordance in the app shell, not one per Area and not a
  // second one per Project: a thought that arrives while doing an experiment
  // must not require navigating to notes first. This declares the Project
  // the shell's composer may offer as a destination; Areas that know what they
  // are currently about declare that object separately.
  const canReadProject = loadedScope === scope && project && project.current_user_can_read !== false
  const pluginLayout = useProjectPluginLayout(canReadProject ? projectId : null, canReadProject ? project.overview_template : null)

  useDeclareProjectCaptureProject(loadedScope === scope && project?.current_user_can_read !== false ? projectId : null)

  // The Shell's quick capture follows this content's right edge, beside the chat.
  const [content, setContent] = useState<HTMLElement | null>(null)
  useProjectContentEdge(content)

  const visibleProject=loadedScope===scope?project:null,visibleOverview=loadedScope===scope?overview:null
  if (loadedScope !== scope || (canReadProject && overviewScope !== scope)) return <div className="p-6 text-sm text-muted-foreground">{t('management_ui.project_members.loading_project')}</div>
  const snapshot = { project: visibleProject, overview: visibleOverview, setProject, setOverview, failed }
  if (!visibleProject || visibleProject.current_user_can_read === false || failed) return <ProjectDetailPage key={scope} snapshot={snapshot} onAccessChanged={() => setCleared(n => n + 1)} />
  // The general overview lists these itself; a package's own overview does not.
  const onOverview = pathname.replace(/\/$/, '').endsWith(`/projects/${projectId}`)
  const pending = visibleOverview?.attention ?? []
  // The full-screen phone chat hides Project navigation. Reuse its scoped
  // attention links there so a pending action remains reachable in both layouts.
  const attention = pending.length ? <>
    <p className="mb-2 px-2 text-[11px] font-medium text-muted-foreground">{t('project_ui.nav.attention')}</p>
    <ProjectAttentionLinks projectId={projectId} spaceId={spaceId} items={pending} />
  </> : null
  const accessChanged = () => setCleared(n => n + 1)
  return (
    <ProjectFolderConversationProvider key={projectId} projectId={projectId}>
      <NoteDock>
      <div className={cn('project-area-layout lg:grid lg:grid-cols-[220px_minmax(0,1fr)]',areaOwnsScroll?'flex h-full min-h-0 flex-col overflow-hidden':'min-h-full lg:h-full lg:min-h-0 lg:overflow-hidden')}>
      <ProjectNavigation project={visibleProject} spaceId={spaceId} spaceName={activeSpaceName} attention={pending}
        showAttention={!onOverview || Boolean(pluginLayout)} pluginLayout={pluginLayout} bounded={areaOwnsScroll}
        onProjectChange={setProject} onAccessChanged={accessChanged} />
      {/* The sidecar sits beside every Area, so discussing what you are looking
          at never means leaving it. It renders the Room's own conversation, not
          a private one. */}
      <div data-project-row className={cn('flex min-w-0',areaOwnsScroll?'min-h-0 flex-1 overflow-hidden':'lg:min-h-0 lg:overflow-hidden')}>
        <main ref={setContent} data-project-area-content data-owns-scroll={areaOwnsScroll ? '' : undefined} className={cn('min-w-0 flex-1',areaOwnsScroll?'min-h-0 overflow-hidden':'lg:min-h-0 lg:overflow-y-auto lg:overscroll-y-contain')}><Outlet context={{ onAccessChanged: accessChanged, OverviewPage: ProjectDetailPage, snapshot, pluginLayout } satisfies ProjectAreaOutletContext} /></main>
        <div data-shell-chrome className="contents"><ProjectChatSidecar attention={attention} /></div>
      </div>
      </div>
      </NoteDock>
    </ProjectFolderConversationProvider>
  )
}
