import { Activity, Bot, CircleHelp, Clock, Columns3, FolderCode, FolderOpen, GraduationCap, KanbanSquare, LayoutDashboard, Library, MessagesSquare, NotebookPen, Scale, Telescope, UsersRound, type LucideIcon } from 'lucide-react'

export type ProjectAreaPath = 'board' | 'agents' | 'rooms' | 'updates' | 'notes' | 'inquiry' | 'sources' | 'files' | 'decisions'

interface ProjectNavItem { path: '' | ProjectAreaPath; label: string; icon: LucideIcon }

/**
 * The six tabs of an ordinary Project, one row and flat. A tab stays current on
 * every page that belongs to it (`owns`), so an old deep link still says where
 * it is. Routes stay put. Do not add a seventh tab or a second Project level:
 * a view of one of these belongs inside its page, anything rarer in
 * `secondaryAreas`.
 */
export const projectTabs: readonly { path: string; label: string; icon: LucideIcon; owns: readonly string[] }[] = [
  { label: 'project_ui.tabs.overview', path: '', icon: LayoutDashboard, owns: [] },
  { label: 'project_ui.tabs.conversations', path: 'conversations', icon: MessagesSquare, owns: ['rooms', 'agents', 'imported-sessions'] },
  { label: 'project_ui.tabs.tasks', path: 'board', icon: KanbanSquare, owns: ['tasks'] },
  { label: 'project_ui.tabs.notes', path: 'notes', icon: NotebookPen, owns: [] },
  { label: 'project_ui.tabs.materials', path: 'sources', icon: FolderOpen, owns: ['files', 'folders'] },
  { label: 'project_ui.tabs.automations', path: 'automations', icon: Clock, owns: [] },
]

/** The tab a Project page belongs to; one that belongs to none is part of the overview. */
export function currentProjectTab(projectPath: string): string {
  const area = projectPath.split('/')[0] ?? ''
  return projectTabs.find(tab => tab.path !== '' && (tab.path === area || tab.owns.includes(area)))?.path ?? ''
}

/**
 * Kept, but not tabs: records and history a person opens now and then. The
 * overview lists them and the Project menu reaches them from any page. Research,
 * experiments and Knowledge review are views of Inquiry.
 */
export const secondaryAreas: readonly ProjectNavItem[] = [
  { label: 'project_ui.nav.updates', path: 'updates', icon: Activity },
  { label: 'project_ui.nav.inquiry', path: 'inquiry', icon: CircleHelp },
  { label: 'project_ui.nav.decisions', path: 'decisions', icon: Scale },
]

/** Core Areas by route, for a package's own Project layout. Agents and Rooms are
 * two parallel relations: a Project Agent is not a Room member until it is added
 * to a Room. */
const areas: readonly ProjectNavItem[] = [
  { label: 'project_ui.nav.overview', path: '', icon: LayoutDashboard },
  { label: 'project_ui.nav.board', path: 'board', icon: KanbanSquare },
  { label: 'project_ui.nav.agents', path: 'agents', icon: Bot },
  { label: 'project_ui.nav.rooms', path: 'rooms', icon: MessagesSquare },
  { label: 'project_ui.nav.notes', path: 'notes', icon: NotebookPen },
  { label: 'project_ui.nav.sources', path: 'sources', icon: Library },
  { label: 'project_ui.nav.files', path: 'files', icon: FolderCode },
  ...secondaryAreas,
]
export const projectArea = (path: ProjectNavItem['path']) => areas.find(item => item.path === path)!

/** Icons a package's Project layout may name; an unknown name falls back to the package's own mark. */
const layoutIcons: Record<string, LucideIcon> = {
  'graduation-cap': GraduationCap, telescope: Telescope, table: Columns3, users: UsersRound, folder: FolderOpen,
}
export const layoutIcon = (name?: string) => (name && layoutIcons[name]) || GraduationCap
