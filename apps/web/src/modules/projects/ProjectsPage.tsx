import { useAppTranslation } from '../../i18n'
import { useState, useEffect, useCallback, useRef } from 'react'
import { useSpaceNavigate as useNavigate } from '../../core/spaceNav'
import { FolderKanban, Plus, Target } from 'lucide-react'
import { toast } from 'sonner'
import { projectsApi } from '../../api/client'
import { refusalCode } from '../../api/transport'
import { sessionEpoch } from '../../lib/sessionResidue'
import { useEffectivePlugins } from '../plugins/useEffectivePlugins'
import { bundledPlugin } from '../plugins/manifestCatalog'
import { useSpace } from '../../contexts/SpaceContext'
import { errMsg } from '../../lib/utils'
import type { Project } from '../../types/api'
import { Card } from '../../components/ui/card'
import { Button } from '../../components/ui/button'
import { Badge, StatusBadge } from '../../components/ui/badge'
import { Label } from '../../components/ui/label'
import { Input } from '../../components/ui/input'
import { formatDateTime } from '../../i18n/format'
import { Select } from '../../components/ui/select'
import { Skeleton } from '../../components/ui/skeleton'
import { EmptyState } from '../../components/ui/empty-state'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '../../components/ui/dialog'

const PROJECT_TYPES = [{ id: 'phd', plugin: 'phd_application', label: 'plugin_phd_application.phd_project_type' }] as const

export default function ProjectsPage() {
  const { t } = useAppTranslation()
  const navigate = useNavigate()
  const { activeSpaceId, activeSpaceName } = useSpace()
  const [projects, setProjects] = useState<Project[]>([])
  const [loading, setLoading] = useState(true)
  const [statusFilter, setStatusFilter] = useState('active')
  const [createMode, setCreateMode] = useState<'project' | 'phd' | null>(null)
  const { isEnabled } = useEffectivePlugins(createMode !== null)
  const availableTypes = PROJECT_TYPES.filter(type => activeSpaceId && bundledPlugin(type.plugin) && isEnabled(type.plugin))
  const phdAvailable = availableTypes.some(type => type.id === 'phd')
  const phd = createMode === 'phd'
  const creationKey = useRef<{ scope: string; key: string } | null>(null)
  const inFlight = useRef(false)
  const scope = useRef(activeSpaceId)
  scope.current = activeSpaceId
  const [createError, setCreateError] = useState('')
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')

  const loadProjects = useCallback(async () => {
    if (!activeSpaceId) {
      setProjects([])
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const page = await projectsApi.list({ status: statusFilter, limit: 100 })
      setProjects(page.items)
    } catch (e) {
      toast.error(errMsg(e))
      setProjects([])
    } finally {
      setLoading(false)
    }
  }, [statusFilter, activeSpaceId])

  useEffect(() => { loadProjects() }, [loadProjects])

  async function createProject() {
    if (!newName.trim()) {
      toast.error(phd ? t('plugin_phd_application.name_required') : t('project_list.name_required'))
      return
    }
    if (inFlight.current || !activeSpaceId || (createMode === 'phd' && !phdAvailable)) return
    const epoch = sessionEpoch()
    const spaceId = activeSpaceId
    const stillHere = () => scope.current === spaceId && epoch === sessionEpoch()
    const name = newName.trim()
    const attemptScope = JSON.stringify([epoch, spaceId, createMode, name])
    if (creationKey.current?.scope !== attemptScope) creationKey.current = { scope: attemptScope, key: crypto.randomUUID() }
    const key = creationKey.current.key
    inFlight.current = true
    setCreating(true)
    setCreateError('')
    try {
      const project = phd
        ? await projectsApi.create({ name, setup: 'phd_application' }, key, { spaceId })
        : await projectsApi.create({
          name,
          description: null,
          current_focus: null,
          settings_json: null,
          goal: null,
          scope_included: null,
          success_definition: null,
        })
      if (!stillHere()) return
      creationKey.current = null
      toast.success(phd ? t('plugin_phd_application.created') : t('project_list.created'))
      setCreateMode(null)
      setNewName('')
      navigate(`/projects/${project.id}`)
    } catch (e) {
      if (stillHere()) {
        if (['operation_conflict', 'operation_invalid_input'].includes(refusalCode(e) ?? '')) creationKey.current = null
        setCreateError(errMsg(e))
      }
    } finally {
      inFlight.current = false
      setCreating(false)
    }
  }

  function resetForm() {
    setNewName('')
    setCreateError('')
  }

  return (
    <div className="p-6 space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between pb-4 border-b border-border gap-4 flex-wrap">
        <div className="flex items-center gap-4">
          <div
            className="w-11 h-11 rounded-xl flex items-center justify-center shrink-0"
            style={{
              background: 'color-mix(in oklch, var(--primary) 12%, transparent)',
              border: '1px solid color-mix(in oklch, var(--primary) 35%, transparent)',
            }}
          >
            <FolderKanban className="size-5 text-accent-foreground" />
          </div>
          <div>
            <h1 className="text-xl font-semibold tracking-tight">{t('project_list.title')}</h1>
            <p className="text-sm text-muted-foreground">{t('project_list.intro')}</p>
            <p className="text-xs text-muted-foreground">
              {activeSpaceId ? t('project_list.space', {space: activeSpaceName ?? activeSpaceId}) : t('project_list.no_space')}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => setCreateMode('project')} className="max-md:min-h-[44px] gap-1.5">
            <Plus className="size-4" />
            {t('project_list.new_project')}
          </Button>

        </div>
      </div>

      {/* Status filter */}
      <div className="flex items-end gap-3">
        <div className="flex flex-col gap-1 min-w-[140px]">
          <Label className="text-xs">{t('project_list.status')}</Label>
          <Select
            value={statusFilter}
            options={['active', 'archived'].map(value => ({value, label: t('project_list.' + value)}))}
            onChange={setStatusFilter}
          />
        </div>
      </div>

      {/* List */}
      {loading ? (
        <Card className="p-6 space-y-3">
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
        </Card>
      ) : !activeSpaceId ? (
        <EmptyState
          title={t('project_list.no_space')}
          description={t('project_list.select_space')}
        />
      ) : projects.length === 0 ? (
        <EmptyState
          title={t('project_list.empty')}
          description={t('project_list.empty_hint')}
          action={
            <Button onClick={() => setCreateMode('project')} className="gap-1.5">
              <Plus className="size-4" />
              {t('project_list.create')}
            </Button>
          }
        />
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {projects.map(project => (
            <Card
              key={project.id}
              className="p-4 cursor-pointer hover:bg-accent/30 transition-colors"
              onClick={() => navigate(`/projects/${project.id}`)}
            >
              <div className="flex items-start justify-between gap-2 mb-2">
                <span className="font-medium text-sm leading-snug">{project.name}</span>
                <StatusBadge status={project.status} label={t('project_list.' + project.status, {defaultValue: project.status})} />
                {project.current_user_can_read === false && <Badge variant="outline">{t('management_ui.project_members.limited')}</Badge>}
              </div>
              {project.description && (
                <p className="text-xs text-muted-foreground mb-2 line-clamp-2">{project.description}</p>
              )}
              {project.current_focus && (
                <div className="flex items-start gap-1.5 mb-2">
                  <Target className="size-3 text-accent-foreground mt-0.5 shrink-0" />
                  <p className="text-xs text-accent-foreground line-clamp-1">{project.current_focus}</p>
                </div>
              )}
              <div className="flex items-center gap-2 mt-2 text-xs text-muted-foreground">
                <span>{t('project_list.updated', {date: formatDateTime(project.updated_at)})}</span>
              </div>
            </Card>
          ))}
        </div>
      )}

      {/* Create dialog */}
      <Dialog open={createMode !== null} onOpenChange={v => { if (!v && !creating) { setCreateMode(null); resetForm() } }}>
        <DialogContent className="max-h-[calc(100dvh-2rem)] max-w-2xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t('project_list.new_project')}</DialogTitle>
            <DialogDescription className="sr-only">
              {phd ? t('plugin_phd_application.create_hint') : t('project_list.create_hint')}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-1.5">
              <Label htmlFor="new-project-name">{phd ? t('plugin_phd_application.project_name') : t('project_list.name')} <span className="text-destructive">*</span></Label>
              <Input
                id="new-project-name"
                disabled={creating}
                value={newName}
                onChange={e => setNewName(e.target.value)}
                placeholder={t('project_list.name_placeholder')}
                onKeyDown={e => e.key === 'Enter' && createProject()}
              />
            </div>
            {availableTypes.length > 0 && <fieldset className="space-y-2">
              <legend className="text-sm font-medium">{t('project_list.project_type')}</legend>
              <div className="flex flex-wrap gap-2">
                {[{ id: 'project', label: 'project_list.standard_project' } as const, ...availableTypes].map(type => (
                  <Button key={type.id} type="button"
                    aria-pressed={createMode === type.id}
                    variant={createMode === type.id ? 'default' : 'outline'}
                    className="h-auto min-h-9 max-w-full whitespace-normal"
                    disabled={creating}
                    onClick={() => { setCreateMode(type.id); setCreateError('') }}>
                    {t(type.label)}
                  </Button>
                ))}
              </div>
            </fieldset>}
            {phd && !phdAvailable && <p role="alert" className="text-sm text-destructive">{t('plugin_phd_application.create_unavailable')}</p>}
            {createError && <p role="alert" className="text-sm text-destructive">{createError}</p>}
          </div>
          <DialogFooter>
            <Button variant="ghost" disabled={creating} onClick={() => { setCreateMode(null); resetForm() }}>{phd ? t('plugin_phd_application.cancel') : t('project_list.cancel')}</Button>
            <Button onClick={createProject} disabled={creating || !newName.trim() || (createMode === 'phd' && !phdAvailable)}>
              {phd ? t(creating ? 'plugin_phd_application.creating' : 'plugin_phd_application.create_action') : creating ? t('project_list.creating') : t('project_list.create')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
