import { useState, type ReactNode } from 'react'
import { Link, NavLink } from 'react-router-dom'
import { ChevronDown, ChevronLeft, ChevronRight, CircleAlert, FolderKanban, type LucideIcon } from 'lucide-react'
import { spacePath } from '../../core/navigation'
import { useAppTranslation } from '../../i18n'
import { cn } from '../../lib/utils'
import type { Project, ProjectOverview } from '../../types/api'
import { Badge } from '../../components/ui/badge'
import { projectNavClass, ProjectPluginNavigation, ProjectPluginNavLink, type useProjectPluginLayout } from '../plugins/ProjectPluginNavigation'
import { ProjectMenu } from './ProjectMenu'
import { commonAreas, layoutIcon, projectArea, toolAreas } from './projectNavigationItems'
import { inProjectHref } from './taskHref'

const TOOLS_KEY = 'project.areas.open'

/** Remembered per browser: a disclosure that stays as this person left it. */
function useStoredDisclosure(key: string, initial: boolean) {
  const [open, setOpen] = useState(() => {
    try { const stored = localStorage.getItem(key); return stored === null ? initial : stored === 'true' } catch { return initial }
  })
  const toggle = () => setOpen(current => {
    try { localStorage.setItem(key, String(!current)) } catch { /* private mode */ }
    return !current
  })
  return [open, toggle] as const
}

/**
 * The pending items, as links to where each is settled. One list for the
 * sidebar and the full-screen phone chat, which hides Project navigation.
 */
export function ProjectAttentionLinks({ projectId, spaceId, items, onNavigate }: {
  projectId: string
  spaceId: string
  items: ProjectOverview['attention']
  onNavigate?: () => void
}) {
  return <div className="space-y-1">
    {items.map(item => {
      const href = inProjectHref(projectId, item.href)
      const className = 'block rounded-md px-2 py-1.5 text-xs hover:bg-foreground/5'
      const body = <>
        <span className="block break-words font-medium">{item.title}</span>
        <span className="block break-words text-[11px] text-muted-foreground">{item.area_kind === 'workspaces' ? item.summary ?? item.reason : item.reason ?? item.summary}</span>
      </>
      return href
        ? <Link key={item.id} to={spacePath(spaceId, href)} onClick={onNavigate} className={className}>{body}</Link>
        : <div key={item.id} className={className}>{body}</div>
    })}
  </div>
}

export function ProjectNavigation({
  project, spaceId, spaceName, attention, showAttention, pluginLayout, bounded, onProjectChange, onAccessChanged,
}: {
  project: Project
  spaceId: string
  spaceName?: string | null
  attention: ProjectOverview['attention']
  /** False where the page beside it already lists the same items (the overview). */
  showAttention: boolean
  pluginLayout: ReturnType<typeof useProjectPluginLayout>
  /** The Area owns its own scrolling, so the open phone navigation must leave it room. */
  bounded: boolean
  onProjectChange: (project: Project) => void
  onAccessChanged: () => void
}) {
  const { t } = useAppTranslation()
  const [navigationOpen, setNavigationOpen] = useState(false)
  // Open by default: an Area a person cannot see is one they will not
  // remember exists. The disclosure shortens the list. Do not use it to hide an Area.
  const [toolsOpen, toggleTools] = useStoredDisclosure(TOOLS_KEY, true)
  const [attentionOpen, setAttentionOpen] = useState(false)
  const close = () => setNavigationOpen(false)
  const Identity = pluginLayout ? layoutIcon(pluginLayout.icon) : FolderKanban

  const link = (path: string, label: string, Icon: LucideIcon) => (
    <NavLink key={path} onClick={close} end={path === ''}
      to={spacePath(spaceId, `/projects/${project.id}${path ? `/${path}` : ''}`)}
      className={({ isActive }) => projectNavClass(isActive)}>
      <Icon className="size-4 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1 break-words">{label}</span>
      {path === '' && attention.length > 0 && <Badge variant="destructive">{attention.length}</Badge>}
    </NavLink>
  )
  const groupLabel = 'px-2 py-1 text-xs text-muted-foreground'
  const group = (label: string, children: ReactNode) => <div className="space-y-0.5">
    <p className={groupLabel}>{label}</p>
    {children}
  </div>

  return (
    <aside data-project-navigation data-shell-chrome className={cn(
      'reading-touch border-b border-border bg-muted p-3 lg:min-h-0 lg:overflow-y-auto lg:overscroll-y-contain lg:border-b-0 lg:border-r',
      bounded && 'max-h-[40dvh] shrink-0 overflow-y-auto overscroll-y-contain lg:max-h-none',
    )}>
      <div className="min-w-0 lg:mb-4">
        <div className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
          <Link to={spacePath(spaceId, '/projects')} className="inline-flex shrink-0 items-center gap-0.5 rounded-md px-1 py-0.5 hover:bg-foreground/5 hover:text-foreground">
            <ChevronLeft className="size-3.5" aria-hidden />{t('project_ui.nav.projects')}
          </Link>
          {spaceName && <><span aria-hidden>·</span><p className="min-w-0 truncate">{spaceName}</p></>}
        </div>
        <div className="mt-1 flex min-w-0 items-center gap-2">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-accent text-accent-foreground"><Identity className="size-4" aria-hidden /></span>
          <p className="line-clamp-2 min-w-0 flex-1 break-words font-semibold leading-snug" title={project.name}>{project.name}</p>
          <ProjectMenu project={project} onProjectChange={onProjectChange} onAccessChanged={onAccessChanged} />
          <button type="button" className="shrink-0 rounded-md border border-border px-3 py-1.5 text-xs max-md:min-h-[44px] lg:hidden"
            aria-expanded={navigationOpen} aria-controls="project-navigation-items" onClick={() => setNavigationOpen(open => !open)}>
            {t('monitoring.projectNavigation')} {navigationOpen ? '▴' : '▾'}
          </button>
        </div>
      </div>
      <div id="project-navigation-items" className={cn('mt-3 lg:mt-0 lg:block', !navigationOpen && 'hidden')}>
        <nav aria-label={t('plugin_ui.project_navigation')} className="space-y-3">
          {group(t(pluginLayout ? pluginLayout.primaryLabel : 'project_ui.nav.common'), pluginLayout ? <>
            {link('', t(pluginLayout.overviewLabel), projectArea('').icon)}
            {pluginLayout.primary.map(item => <ProjectPluginNavLink key={item.entry} pluginId={pluginLayout.pluginId} entryId={item.entry}
              icon={layoutIcon(item.icon)} onNavigate={close} />)}
          </> : commonAreas.map(item => link(item.path, t(item.label), item.icon)))}
          <div className="border-t border-border pt-3">
            <button type="button" aria-expanded={toolsOpen} onClick={toggleTools}
              className={cn(groupLabel, 'flex w-full items-center justify-between rounded-md hover:bg-foreground/5')}>
              {t('project_ui.nav.tools')}
              {toolsOpen ? <ChevronDown className="size-3.5" aria-hidden /> : <ChevronRight className="size-3.5" aria-hidden />}
            </button>
            {toolsOpen && <div className="mt-0.5 space-y-0.5">
              {pluginLayout
                ? pluginLayout.areas.map(item => { const area = projectArea(item.area); return link(area.path, t(item.label ?? area.label), area.icon) })
                : toolAreas.map(item => link(item.path, t(item.label), item.icon))}
              <ProjectPluginNavigation exclude={pluginLayout?.pluginId} onNavigate={close} />
            </div>}
          </div>
        </nav>
        {/* Reachable from every Area, and one line until asked for. */}
        {showAttention && attention.length > 0 && <div className="mt-3 border-t border-border pt-3">
          <button type="button" aria-expanded={attentionOpen} onClick={() => setAttentionOpen(open => !open)}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-foreground/5">
            <CircleAlert className="size-4 shrink-0 text-destructive" aria-hidden />
            <span className="min-w-0 flex-1 text-left">{t('project_ui.nav.attention')}</span>
            <span className="text-xs tabular-nums text-muted-foreground">{attention.length}</span>
            {attentionOpen ? <ChevronDown className="size-3.5" aria-hidden /> : <ChevronRight className="size-3.5" aria-hidden />}
          </button>
          {attentionOpen && <ProjectAttentionLinks projectId={project.id} spaceId={spaceId} items={attention} onNavigate={close} />}
        </div>}
      </div>
    </aside>
  )
}
