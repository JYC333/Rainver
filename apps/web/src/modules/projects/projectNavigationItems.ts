import { Activity, Bot, CircleHelp, Columns3, FolderCode, FolderOpen, GraduationCap, KanbanSquare, LayoutDashboard, Library, MessagesSquare, NotebookPen, Scale, Telescope, UsersRound, type LucideIcon } from 'lucide-react'

export type ProjectAreaPath = 'board' | 'agents' | 'rooms' | 'updates' | 'notes' | 'inquiry' | 'sources' | 'files' | 'decisions'

interface ProjectNavItem { path: '' | ProjectAreaPath; label: string; icon: LucideIcon }

/**
 * What a person switches between while running a Project.
 *
 * Agents and Rooms are two separate, parallel entries because they are two
 * relations: the Agents this Project works with (each usable on its own), and
 * the Rooms that decide who can see which conversations. A Project Agent is
 * not a Room member until it is added to a Room. Everything else stays
 * reachable under Project tools. Routes stay put, so existing links keep working.
 */
export const commonAreas: readonly ProjectNavItem[] = [
  { label: 'project_ui.nav.overview', path: '', icon: LayoutDashboard },
  { label: 'project_ui.nav.board', path: 'board', icon: KanbanSquare },
  { label: 'project_ui.nav.agents', path: 'agents', icon: Bot },
  { label: 'project_ui.nav.rooms', path: 'rooms', icon: MessagesSquare },
  { label: 'project_ui.nav.updates', path: 'updates', icon: Activity },
]

/**
 * Five, flat. Research is reached inside Inquiry. Reading/material and secondary collection views share Sources; Knowledge review
 * and Experiments are views of Inquiry; the cross-Room conversation list and
 * imported CLI history are reached from Rooms. Do not put them back into
 * labeled groups, and do not give each fold its own sidebar entry.
 */
export const toolAreas: readonly ProjectNavItem[] = [
  { label: 'project_ui.nav.notes', path: 'notes', icon: NotebookPen },
  { label: 'project_ui.nav.inquiry', path: 'inquiry', icon: CircleHelp },
  { label: 'project_ui.nav.sources', path: 'sources', icon: Library },
  { label: 'project_ui.nav.files', path: 'files', icon: FolderCode },
  { label: 'project_ui.nav.decisions', path: 'decisions', icon: Scale },
]

const allAreas = [...commonAreas, ...toolAreas]
export const projectArea = (path: ProjectNavItem['path']) => allAreas.find(item => item.path === path)!

/** Icons a package's Project layout may name; an unknown name falls back to the package's own mark. */
const layoutIcons: Record<string, LucideIcon> = {
  'graduation-cap': GraduationCap, telescope: Telescope, table: Columns3, users: UsersRound, folder: FolderOpen,
}
export const layoutIcon = (name?: string) => (name && layoutIcons[name]) || GraduationCap
