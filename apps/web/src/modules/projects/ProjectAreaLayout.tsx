import { useProjectPluginLayout } from '../plugins/ProjectPluginNavigation'
import { isNotFoundError } from '../../lib/utils'
import ProjectDetailPage from './ProjectDetailPage'
import { useSpaceLabel } from '../../core/useSpaceLabel'
import {useSpace} from '../../contexts/SpaceContext'
import {registerInMemoryResidue,sessionEpoch} from '../../lib/sessionResidue'
import { NoteDock } from '../../components/editor/NoteDock'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import {useProjectLiveRefresh} from '../../hooks/useProjectLiveRefresh'
import { useAppTranslation } from '../../i18n'
import { Outlet, useLocation, useMatch, useParams } from 'react-router-dom'
import { projectsApi } from '../../api/client'
import type { Project, ProjectOverview } from '../../types/api'
import { cn } from '../../lib/utils'
import ProjectChatSidecar from './sidecar/ProjectChatSidecar'
import { REVIEW_ATTENTION_CHANGED_EVENT } from '../../core/reviewAttention'
import { useDeclareProjectCaptureProject } from '../../contexts/CaptureContext'
import { ProjectAttentionLinks, ProjectHeader, ProjectPluginLayoutNavigation, ProjectTabs } from './ProjectNavigation'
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
    /** Null too while it is still to come, or could not be read. */
    overview: ProjectOverview | null
    /** All three belong to the visit they were handed out in: called or answered late, they change nothing in another one. Another visit to the same Project reads it again after `setProject`. */
    setProject: Dispatch<SetStateAction<Project | null>>
    setOverview: Dispatch<SetStateAction<ProjectOverview | null>>
    /** Reads the overview again, as long as the visit lasts. Of several reads the newest counts, also when it fails. */
    refreshOverview: () => Promise<void>
  }
  OverviewPage: typeof ProjectDetailPage
  pluginLayout?: ReturnType<typeof useProjectPluginLayout>
}

/**
 * What was read of one Project. `scope` names the session, the person, the
 * Space and the Project it was read in: it is shown and changed in that scope
 * alone, whatever arrives late, and another Project starts with nothing. Back
 * in the same scope it is shown until the Project has been read again.
 */
interface Held {
  scope: string
  project: Project | null
  failed: boolean
  /** Undefined until the overview has been read. */
  overview?: ProjectOverview | null
  /** It could not be read, and there is no earlier one to show. */
  overviewFailed: boolean
  /** Overview reads are counted as they are asked. One counted up to here answers too late. */
  overviewRead: number
  /** The newest that failed for the moment. What was asked before it is no longer shown, but can still tell of lost access: a failure does not. */
  overviewFailure?: number
}
const refused = (error: unknown) => isNotFoundError(error) || [401, 403].includes(Number((error as { status?: number } | null)?.status))

export default function ProjectAreaLayout() {
  const { t } = useAppTranslation()
  const { projectId = '', spaceId = '' } = useParams()
  const { pathname } = useLocation()
  const boardArea = pathname.replace(/\/$/, '').endsWith(`/projects/${projectId}/board`)
  const notesArea = useMatch('/spaces/:spaceId/projects/:projectId/notes/*')
  const filesArea = pathname.replace(/\/$/, '').endsWith(`/projects/${projectId}/files`)
  // Board lanes, the file tree and the Notes editor need a bounded viewport at every width.
  const areaOwnsScroll = boardArea || filesArea || Boolean(notesArea)
  const {userId,activeSpaceName}=useSpace()
  const spaceLabel = useSpaceLabel()
  const scope = `${sessionEpoch()}:${userId}:${spaceId}:${projectId}`
  const [held, setHeld] = useState<Held | null>(null)
  const shown = held?.scope === scope ? held : null
  const project = shown?.project ?? null, overview = shown?.overview ?? null
  const canRead = project !== null && project.current_user_can_read !== false
  const overviewReads = useRef(0)
  // Coming back to a Project is another visit, in which nothing counts that was begun in the former.
  const visit = useMemo(() => ({ scope, epoch: sessionEpoch() }), [scope])
  /** The visit on the screen, and how many overview reads had been asked before it. */
  const onScreen = useRef({ visit, reads: 0 })
  useLayoutEffect(() => { onScreen.current = { visit, reads: overviewReads.current } }, [visit])
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  /** Until another visit is on the screen, the layout is closed or the session has ended. */
  const lasts = useCallback(() => mounted.current && onScreen.current.visit === visit && visit.epoch === sessionEpoch(), [visit])
  /** Changes what is held of this scope, for as long as this visit lasts. */
  const change = useCallback((next: (held: Held) => Partial<Held>) => {
    if (lasts()) setHeld(current => current?.scope === visit.scope ? { ...current, ...next(current) } : current)
  }, [visit, lasts])
  const [cleared,setCleared]=useState(0)
  useEffect(()=>registerInMemoryResidue(()=>{setHeld(null);setCleared(n=>n+1)}),[])

  const [metadataGeneration, setMetadataGeneration] = useState(0)
  /** The Project is being read. */
  const reading = useRef(false)
  useEffect(() => {
    let live = true
    reading.current = true
    const epoch = sessionEpoch(), { reads } = onScreen.current
    const current = () => live && epoch === sessionEpoch()
    projectsApi.get(projectId).then(metadata => {
      if (!current()) return
      reading.current = false
      const readable = metadata.current_user_can_read !== false, overviewRead = overviewReads.current
      setHeld(before => readable && before?.scope === scope && before.overview !== null
        // The overview is read again below: until then what was read stays, or what this visit is reading still counts.
        ? { ...before, project: metadata, failed: false, overviewFailed: false, overviewRead: Math.max(before.overviewRead, reads) }
        : { scope, project: metadata, failed: false, overview: readable ? undefined : null, overviewFailed: false, overviewRead })
      setMetadataGeneration(generation => generation + 1)
    }).catch(error => {
      if (!current()) return
      reading.current = false
      setHeld({ scope, project: null, failed: !refused(error), overview: null, overviewFailed: false, overviewRead: overviewReads.current })
    })
    return () => { live = false }
  }, [scope, projectId, pathname, cleared])

  const refreshOverview = useCallback(async () => {
    // Once the visit is over nothing is asked: as the newest read, its refusal would take away what a later visit has read.
    if (!canRead || !lasts()) return
    const overviewRead = ++overviewReads.current
    const settle = (next: (held: Held) => Partial<Held>) =>
      change(current => overviewRead > Math.max(current.overviewRead, current.overviewFailure ?? 0) ? next(current) : {})
    try {
      const next = await projectsApi.getOverview(projectId)
      settle(() => ({ overview: next, overviewFailed: false, overviewRead }))
    } catch (error) {
      if (!refused(error)) settle(({ overview, project }) => ({ overviewFailed: !overview && project?.current_user_can_read !== false, overviewFailure: overviewRead }))
      // This counts after the visit too, until a later one has read the Project itself: what is held is not shown again.
      else setHeld(current => current?.scope === scope && overviewRead > current.overviewRead
        ? { ...current, overview: null, overviewFailed: false, overviewRead, project: current.project && { ...current.project, current_user_can_read: false } } : current)
    }
  }, [scope, projectId, canRead, lasts, change])
  useEffect(()=>{
    const refresh=()=>{void refreshOverview()}
    window.addEventListener(REVIEW_ATTENTION_CHANGED_EVENT,refresh)
    return()=>window.removeEventListener(REVIEW_ATTENTION_CHANGED_EVENT,refresh)
  },[refreshOverview])
  // The Project's tabs remain mounted on every Area. It must observe Agent-created,
  // updated and closed Tasks even when the person never changes the route.
  useProjectLiveRefresh(projectId, refreshOverview, canRead, refreshOverview, metadataGeneration)

  // Capture is one affordance in the app shell, not one per Area and not a
  // second one per Project: a thought that arrives while doing an experiment
  // must not require navigating to notes first. This declares the Project
  // the shell's composer may offer as a destination; Areas that know what they
  // are currently about declare that object separately.
  const pluginLayout = useProjectPluginLayout(canRead ? projectId : null, canRead ? project?.overview_template : null)

  useDeclareProjectCaptureProject(shown && project?.current_user_can_read !== false ? projectId : null)

  // The Shell's quick capture follows this content's right edge, beside the chat.
  const [content, setContent] = useState<HTMLElement | null>(null)
  useProjectContentEdge(content)

  const edits = useMemo(() => ({
    setProject: (next: SetStateAction<Project | null>) => {
      change(({ project }) => ({ project: typeof next === 'function' ? next(project) : next }))
      // Saved in an earlier visit, or while the Project is being read: what this visit read may be older, and it reads again.
      const now = onScreen.current.visit
      if (now.scope === visit.scope && (now !== visit || reading.current)) setCleared(n => n + 1)
    },
    setOverview: (next: SetStateAction<ProjectOverview | null>) => {
      // Newer than any read already asked for.
      const overviewRead = ++overviewReads.current
      change(({ overview = null }) => ({ overview: typeof next === 'function' ? next(overview) : next, overviewRead }))
    },
  }), [change, visit])

  const onOverview = pathname.replace(/\/$/, '').endsWith(`/projects/${projectId}`)
  // Access is settled by the Project read. Every other Area reads its own data,
  // so it opens then; the overview fills in the tabs' attention when it arrives.
  if (!shown || (canRead && onOverview && shown.overview === undefined && !shown.overviewFailed)) return <div className="p-6 text-sm text-muted-foreground">{t('management_ui.project_members.loading_project')}</div>
  const snapshot = { project, overview, ...edits, refreshOverview, failed: shown.failed || shown.overviewFailed }
  // Only the Overview itself has nothing to show without the overview read.
  if (!project || !canRead || shown.failed || (onOverview && shown.overviewFailed)) return <ProjectDetailPage key={scope} snapshot={snapshot} onAccessChanged={() => setCleared(n => n + 1)} />
  const pending = overview?.attention ?? []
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
      <ProjectHeader project={project} spaceId={spaceId} spaceName={spaceLabel(spaceId) ?? activeSpaceName} attention={pending}
        // The general overview lists these itself; a package's own overview does not.
        showAttention={!onOverview || Boolean(pluginLayout)} pluginLayout={pluginLayout}
        onProjectChange={edits.setProject} onAccessChanged={accessChanged} />
      <div className={cn('project-area-layout flex flex-col',pluginLayout&&'lg:flex-row',areaOwnsScroll?'h-full min-h-0 overflow-hidden':'min-h-full lg:h-full lg:min-h-0 lg:overflow-hidden')}>
      {pluginLayout
        ? <ProjectPluginLayoutNavigation projectId={projectId} spaceId={spaceId} pluginLayout={pluginLayout} />
        : <ProjectTabs projectId={projectId} spaceId={spaceId} pending={pending.length} />}
      {/* The sidecar sits beside every Area, so discussing what you are looking
          at never means leaving it. It renders the Room's own conversation, not
          a private one. */}
      <div data-project-row className={cn('flex min-w-0','flex-1',areaOwnsScroll?'min-h-0 overflow-hidden':'lg:min-h-0 lg:overflow-hidden')}>
        <main ref={setContent} data-project-area-content data-owns-scroll={areaOwnsScroll ? '' : undefined} className={cn('min-w-0 flex-1',areaOwnsScroll?'min-h-0 overflow-hidden':'lg:min-h-0 lg:overflow-y-auto lg:overscroll-y-contain')}><Outlet context={{ onAccessChanged: accessChanged, OverviewPage: ProjectDetailPage, snapshot, pluginLayout } satisfies ProjectAreaOutletContext} /></main>
        <div data-shell-chrome className="contents"><ProjectChatSidecar attention={attention} /></div>
      </div>
      </div>
      </NoteDock>
    </ProjectFolderConversationProvider>
  )
}
