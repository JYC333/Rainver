import { ProjectPluginNavigation, ProjectPluginNavLink, useProjectPluginLayout } from '../plugins/ProjectPluginNavigation'
import { isNotFoundError } from '../../lib/utils'
import ProjectDetailPage from './ProjectDetailPage'
import {useSpace} from '../../contexts/SpaceContext'
import {registerInMemoryResidue,sessionEpoch} from '../../lib/sessionResidue'
import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import {useProjectLiveRefresh} from '../../hooks/useProjectLiveRefresh'
import { useAppTranslation } from '../../i18n'
import { Link, NavLink, Outlet, useLocation, useMatch, useParams } from 'react-router-dom'
import { projectsApi } from '../../api/client'
import type { Project, ProjectOverview } from '../../types/api'
import { cn } from '../../lib/utils'
import { Badge } from '../../components/ui/badge'
import { spacePath } from '../../core/navigation'
import ProjectChatSidecar from './sidecar/ProjectChatSidecar'
import { REVIEW_ATTENTION_CHANGED_EVENT } from '../../core/reviewAttention'
import { useDeclareProjectCaptureProject } from '../../contexts/CaptureContext'
import { inProjectHref } from './taskHref'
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

/**
 * What a person switches between while running a Project.
 *
 * Agents and Rooms are two separate, parallel entries because they are two
 * relations: the Agents this Project works with (each usable on its own), and
 * the Rooms that decide who can see which conversations. A Project Agent is
 * not a Room member until it is added to a Room. Everything else stays
 * reachable under Areas. Routes stay put, so existing links keep working.
 */
const primary = [
  { label: 'collab_ui.nav.pulse', path: '' },
  { label: 'collab_ui.nav.board', path: 'board' },
  { label: 'collab_ui.nav.agents', path: 'agents' },
  { label: 'collab_ui.nav.rooms', path: 'rooms' },
  { label: 'collab_ui.nav.updates', path: 'updates' },
] as const

/**
 * Five, flat. Research is reached inside Inquiry. Reading/material and secondary collection views share Sources; Knowledge review
 * and Experiments are views of Inquiry; the cross-Room conversation list and
 * imported CLI history are reached from Rooms. Do not put them back into
 * labeled groups, and do not give each fold its own sidebar entry.
 */
const areas = [
  { label: 'Notes', path: 'notes' },
  { label: 'Inquiry', path: 'inquiry' },
  { label: 'Sources', path: 'sources' },
  { label: 'Files & Code', path: 'files' },
  { label: 'Decisions', path: 'decisions' },
] as const

export default function ProjectAreaLayout() {
  const { t,locale } = useAppTranslation()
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
  // Open by default: an Area a person cannot see is one they will not
  // remember exists. The dropdown shortens the list. Do not use it to hide
  // an Area. Their choice is remembered per browser.
  const canReadProject = loadedScope === scope && project && project.current_user_can_read !== false
  const pluginLayout = useProjectPluginLayout(canReadProject ? projectId : null, canReadProject ? project.overview_template : null)
  const [navigationOpen, setNavigationOpen] = useState(false)
  const [areasOpen, setAreasOpen] = useState(() => {
    try { return localStorage.getItem('project.areas.open') !== 'false' } catch { return true }
  })
  useEffect(() => {
    try { localStorage.setItem('project.areas.open', String(areasOpen)) } catch { /* private mode */ }
  }, [areasOpen])

  useDeclareProjectCaptureProject(loadedScope === scope && project?.current_user_can_read !== false ? projectId : null)

  // The Shell's quick capture follows this content's right edge, beside the chat.
  const [content, setContent] = useState<HTMLElement | null>(null)
  useProjectContentEdge(content)

  const visibleProject=loadedScope===scope?project:null,visibleOverview=loadedScope===scope?overview:null
  if (loadedScope !== scope || (canReadProject && overviewScope !== scope)) return <div className="p-6 text-sm text-muted-foreground">{t('management_ui.project_members.loading_project')}</div>
  const snapshot = { project: visibleProject, overview: visibleOverview, setProject, setOverview, failed }
  if (!visibleProject || visibleProject.current_user_can_read === false || failed) return <ProjectDetailPage key={scope} snapshot={snapshot} onAccessChanged={() => setCleared(n => n + 1)} />
  const closeNavigation = () => setNavigationOpen(false)
  const areaLink = (path: string, label: string, prominent = false) => (
    <NavLink
      key={path}
      onClick={closeNavigation}
      to={spacePath(spaceId, `/projects/${projectId}${path ? `/${path}` : ''}`)}
      end={path === ''}
      className={({ isActive }) => cn(
        'block rounded-md px-2 py-1.5 text-sm',
        prominent && 'font-medium',
        isActive ? 'bg-primary text-primary-foreground' : 'hover:bg-muted',
      )}
    >
      <span className="flex items-center justify-between gap-2">
        {label}
        {path === '' && (visibleOverview?.attention.length ?? 0) > 0 && <Badge variant="destructive">{visibleOverview?.attention.length}</Badge>}
      </span>
    </NavLink>
  )
  const areaLabel = (item: typeof areas[number]) => item.path === 'inquiry'
    ? (locale === 'zh-CN' ? '问题推进' : 'Problems')
    : item.path === 'sources' ? t('nav.library') : item.label
  return (
    <ProjectFolderConversationProvider key={projectId} projectId={projectId}>
      <div className={cn('project-area-layout lg:grid lg:grid-cols-[220px_minmax(0,1fr)]',areaOwnsScroll?'flex h-full min-h-0 flex-col overflow-hidden':'min-h-full lg:h-full lg:min-h-0 lg:overflow-hidden')}>
      <aside data-project-navigation data-shell-chrome className={cn('border-b border-border bg-muted/20 p-4 lg:min-h-0 lg:overflow-y-auto lg:overscroll-y-contain lg:border-b-0 lg:border-r',areaOwnsScroll&&'max-h-[40dvh] shrink-0 overflow-y-auto overscroll-y-contain lg:max-h-none')}>
        <div className="flex min-w-0 items-center justify-between gap-3 px-2 lg:mb-5">
          <div className="min-w-0 break-words">
            {activeSpaceName && <p className="text-xs text-muted-foreground">{activeSpaceName}</p>}
            <p className="font-semibold">{visibleProject.name}</p>
          </div>
          <button type="button" className="shrink-0 rounded border border-border px-3 py-1.5 text-xs lg:hidden" aria-expanded={navigationOpen} aria-controls="project-navigation-items" onClick={()=>setNavigationOpen(open=>!open)}>{t('monitoring.projectNavigation')} {navigationOpen ? '▴' : '▾'}</button>
        </div>
        <div id="project-navigation-items" className={cn('mt-4 lg:mt-0 lg:block', !navigationOpen && 'hidden')}>
        <nav aria-label={t('plugin_ui.project_navigation')} className="space-y-4">
          <div className="space-y-0.5">
            {pluginLayout ? <>
              {areaLink('', t(pluginLayout.overviewLabel), true)}
              {pluginLayout.primary.map(item => {
                if ('entry' in item) return <ProjectPluginNavLink key={item.entry} pluginId={pluginLayout.pluginId} entryId={item.entry} onNavigate={closeNavigation} />
                const core = primary.find(area => area.path === item.area)!
                return areaLink(core.path, t(item.label ?? core.label), true)
              })}
            </> : primary.map(item => areaLink(item.path, t(item.label), true))}
          </div>

          {pluginLayout ? (
            <div className="space-y-0.5 border-t border-border pt-3">
              {areas.filter(item => pluginLayout.areas.includes(item.path)).map(item => areaLink(item.path, areaLabel(item)))}
              <ProjectPluginNavigation exclude={pluginLayout.pluginId} onNavigate={closeNavigation} />
            </div>
          ) : (
            <div className="border-t border-border pt-3">
              <button
                type="button"
                className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground hover:bg-muted"
                onClick={() => setAreasOpen(open => !open)}
                aria-expanded={areasOpen}
              >
                {t('collab_ui.nav.areas')}
                <span aria-hidden>{areasOpen ? '▾' : '▸'}</span>
              </button>
              {areasOpen && (
                <div className="mt-1 space-y-0.5">
                  {areas.map(item => areaLink(item.path, areaLabel(item)))}
                  <ProjectPluginNavigation onNavigate={closeNavigation} />
                </div>
              )}
            </div>
          )}
        </nav>
        {/* This is the only "what should I do next" surface visible from every
            Area, not just Overview — an Area page in the middle of an async
            workflow (research scan, screening review, …) has nowhere else to
            point the user back to the exact pending action. */}
        {(visibleOverview?.attention.length ?? 0) > 0 && (
          <div className="mt-5 border-t border-border pt-4">
            <p className="mb-2 px-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{t('collab_ui.nav.needs_attention')}</p>
            <div className="space-y-1">
              {visibleOverview?.attention.map(item => {
                const href = inProjectHref(projectId, item.href)
                const className = 'block rounded-md px-2 py-1.5 text-xs hover:bg-muted'
                const body = (
                  <>
                    <span className="block font-medium">{item.title}</span>
                    <span className="block break-words text-[11px] text-muted-foreground">{item.area_kind === 'workspaces' ? item.summary ?? item.reason : item.reason ?? item.summary}</span>
                  </>
                )
                return href
                  ? <Link key={item.id} to={spacePath(spaceId, href)} className={className}>{body}</Link>
                  : <div key={item.id} className={className}>{body}</div>
              })}
            </div>
          </div>
        )}
        </div>
      </aside>
      {/* The sidecar sits beside every Area, so discussing what you are looking
          at never means leaving it. It renders the Room's own conversation, not
          a private one. */}
      <div className={cn('flex min-w-0',areaOwnsScroll?'min-h-0 flex-1 overflow-hidden':'lg:min-h-0 lg:overflow-hidden')}>
        <main ref={setContent} data-project-area-content className={cn('min-w-0 flex-1',areaOwnsScroll?'min-h-0 overflow-hidden':'lg:min-h-0 lg:overflow-y-auto lg:overscroll-y-contain')}><Outlet context={{ onAccessChanged: () => setCleared(n => n + 1), OverviewPage: ProjectDetailPage, snapshot, pluginLayout } satisfies ProjectAreaOutletContext} /></main>
        <div data-shell-chrome className="contents"><ProjectChatSidecar /></div>
      </div>
      </div>
    </ProjectFolderConversationProvider>
  )
}
