import { useState, useEffect, useCallback, useRef } from 'react'
import { useParams, useOutletContext } from 'react-router-dom'
import { ChevronLeft, Edit2, FolderKanban } from 'lucide-react'
import { toast } from 'sonner'
import { projectsApi } from '../../api/client'
import { useSpace } from '../../contexts/SpaceContext'
import { useSpaceNavigate as useNavigate, SpaceLink as Link } from '../../core/spaceNav'
import { useProjectLiveRefresh } from '../../hooks/useProjectLiveRefresh'
import { useAppTranslation } from '../../i18n'
import { errMsg } from '../../lib/utils'
import type { Project, ProjectOverview } from '../../types/api'
import { Card } from '../../components/ui/card'
import { Button } from '../../components/ui/button'
import { StatusBadge } from '../../components/ui/badge'
import { Skeleton } from '../../components/ui/skeleton'
import { EmptyState } from '../../components/ui/empty-state'
import { FocusAreaField } from '../focusAreas/FocusAreaField'
import { LazyPart } from '../../core/SuspensePage'
import { lazyPart } from '../../core/lazyPart'
import { preloadNow } from '../../core/preload'
import EditProjectBriefGoalDialog from './EditProjectBriefGoalDialog'
import EditProjectInstructionDialog from './EditProjectInstructionDialog'
import type { ProjectAreaOutletContext } from './ProjectAreaLayout'
import { ProjectGoalSummary } from './overview/ProjectGoalSummary'
import { WorkDisclosure } from './overview/WorkList'
import { ProjectHistoryImport } from './ProjectHistoryImport'
import { ProjectMenu } from './ProjectMenu'
import { secondaryAreas } from './projectNavigationItems'
import { ProjectPageHeading } from './ProjectPageHeading'
import ProjectPublicSummaryCard from './ProjectPublicSummaryCard'
import ProjectPulse from './ProjectPulse'
import { ProjectSettingsDialog } from './ProjectSettingsDialog'

// The Project layout loads this page with every Area; package slots belong to
// the Overview alone and bring their forms and Gmail views with them.
const PluginSlot = lazyPart(() => import('../plugins/PluginSlot').then(module => module.PluginSlot))
const ProjectPluginSlots = lazyPart(() => import('../plugins/PluginSlot').then(module => module.ProjectPluginSlots))

function isProjectAccessError(error: unknown) {
  return error instanceof Error && 'status' in error && [401, 403, 404].includes(Number(error.status))
}

/** Records and history that have no tab of their own. */
function ProjectMoreAreas({ projectId }: { projectId: string }) {
  const { t } = useAppTranslation()
  return <nav aria-label={t('project_ui.more_areas')} className="flex flex-wrap items-center gap-x-1 border-t border-border pt-3">
    {secondaryAreas.map(({ path, label, icon: Icon }) => <Button key={path} asChild size="sm" variant="ghost" className="text-muted-foreground max-md:min-h-[44px]">
      <Link to={`/projects/${projectId}/${path}`}><Icon className="size-4" aria-hidden />{t(label)}</Link>
    </Button>)}
  </nav>
}

/* ── Main page ─────────────────────────────────────────────────────────────── */

/**
 * The Project overview: what this Project is for, and what is going on in it.
 *
 * The heading and the goal are this page's own. The situation — what needs
 * attention, what is moving, what is coming up — is `ProjectPulse`, or the
 * overview of the package the Project's type selects. Occasional actions are
 * in `ProjectMenu`. The pages that are not tabs are linked once, at the end; do
 * not add links to the tabs, a raw-material queue, counts per page, or a mode
 * selector here: each of those is already on this screen.
 */
export default function ProjectDetailPage({ onAccessChanged, snapshot }: { onAccessChanged?: () => void; snapshot?: ProjectAreaOutletContext['snapshot'] } = {}) {
  const layout = useOutletContext<Partial<ProjectAreaOutletContext> | null>()
  const { t } = useAppTranslation()
  const { projectId } = useParams<{ projectId: string }>()
  const navigate = useNavigate()
  const { activeSpaceId, spaces, userId } = useSpace()
  const scope = `${activeSpaceId}:${userId}:${projectId}`
  const currentScope = useRef(scope)
  currentScope.current = scope
  const [loadedScope, setLoadedScope] = useState('')

  const [ownProject, setOwnProject] = useState<Project | null>(null)
  const [ownOverview, setOwnOverview] = useState<ProjectOverview | null>(null)
  const shared = snapshot ?? layout?.snapshot
  const project = shared ? shared.project : ownProject
  const kernelOverview = shared ? shared.overview : ownOverview
  // A save that ends after another Project was opened belongs to the one it was started in.
  const setProject = shared?.setProject ?? (next => { if (currentScope.current === scope) setOwnProject(next) })
  const setKernelOverview = shared?.setOverview ?? (next => { if (currentScope.current === scope) setOwnOverview(next) })
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [ownAccessLimited, setAccessLimited] = useState(false)
  const accessLimited = shared ? shared.project?.current_user_can_read === false : ownAccessLimited
  // Beside the Project's own read. Both cards are of one module.
  const unavailable = accessLimited || shared?.failed || shared?.project === null
  useEffect(() => { if (!unavailable) preloadNow(() => Promise.all([PluginSlot.preload(), ProjectPluginSlots.preload()])) }, [unavailable])
  const [editOpen, setEditOpen] = useState(false)
  const [briefGoalOpen, setBriefGoalOpen] = useState(false)
  const [instructionOpen, setInstructionOpen] = useState(false)

  // React StrictMode (dev only) intentionally double-invokes the mount effect,
  // which has no cleanup to cancel the first call — collapse a second call for
  // the same project into the load already in flight.
  const loadInFlightRef = useRef<{ key: string; promise: Promise<void> } | null>(null)

  /**
   * `quiet` refetches without the page skeleton. A surface acting on
   * something the overview reports needs the list to refresh, and blanking
   * the whole page for it would unmount the surface mid-action — the person
   * would see a flash and the acting component would reload twice.
   */
  const loadImpl = useCallback(async (quiet = false) => {
    if (!projectId || !activeSpaceId) {
      setLoading(false)
      return
    }
    const requestedScope = `${activeSpaceId}:${userId}:${projectId}`
    if (!quiet) setLoading(true)
    setLoadFailed(false)
    try {
      const proj = await projectsApi.get(projectId)
      if (currentScope.current !== requestedScope) return
      setLoadedScope(requestedScope)
      setProject(proj)
      if (proj.current_user_can_read === false) setKernelOverview(null)
      setAccessLimited(proj.current_user_can_read === false)
      if (proj.current_user_can_read !== false) {
        try {
          const overview = await projectsApi.getOverview(projectId)
          if (currentScope.current !== requestedScope) return
          setKernelOverview(overview)
        } catch (error) {
          if (currentScope.current !== requestedScope) return
          if (isProjectAccessError(error)) {
            setKernelOverview(null)
            setAccessLimited(true)
          } else {
            toast.error(errMsg(error))
          }
        }
      }
      setLoading(false)
    } catch (e) {
      if (currentScope.current !== requestedScope) return
      setLoadedScope(requestedScope)
      setProject(null)
      setKernelOverview(null)
      setLoadFailed(!isProjectAccessError(e))
      setLoading(false)
    }
  }, [projectId, activeSpaceId, userId])

  const load = useCallback(async (quiet = false) => {
    const key = `${projectId ?? ''}:${activeSpaceId ?? ''}:${userId}`
    if (loadInFlightRef.current?.key === key) return loadInFlightRef.current.promise
    const promise = loadImpl(quiet)
    loadInFlightRef.current = { key, promise }
    try {
      await promise
    } finally {
      if (loadInFlightRef.current?.promise === promise) loadInFlightRef.current = null
    }
  }, [projectId, activeSpaceId, userId, loadImpl])
  // Stable callback for Pulse invalidations.
  const refreshOverview = useCallback(() => { void load(true) }, [load])
  useProjectLiveRefresh(projectId ?? '', refreshOverview, !shared && !!project && !accessLimited)
  function refreshAccess() {
    if (!shared) refreshOverview()
    onAccessChanged?.()
    layout?.onAccessChanged?.()
  }

  useEffect(() => { if (!shared) void load() }, [load, shared])

  if (!shared && (loading || loadedScope !== scope)) {
    return (
      <div className="p-6 space-y-4">
        <Skeleton className="h-10 w-64" />
        <Skeleton className="h-32 w-full" />
        <Skeleton className="h-32 w-full" />
      </div>
    )
  }

  if (shared ? shared.failed : loadFailed) {
    return (
      <div className="p-6">
        <EmptyState
          title={t('management_ui.project_load.error_title')}
          description={t('management_ui.project_load.error_help')}
          action={<Button variant="outline" onClick={() => shared ? onAccessChanged?.() : void load()}>{t('management_ui.project_load.retry')}</Button>}
        />
      </div>
    )
  }

  if (!project) {
    return (
      <div className="p-6">
        <EmptyState
          title={t('project_ui.overview.not_found')}
          description={t('project_ui.overview.not_found_help')}
          action={<Button variant="ghost" onClick={() => navigate('/projects')}>{t('project_ui.overview.back_to_projects')}</Button>}
        />
      </div>
    )
  }

  const canEdit = project.current_user_can_write === true
  const canPublish = project.current_user_can_approve_context === true || project.owner_user_id === userId
    || ['owner', 'admin'].includes(spaces.find(space => space.id === activeSpaceId)?.role ?? '')
  const needsGoal = kernelOverview?.definition_status?.status === 'needs_definition'
  const pulse = projectId && <ProjectPulse key={scope} projectId={projectId} overview={kernelOverview} canWrite={canEdit}
    goalLeads={needsGoal && canEdit && !layout?.pluginLayout} />
  const goal = <ProjectGoalSummary
    project={project}
    goal={kernelOverview?.brief?.goal ?? null}
    needsGoal={needsGoal}
    onDefineGoal={canEdit ? () => setBriefGoalOpen(true) : undefined}
    details={<FocusAreaField
      targetKind="project"
      targetId={project.id}
      focusAreaId={project.focus_area_id}
      canEdit={canEdit && project.status === 'active'}
      onChanged={focusAreaId => setProject(current => current?.id === project.id ? { ...current, focus_area_id: focusAreaId } : current)}
    />}
    actions={canEdit && <>
      <Button variant="outline" size="sm" onClick={() => setBriefGoalOpen(true)}><Edit2 className="size-3.5" aria-hidden />{t('project_ui.overview.edit_goal')}</Button>
      <Button variant="outline" size="sm" onClick={() => setEditOpen(true)}><Edit2 className="size-3.5" aria-hidden />{t('project_ui.overview.edit_focus')}</Button>
      {canPublish && <Button variant="outline" size="sm" onClick={() => setInstructionOpen(true)}>{t('project_ui.overview.edit_instruction')}</Button>}
    </>}
  />
  return (
    // The page colour runs on under the launcher clearance its Area keeps on a phone.
    <div className="min-h-full space-y-6 bg-canvas/60 p-4 max-md:mb-[calc(-1*var(--launcher-clearance,0px))] max-md:pb-[max(1rem,var(--launcher-clearance,0px))] md:p-6 md:pb-24">
      {/* Inside the Project layout the header already names the Project and holds its
          menu. Without that layout (no access to the content) this page does both. */}
      {layout?.snapshot
        ? <ProjectPageHeading title={t(layout.pluginLayout ? layout.pluginLayout.overviewLabel : 'project_ui.nav.overview')} archived={project.status !== 'active'} projectId={project.id} canWrite={canEdit && project.status === 'active'} />
        : <header className="space-y-2 border-b border-border pb-4">
          <Link to="/projects" className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
            <ChevronLeft className="size-3.5" aria-hidden />{t('project_ui.nav.projects')}
          </Link>
          <div className="flex items-center gap-3">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-accent text-accent-foreground"><FolderKanban className="size-5" aria-hidden /></span>
            <h1 className="min-w-0 break-words text-xl font-semibold">{project.name}</h1>
            {project.status !== 'active' && <StatusBadge status={project.status} label={t('project_ui.overview.archived')} />}
            <ProjectMenu project={project} onProjectChange={setProject} onAccessChanged={refreshAccess} automations />
          </div>
          {project.description && <p className="max-w-2xl text-sm text-muted-foreground">{project.description}</p>}
        </header>}

      {accessLimited ? <Card className="space-y-3">
        <h2 className="text-sm font-medium">{t('management_ui.project_members.access_title')}</h2>
        <p className="text-sm text-muted-foreground">{t('management_ui.project_members.access_help')}</p>
        {project.current_user_grantable_member_role && <p className="text-sm text-muted-foreground">{t('management_ui.project_members.manager_help')}</p>}
        <Button variant="outline" size="sm" onClick={refreshAccess}>{t('management_ui.project_members.refresh_access')}</Button>
      </Card> : <>
      {/* A package's overview leads with its own work; the Project's goal follows it. */}
      {layout?.pluginLayout
        ? <>
          <LazyPart fallback={<Skeleton className="h-32 w-full" />}><PluginSlot
            pluginId={layout.pluginLayout.pluginId}
            entryId={layout.pluginLayout.overview}
            placement="project.overview.card"
            fallback={pulse}
          /></LazyPart>
          {goal}
        </>
        // What needs the person comes first; the goal leads only while there is none to work towards.
        : needsGoal ? <>{goal}{pulse}</> : <>{pulse}{goal}</>}

      <LazyPart><ProjectPluginSlots placement="project.overview.card" /></LazyPart>

      {layout?.snapshot && !layout.pluginLayout && <ProjectMoreAreas projectId={project.id} />}

      {/* Owner-only pending history and manual entry; opening settings is not completion. */}
      {projectId && <ProjectHistoryImport projectId={projectId} />}

      {/* What other projects may learn about this one. Rendered only for
             Project writers; readers have no draft to edit. */}
      {projectId && canEdit && <WorkDisclosure testId="overview-public-summary" title={t('project_ui.overview.public_summary')}><ProjectPublicSummaryCard projectId={projectId} /></WorkDisclosure>}

      {canEdit && <>
      <ProjectSettingsDialog project={project} open={editOpen} onOpenChange={setEditOpen} onSaved={setProject} />
      <EditProjectBriefGoalDialog
        projectId={project.id}
        canPublish={canPublish}
        open={briefGoalOpen}
        onOpenChange={setBriefGoalOpen}
        onSaved={updated => {
          setKernelOverview(current => current ? { ...current, brief: updated } : current)
          setProject(current => current ? { ...current, active_brief_version_id: updated.id } : current)
        }}
      />
      <EditProjectInstructionDialog projectId={project.id} open={instructionOpen} onOpenChange={setInstructionOpen} />
      </>}
      </>}
    </div>
  )
}
