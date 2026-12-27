import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Link, NavLink, useLocation } from 'react-router-dom'
import { ChevronDown, ChevronLeft, ChevronRight, CircleAlert, FolderKanban, type LucideIcon } from 'lucide-react'
import { spacePath, stripSpacePrefix } from '../../core/navigation'
import { useListSpace } from '../../core/browsingSpace'
import { ProjectHeaderPortal } from '../../core/projectHeaderSlot'
import { useAppTranslation } from '../../i18n'
import { cn } from '../../lib/utils'
import type { Project, ProjectOverview } from '../../types/api'
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover'
import { projectNavClass, ProjectPluginNavigation, ProjectPluginNavLink, projectPluginEntryPath, type useProjectPluginLayout } from '../plugins/ProjectPluginNavigation'
import { ProjectMenu } from './ProjectMenu'
import { currentProjectTab, layoutIcon, projectArea, projectTabs, secondaryAreas } from './projectNavigationItems'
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
 * Project header and the full-screen phone chat, which hides Project navigation.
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

type PluginLayout = ReturnType<typeof useProjectPluginLayout>

/** The open Project in the Shell's header: the way back, its name, what waits on the person, and its options. */
export function ProjectHeader({ project, spaceId, spaceName, attention, showAttention, pluginLayout, onProjectChange, onAccessChanged }: {
  project: Project
  spaceId: string
  spaceName?: string | null
  attention: ProjectOverview['attention']
  /** False where the page below already lists the same items (the overview). */
  showAttention: boolean
  pluginLayout: PluginLayout
  onProjectChange: (project: Project) => void
  onAccessChanged: () => void
}) {
  const { t } = useAppTranslation()
  const listSpace = useListSpace(spaceId)
  const [attentionOpen, setAttentionOpen] = useState(false)
  const Identity = pluginLayout ? layoutIcon(pluginLayout.icon) : FolderKanban
  const shown = new Set(pluginLayout?.areas.map(item => item.area))
  const areas = pluginLayout ? secondaryAreas.filter(item => !shown.has(item.path as never)) : secondaryAreas
  return <ProjectHeaderPortal>
    <Link to={spacePath(listSpace, '/projects')} aria-label={t('project_ui.tabs.back')} title={t('project_ui.tabs.back')}
      className="flex shrink-0 items-center gap-0.5 rounded-md text-[13px] text-muted-foreground hover:text-foreground max-md:size-[44px] max-md:justify-center">
      <ChevronLeft className="size-4 max-md:size-5" aria-hidden /><span className="max-md:hidden">{t('project_ui.nav.projects')}</span>
    </Link>
    <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-accent text-accent-foreground max-md:hidden"><Identity className="size-4" aria-hidden /></span>
    <div className="min-w-0">
      <p data-project-name className="truncate text-[15px] font-semibold leading-snug" title={project.name}>{project.name}</p>
      {spaceName && <p className="truncate text-[11px] leading-snug text-muted-foreground">{spaceName}</p>}
    </div>
    <ProjectMenu project={project} onProjectChange={onProjectChange} onAccessChanged={onAccessChanged}
      areas={areas} plugins={{ exclude: pluginLayout?.pluginId }} automations={Boolean(pluginLayout)} />
    <div className="flex-1" />
    {showAttention && attention.length > 0 && <Popover open={attentionOpen} onOpenChange={setAttentionOpen}>
      <PopoverTrigger asChild>
        <button type="button" aria-label={`${t('project_ui.nav.attention')} ${attention.length}`} data-testid="project-attention"
          className="flex min-h-8 shrink-0 items-center gap-1.5 rounded-md px-2 text-[13px] hover:bg-accent max-md:min-h-[44px] max-md:min-w-[44px] max-md:justify-center">
          <CircleAlert className="size-4 text-destructive" aria-hidden />
          <span className="max-md:hidden">{t('project_ui.nav.attention')}</span>
          <span className="tabular-nums text-muted-foreground">{attention.length}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="p-2">
        <p className="mb-1 px-2 text-xs font-medium text-muted-foreground">{t('project_ui.nav.attention')}</p>
        <ProjectAttentionLinks projectId={project.id} spaceId={spaceId} items={attention} onNavigate={() => setAttentionOpen(false)} />
      </PopoverContent>
    </Popover>}
  </ProjectHeaderPortal>
}

/** A row wider than the screen scrolls sideways; the current entry is brought into view. */
function TabRow({ current, className, children }: { current: string; className?: string; children: ReactNode }) {
  const { t, locale } = useAppTranslation()
  const row = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    const nav = row.current, active = nav?.querySelector<HTMLElement>('[aria-current="page"]')
    if (!nav || !active || nav.scrollWidth <= nav.clientWidth) return
    nav.scrollLeft = active.offsetLeft - (nav.clientWidth - active.offsetWidth) / 2
  }, [current, locale])
  return <nav ref={row} data-project-navigation data-project-tabs data-shell-chrome aria-label={t('plugin_ui.project_navigation')}
    className={cn('relative flex shrink-0 overflow-x-auto overscroll-x-contain border-b border-border bg-card px-1 [scrollbar-width:none] max-md:sticky max-md:top-0 max-md:z-20 md:gap-1 md:px-4', className)}>
    {children}
  </nav>
}

const tabClass = (active: boolean) => cn(
  'relative inline-flex min-h-[44px] shrink-0 items-center gap-1.5 whitespace-nowrap px-2.5 text-sm max-md:flex-1 max-md:justify-center md:min-h-10 md:px-3 [&>svg]:max-md:hidden',
  'after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-full',
  active ? 'font-semibold text-accent-foreground after:bg-primary' : 'text-muted-foreground hover:text-foreground')

/** An ordinary Project's six tabs. The overview's count is what waits on the person. */
export function ProjectTabs({ projectId, spaceId, pending }: { projectId: string; spaceId: string; pending: number }) {
  const { t } = useAppTranslation()
  const { pathname } = useLocation()
  const current = currentProjectTab(stripSpacePrefix(pathname).split('/').slice(3).join('/'))
  return <TabRow current={current}>
    {projectTabs.map(({ path, label, icon: Icon }) => <Link key={path} to={spacePath(spaceId, `/projects/${projectId}${path && `/${path}`}`)}
      aria-current={path === current ? 'page' : undefined} className={tabClass(path === current)}>
      <Icon className="size-4 shrink-0" aria-hidden />{t(label)}
      {path === '' && pending > 0 && <span className="min-w-4 rounded-full bg-destructive px-1 text-center text-[10px] font-semibold leading-4 text-destructive-foreground max-md:absolute max-md:right-0 max-md:top-1.5">{pending}</span>}
    </Link>)}
  </TabRow>
}

/** A package's own Project layout: its groups beside the page, or the same entries as one row on a phone. */
export function ProjectPluginLayoutNavigation({ projectId, spaceId, pluginLayout }: { projectId: string; spaceId: string; pluginLayout: NonNullable<PluginLayout> }) {
  const { t } = useAppTranslation()
  const { pathname } = useLocation()
  // Open by default: an Area a person cannot see is one they will not remember exists.
  const [toolsOpen, toggleTools] = useStoredDisclosure(TOOLS_KEY, true)
  const href = (path: string) => spacePath(spaceId, `/projects/${projectId}${path ? `/${path}` : ''}`)
  const link = (path: string, label: string, Icon: LucideIcon) => (
    <NavLink key={path} end={path === ''} to={href(path)} className={({ isActive }) => projectNavClass(isActive)}>
      <Icon className="size-4 shrink-0" aria-hidden /><span className="min-w-0 flex-1 break-words">{label}</span>
    </NavLink>
  )
  const areas = pluginLayout.areas.map(item => { const area = projectArea(item.area); return { path: area.path as string, label: t(item.label ?? area.label), icon: area.icon } })
  const groupLabel = 'px-2 py-1 text-xs text-muted-foreground'
  return <>
    <TabRow current={pathname} className="lg:hidden">
      <NavLink end to={href('')} className={({ isActive }) => tabClass(isActive)}>{t(pluginLayout.overviewLabel)}</NavLink>
      {pluginLayout.primary.map(item => {
        const to = projectPluginEntryPath(spaceId, projectId, pluginLayout.pluginId, item.entry)
        return to && <ProjectPluginNavLink key={item.entry} pluginId={pluginLayout.pluginId} entryId={item.entry} className={tabClass(pathname === to)} plain />
      })}
      {areas.map(item => <NavLink key={item.path} to={href(item.path)} className={({ isActive }) => tabClass(isActive)}>{item.label}</NavLink>)}
    </TabRow>
    <aside data-project-navigation data-shell-chrome className="hidden min-h-0 w-[220px] shrink-0 overflow-y-auto overscroll-y-contain border-r border-border bg-muted p-3 lg:block">
      <nav aria-label={t('plugin_ui.project_navigation')} className="space-y-3">
        <div className="space-y-0.5">
          <p className={groupLabel}>{t(pluginLayout.primaryLabel)}</p>
          {link('', t(pluginLayout.overviewLabel), projectArea('').icon)}
          {pluginLayout.primary.map(item => <ProjectPluginNavLink key={item.entry} pluginId={pluginLayout.pluginId} entryId={item.entry} icon={layoutIcon(item.icon)} />)}
        </div>
        <div className="border-t border-border pt-3">
          <button type="button" aria-expanded={toolsOpen} onClick={toggleTools}
            className={cn(groupLabel, 'flex w-full items-center justify-between rounded-md hover:bg-foreground/5')}>
            {t('project_ui.nav.tools')}
            {toolsOpen ? <ChevronDown className="size-3.5" aria-hidden /> : <ChevronRight className="size-3.5" aria-hidden />}
          </button>
          {toolsOpen && <div className="mt-0.5 space-y-0.5">
            {areas.map(item => link(item.path, item.label, item.icon))}
            <ProjectPluginNavigation exclude={pluginLayout.pluginId} />
          </div>}
        </div>
      </nav>
    </aside>
  </>
}
