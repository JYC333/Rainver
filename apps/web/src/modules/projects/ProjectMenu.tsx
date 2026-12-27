import { useEffect, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { Archive, Bell, Clock, Cpu, MoreHorizontal, Puzzle, Settings, Share2, Users, type LucideIcon } from 'lucide-react'
import { toast } from 'sonner'
import { projectsApi } from '../../api/client'
import { useSpace } from '../../contexts/SpaceContext'
import { SpaceLink } from '../../core/spaceNav'
import { useAppTranslation } from '../../i18n'
import { errMsg } from '../../lib/utils'
import type { Project } from '../../types/api'
import { Button } from '../../components/ui/button'
import { ConfirmDialog, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../../components/ui/dropdown-menu'
import ErrorBoundary from '../../core/ErrorBoundary'
import { useProjectPluginEntries } from '../plugins/ProjectPluginNavigation'
import ProjectConversationBackendCard from './ProjectConversationBackendCard'
import ProjectMembersDialog from './ProjectMembersDialog'
import { ProjectNotificationsDialog } from './ProjectNotificationsDialog'
import { ProjectResourcesDialog } from './ProjectResourcesDialog'
import { ProjectSettingsDialog } from './ProjectSettingsDialog'

function PluginMenuItems({ projectId, exclude }: { projectId: string; exclude?: string }) {
  return <>{useProjectPluginEntries(projectId, exclude).map(entry => <DropdownMenuItem key={entry.id} asChild>
    <Link to={entry.to}><Puzzle className="size-4" aria-hidden />{entry.label}</Link>
  </DropdownMenuItem>)}</>
}

type Panel = 'members' | 'runtime' | 'notifications' | 'resources' | 'settings' | 'archive'

/**
 * The Project's occasional actions, beside its name: each one is offered only
 * to a person who may take it, and the server checks again. It also answers
 * the `?settings=runtime|project|resources` links, so those open from any Area.
 */
export function ProjectMenu({ project, onProjectChange, onAccessChanged, areas = [], plugins, automations = false }: {
  project: Project
  /** Project pages that are not tabs here, listed first. */
  areas?: readonly { path: string; label: string; icon: LucideIcon }[]
  /** Offer the enabled packages' Project pages too; `exclude` names one whose own navigation lists them. */
  plugins?: { exclude?: string }
  /** Where no tab leads to this Project's automations. */
  automations?: boolean
  onProjectChange: (project: Project) => void
  onAccessChanged: () => void
}) {
  const { t } = useAppTranslation()
  const { activeSpaceId, userId } = useSpace()
  const [searchParams] = useSearchParams()
  const settingsRequest = searchParams.get('settings')
  const [panel, setPanel] = useState<Panel | null>(null)
  const [archiving, setArchiving] = useState(false)
  // Opened once the menu is gone. Opened sooner the two overlap, and closing the dialog
  // leaves the page locked against the pointer and focus on a menu item that no longer exists.
  const chosen = useRef<Panel | null>(null)
  const choose = (name: Panel) => () => { chosen.current = name }

  const readable = project.current_user_can_read !== false
  const canEdit = readable && project.current_user_can_write === true
  const canManageMembers = Boolean(project.current_user_grantable_member_role)
  useEffect(() => {
    if (settingsRequest === 'runtime') setPanel('runtime')
    if (settingsRequest === 'project') setPanel('settings')
    if (settingsRequest === 'resources') setPanel('resources')
  }, [settingsRequest])

  if (!readable && !canManageMembers) return null

  const show = (name: Panel) => (open: boolean) => setPanel(current => open ? name : current === name ? null : current)

  async function archive() {
    setArchiving(true)
    try {
      onProjectChange(await projectsApi.archive(project.id))
      toast.success(t('project_ui.menu.archived'))
    } catch (error) {
      toast.error(errMsg(error))
    } finally {
      setArchiving(false)
    }
  }

  return <>
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon-sm" className="shrink-0 max-md:size-[44px]" aria-label={t('project_ui.menu.label')} data-testid="project-menu">
          <MoreHorizontal className="size-4" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-48" onCloseAutoFocus={() => { if (chosen.current) setPanel(chosen.current); chosen.current = null }}>
        {readable && (areas.length > 0 || plugins) && <>
          {areas.map(({ path, label, icon: Icon }) => <DropdownMenuItem key={path} asChild><SpaceLink to={`/projects/${project.id}/${path}`}><Icon className="size-4" aria-hidden />{t(label)}</SpaceLink></DropdownMenuItem>)}
          {plugins && <ErrorBoundary fallback={() => null}><PluginMenuItems projectId={project.id} exclude={plugins.exclude} /></ErrorBoundary>}
          <DropdownMenuSeparator />
        </>}
        {canManageMembers && <DropdownMenuItem onSelect={choose('members')}><Users className="size-4" aria-hidden />{t('management_ui.project_members.title')}</DropdownMenuItem>}
        {readable && <>
          <DropdownMenuItem onSelect={choose('runtime')}><Cpu className="size-4" aria-hidden />{t('conversation_ui.preflight.runtime_settings')}</DropdownMenuItem>
          <DropdownMenuItem onSelect={choose('notifications')}><Bell className="size-4" aria-hidden />{t('notifications.projectTitle')}</DropdownMenuItem>
          <DropdownMenuItem onSelect={choose('resources')} data-testid="project-menu-resources"><Share2 className="size-4" aria-hidden />{t('project_resources.menu')}</DropdownMenuItem>
          {automations && <DropdownMenuItem asChild data-testid="project-menu-automations"><SpaceLink to={`/projects/${project.id}/automations`}><Clock className="size-4" aria-hidden />{t('work_center.project_menu')}</SpaceLink></DropdownMenuItem>}
        </>}
        {canEdit && <DropdownMenuItem onSelect={choose('settings')}><Settings className="size-4" aria-hidden />{t('project_ui.menu.settings')}</DropdownMenuItem>}
        {canEdit && project.status === 'active' && <>
          <DropdownMenuSeparator />
          <DropdownMenuItem className="text-destructive" disabled={archiving} onSelect={choose('archive')}><Archive className="size-4" aria-hidden />{t('project_ui.menu.archive')}</DropdownMenuItem>
        </>}
      </DropdownMenuContent>
    </DropdownMenu>

    {canManageMembers && <ProjectMembersDialog key={`${activeSpaceId}:${userId}:${project.id}`} project={project}
      open={panel === 'members'} onOpenChange={show('members')} onChanged={onAccessChanged} />}
    {readable && panel === 'notifications' && <ProjectNotificationsDialog key={project.id} projectId={project.id} onClose={() => setPanel(null)} />}
    {readable && panel === 'resources' && <ProjectResourcesDialog key={`${activeSpaceId}:${userId}:${project.id}`} project={project} canEdit={canEdit} onClose={() => setPanel(null)} />}
    {readable && <Dialog open={panel === 'runtime'} onOpenChange={show('runtime')}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('conversation_ui.preflight.runtime_settings')}</DialogTitle>
          <DialogDescription className="sr-only">{t('project_ui.menu.runtime_help')}</DialogDescription>
        </DialogHeader>
        <ProjectConversationBackendCard projectId={project.id} canConfigure={project.owner_user_id === userId && project.status === 'active'} />
      </DialogContent>
    </Dialog>}
    {canEdit && <>
      <ProjectSettingsDialog project={project} open={panel === 'settings'} onOpenChange={show('settings')} onSaved={onProjectChange} />
      <ConfirmDialog
        open={panel === 'archive'}
        onOpenChange={show('archive')}
        title={t('project_ui.menu.archive_title', { name: project.name })}
        description={t('project_ui.menu.archive_help')}
        confirmLabel={t('project_ui.menu.archive_confirm')}
        onConfirm={() => { void archive() }}
      />
    </>}
  </>
}
