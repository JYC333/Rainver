import { useProjectLiveRefresh } from '../../hooks/useProjectLiveRefresh'
import { ProjectNotificationsDialog } from './ProjectNotificationsDialog'
import type { ProjectAreaOutletContext } from './ProjectAreaLayout'
import {PluginSlot, ProjectPluginSlots} from '../plugins/PluginSlot'
import {ProjectPluginBindingsCard} from '../plugins/ProjectPluginBindingsCard'
import ProjectMembersDialog from './ProjectMembersDialog'
import { useState, useEffect, useCallback, useRef, type MouseEvent } from 'react'
import { useParams, useSearchParams, useOutletContext } from 'react-router-dom'
import { useSpaceNavigate as useNavigate, SpaceLink as Link } from '../../core/spaceNav'
import {
  FolderKanban, Target, Edit2, Archive, ChevronLeft,
  Settings as SettingsIcon,
} from 'lucide-react'
import { toast } from 'sonner'
import { projectsApi } from '../../api/client'
import { useSpace } from '../../contexts/SpaceContext'
import { errMsg } from '../../lib/utils'
import type { Project, ProjectOverview } from '../../types/api'
import { Card } from '../../components/ui/card'
import { Button } from '../../components/ui/button'
import { StatusBadge } from '../../components/ui/badge'
import { Label } from '../../components/ui/label'
import { Input } from '../../components/ui/input'
import { Textarea } from '../../components/ui/textarea'
import { Skeleton } from '../../components/ui/skeleton'
import { EmptyState } from '../../components/ui/empty-state'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  ConfirmDialog,
} from '../../components/ui/dialog'
import EditProjectBriefGoalDialog from './EditProjectBriefGoalDialog'
import ProjectPulse from './ProjectPulse'
import { ProjectHistoryImport } from './ProjectHistoryImport'
import EditProjectInstructionDialog from './EditProjectInstructionDialog'
import ProjectConversationBackendCard from './ProjectConversationBackendCard'
import ProjectPublicSummaryCard from './ProjectPublicSummaryCard'
import { FocusAreaField } from '../focusAreas/FocusAreaField'
import { formatDateTime } from '../../i18n/format'
import { useAppTranslation } from '../../i18n'

function isProjectAccessError(error: unknown) {
  return error instanceof Error && 'status' in error && [401, 403, 404].includes(Number(error.status))
}

/* ── Project settings dialog ──────────────────────────────────────────────── */
interface EditDialogProps {
  project: Project
  overview: ProjectOverview | null
  open: boolean
  onOpenChange: (v: boolean) => void
  onSaved: (updated: Project) => void
}

function editableFields(project: Project) {
  return { name: project.name, description: project.description ?? '', focus: project.current_focus ?? '' }
}

// General Project settings only. Research intake configuration belongs to the
// Research Area, which owns that state.
function EditProjectDialog({ project, overview, open, onOpenChange, onSaved }: EditDialogProps) {
  const { t } = useAppTranslation()
  const navigate = useNavigate()
  const [baseline, setBaseline] = useState(() => editableFields(project))
  const [name, setName] = useState(project.name)
  const [description, setDescription] = useState(project.description ?? '')
  const [focus, setFocus] = useState(project.current_focus ?? '')
  const [saving, setSaving] = useState(false)
  const [discardOpen, setDiscardOpen] = useState(false)

  // Fill the fields when the dialog opens, not on every read: Pulse re-reads
  // the Project every few seconds, and each read is a new object.
  const projectRef = useRef(project)
  projectRef.current = project
  useEffect(() => {
    if (!open) return
    const current = editableFields(projectRef.current)
    setBaseline(current)
    setName(current.name)
    setDescription(current.description)
    setFocus(current.focus)
  }, [open, project.id])

  // Leaving for Source management must not silently drop the draft, and must
  // not save shared Project fields on the person's behalf.
  const dirty = name !== baseline.name || description !== baseline.description || focus !== baseline.focus
  const sourcesPath = `/projects/${project.id}/sources?tab=settings&from=settings`
  function openSources(event: MouseEvent<HTMLAnchorElement>) {
    // A modified click opens another tab; this draft stays open here.
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    if (saving || dirty) event.preventDefault()
    // Stay until an in-flight save settles, so it cannot land after leaving.
    if (saving) return
    if (dirty) setDiscardOpen(true)
    else onOpenChange(false)
  }

  async function save() {
    if (!name.trim()) {
      toast.error('Name is required')
      return
    }
    setSaving(true)
    try {
      const updated = await projectsApi.update(project.id, {
        name: name.trim(),
        description: description.trim() || null,
        current_focus: focus.trim() || null,
      })
      toast.success('Project updated')
      onSaved(updated)
      onOpenChange(false)
    } catch (e) {
      toast.error(errMsg(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Project settings</DialogTitle>
          <DialogDescription className="sr-only">
            Update this project's name, description, and current focus.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4 py-2">
          <Button variant="outline" asChild><Link to={sourcesPath} onClick={openSources} aria-disabled={saving || undefined} className="aria-disabled:opacity-40">{t('reading.monitoringSettings')}</Link></Button>
          <ProjectPluginBindingsCard projectId={project.id} />
          <div className="space-y-1.5">
            <Label>Name <span className="text-destructive">*</span></Label>
            <Input value={name} onChange={e => setName(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label>Description</Label>
            <Textarea value={description} onChange={e => setDescription(e.target.value)} rows={3} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="project-current-focus">Current focus</Label>
            <Input
              id="project-current-focus"
              value={focus}
              onChange={e => setFocus(e.target.value)}
              placeholder="What are you actively working on right now?"
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button onClick={save} disabled={saving || !name.trim()}>
            {saving ? 'Saving…' : 'Save changes'}
          </Button>
        </DialogFooter>
      </DialogContent>
      <ConfirmDialog
        open={discardOpen}
        onOpenChange={setDiscardOpen}
        title={t('reading.settingsDiscardTitle')}
        description={t('reading.settingsDiscardDescription')}
        cancelLabel={t('reading.settingsKeepEditing')}
        confirmLabel={t('reading.settingsDiscardConfirm')}
        onConfirm={() => { onOpenChange(false); navigate(sourcesPath) }}
      />
    </Dialog>
  )
}

/* ── Main page ─────────────────────────────────────────────────────────────── */

/**
 * Pulse: what this Project is for, and what is going on in it.
 *
 * The header and the goal line are this page's own. The situation — what
 * needs attention, what is moving, what was reported — is `ProjectPulse`.
 * Do not add Area links, a raw-material queue, an Area list with counts, or
 * a mode selector here: each of those is already on this screen.
 */
export default function ProjectDetailPage({ onAccessChanged, snapshot }: { onAccessChanged?: () => void; snapshot?: ProjectAreaOutletContext['snapshot'] } = {}) {
  const layout = useOutletContext<Partial<ProjectAreaOutletContext> | null>()
  const { t } = useAppTranslation()
  const { projectId } = useParams<{ projectId: string }>()
  const [searchParams] = useSearchParams()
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
  const setProject = shared?.setProject ?? setOwnProject
  const setKernelOverview = shared?.setOverview ?? setOwnOverview
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [ownAccessLimited, setAccessLimited] = useState(false)
  const accessLimited = shared ? shared.project?.current_user_can_read === false : ownAccessLimited
  const [membersOpen, setMembersOpen] = useState(false)
  const [editOpen, setEditOpen] = useState(false)
  const [briefGoalOpen, setBriefGoalOpen] = useState(false)
  const [instructionOpen, setInstructionOpen] = useState(false)
  const [archiveConfirmOpen, setArchiveConfirmOpen] = useState(false)
  const [archiving, setArchiving] = useState(false)
  const settingsRequest = searchParams.get('settings')
  const [notificationsOpen, setNotificationsOpen] = useState(false)
  const [runtimeSettingsOpen, setRuntimeSettingsOpen] = useState(false)

  useEffect(() => {
    if (settingsRequest === 'runtime') setRuntimeSettingsOpen(true)
    if (settingsRequest === 'project') setEditOpen(true)
  }, [settingsRequest])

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

  async function archive() {
    if (!project) return
    setArchiving(true)
    try {
      const updated = await projectsApi.archive(project.id)
      setProject(updated)
      toast.success('Project archived')
    } catch (e) {
      toast.error(errMsg(e))
    } finally {
      setArchiving(false)
    }
  }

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
          title="Project not found"
          description="This project may have been deleted or you may not have access."
          action={<Button variant="ghost" onClick={() => navigate('/projects')}>Back to projects</Button>}
        />
      </div>
    )
  }

  const canEdit = project.current_user_can_write === true
  const pulse = projectId && <ProjectPulse
    projectId={projectId}
    overview={kernelOverview}
    onDefineGoal={canEdit ? () => setBriefGoalOpen(true) : undefined}
  />
  return (
    <div className="p-6 space-y-6">
      <Link to="/projects" className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors">
        <ChevronLeft className="size-3" />
        Projects
      </Link>

      {/* Header */}
      <div className="flex items-start justify-between gap-4 flex-wrap pb-4 border-b border-border">
        <div className="flex items-start gap-4">
          <div
            className="w-11 h-11 rounded-xl flex items-center justify-center shrink-0 mt-0.5"
            style={{
              background: 'color-mix(in oklch, var(--primary) 12%, transparent)',
              border: '1px solid color-mix(in oklch, var(--primary) 35%, transparent)',
            }}
          >
            <FolderKanban className="size-5 text-accent-foreground" />
          </div>
          <div className="space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-xl font-semibold tracking-tight">{project.name}</h1>
              <StatusBadge status={project.status} />
            </div>
            {project.description && (
              <p className="text-sm text-muted-foreground max-w-2xl">{project.description}</p>
            )}
            <p className="text-xs text-muted-foreground">Updated {formatDateTime(project.updated_at)}</p>
            {!accessLimited && <FocusAreaField
              targetKind="project"
              targetId={project.id}
              focusAreaId={project.focus_area_id}
              canEdit={project.current_user_can_write === true && project.status === 'active'}
              onChanged={(focusAreaId) => setProject((current) => current?.id === project.id
                ? { ...current, focus_area_id: focusAreaId }
                : current)}
            />}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {project.current_user_grantable_member_role && <Button variant="outline" size="sm" onClick={() => setMembersOpen(true)}>{t('management_ui.project_members.title')}</Button>}
          {!accessLimited && <Button variant="outline" size="sm" onClick={() => setRuntimeSettingsOpen(true)}>
            {t('conversation_ui.preflight.runtime_settings')}
          </Button>}
          {!accessLimited && <Button variant="outline" size="sm" onClick={() => setNotificationsOpen(true)}>
            {t('notifications.projectTitle')}
          </Button>}
          {!accessLimited && canEdit && <>
          <Button variant="outline" size="sm" className="gap-1.5" onClick={() => setEditOpen(true)}>
            <SettingsIcon className="size-3.5" />
            Settings
          </Button>
          {project.status === 'active' && (
            <Button variant="outline" size="sm" className="gap-1.5" onClick={() => setArchiveConfirmOpen(true)} disabled={archiving}>
              <Archive className="size-3.5" />
              {archiving ? 'Archiving…' : 'Archive'}
            </Button>
          )}
          </>}
        </div>
      </div>

      {project.current_user_grantable_member_role && <ProjectMembersDialog key={`${activeSpaceId}:${userId}:${project.id}`} project={project} open={membersOpen} onOpenChange={setMembersOpen} onChanged={refreshAccess} />}
      {accessLimited ? <Card className="space-y-3">
        <h2 className="text-sm font-medium">{t('management_ui.project_members.access_title')}</h2>
        <p className="text-sm text-muted-foreground">{t('management_ui.project_members.access_help')}</p>
        {project.current_user_grantable_member_role && <p className="text-sm text-muted-foreground">{t('management_ui.project_members.manager_help')}</p>}
        <Button variant="outline" size="sm" onClick={refreshAccess}>{t('management_ui.project_members.refresh_access')}</Button>
      </Card> : <>
      {layout?.pluginLayout && <PluginSlot
        pluginId={layout.pluginLayout.pluginId}
        entryId={layout.pluginLayout.overview}
        placement="project.overview.card"
        fallback={pulse}
      />}
      {/* What this Project is for, and what it is on right now. */}
      <Card className="p-4">
        <div className="flex items-start justify-between gap-4 flex-wrap">
          <div className="min-w-0 flex-1 basis-full space-y-2 sm:basis-0">
            <div>
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Goal</p>
              <p className="mt-1 text-sm font-medium">
                {kernelOverview?.brief?.goal ?? 'No goal yet.'}
              </p>
            </div>
            <div className="flex items-start gap-2">
              <Target className="mt-0.5 size-4 shrink-0 text-accent-foreground" />
              <p className="text-sm">
                {project.current_focus ?? (
                  <span className="text-muted-foreground">No current focus set.</span>
                )}
              </p>
            </div>
          </div>
          {canEdit && <div className="flex shrink-0 items-center gap-2">
            <Button variant="outline" size="sm" className="gap-1.5" onClick={() => setBriefGoalOpen(true)}>
              <Edit2 className="size-3.5" />
              Edit goal
            </Button>
            {(project.current_user_can_approve_context === true || project.owner_user_id === userId || ['owner', 'admin'].includes(spaces.find(space => space.id === activeSpaceId)?.role ?? '')) && (
              <Button variant="outline" size="sm" onClick={() => setInstructionOpen(true)}>Instruction</Button>
            )}
            <Button variant="outline" size="sm" className="gap-1.5" onClick={() => setEditOpen(true)}>
              <Edit2 className="size-3.5" />
              Edit focus
            </Button>
          </div>}
        </div>
      </Card>

      <ProjectPluginSlots placement="project.overview.card" />

      {/* Owner-only pending history and manual entry; opening settings is not completion. */}
      {projectId && <ProjectHistoryImport projectId={projectId} />}

      {/* What other projects may learn about this one. Rendered only for
             Project writers; readers have no draft to edit. */}
      {projectId && project.current_user_can_write === true && <ProjectPublicSummaryCard projectId={projectId} />}

      {!layout?.pluginLayout && pulse}

      {notificationsOpen && <ProjectNotificationsDialog key={project.id} projectId={project.id} onClose={() => setNotificationsOpen(false)} />}
      <Dialog open={runtimeSettingsOpen} onOpenChange={setRuntimeSettingsOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('conversation_ui.preflight.runtime_settings')}</DialogTitle>
            <DialogDescription className="sr-only">Project Assistant runtime</DialogDescription>
          </DialogHeader>
          <ProjectConversationBackendCard projectId={project.id} canConfigure={project.owner_user_id === userId && project.status === 'active'} />
        </DialogContent>
      </Dialog>

      {canEdit && <>
      <ConfirmDialog
        open={archiveConfirmOpen}
        onOpenChange={setArchiveConfirmOpen}
        title={`Archive “${project.name}”?`}
        description="The project will be hidden from active project lists, while its research records and artifacts remain preserved."
        confirmLabel="Archive project"
        onConfirm={() => { void archive() }}
      />

      <EditProjectDialog
        project={project}
        overview={kernelOverview}
        open={editOpen}
        onOpenChange={setEditOpen}
        onSaved={updated => setProject(updated)}
      />
      <EditProjectBriefGoalDialog
        projectId={project.id}
        canPublish={project.current_user_can_approve_context === true || project.owner_user_id === userId || ['owner', 'admin'].includes(spaces.find(space => space.id === activeSpaceId)?.role ?? '')}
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
