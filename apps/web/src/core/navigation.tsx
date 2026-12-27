import type { SpaceWithMembership } from '../types/api'
import {
  Home, Inbox, CheckCircle, BookOpen, ListTodo, MessagesSquare, Bot, Folder, FolderKanban, Settings,
  GitBranch, Building2, ServerCog, Server,
  Library, Share2, Plug, CalendarDays, Radar, Rss, Clock,
  type LucideIcon,
} from 'lucide-react'

export interface RailItem {
  id: string
  label: string
  to: string
  icon: LucideIcon
  scope: RouteScope
  requiresSpaceAdmin?: boolean
  requiresInstanceAdmin?: boolean
  activePaths?: string[]
  supportsSpace?: (space: SpaceWithMembership) => boolean
}

export function calendarSpaceAvailable(space: Pick<SpaceWithMembership, 'type' | 'role'>) {
  return space.type === 'household' || (space.type === 'personal' && space.role === 'owner')
}

/** Stable primary destinations, in desktop order. The registry owns route registration. */
export const RAIL_GROUPS: RailItem[][] = [
  [
    { id: 'home', label: 'Home', to: '/home', icon: Home, scope: 'home', activePaths: ['/today'] },
    { id: 'agent-work', label: 'Conversations', to: '/agent-work', icon: MessagesSquare, scope: 'home' },
    { id: 'inbox', label: 'Inbox', to: '/activity', icon: Inbox, scope: 'space', activePaths: ['/proposals', '/memory'] },
  ],
  [
    { id: 'projects', label: 'Projects', to: '/projects', icon: FolderKanban, scope: 'space' },
    { id: 'tasks', label: 'Tasks', to: '/tasks', icon: ListTodo, scope: 'space' },
    { id: 'calendar', label: 'Calendar', to: '/calendar', icon: CalendarDays, scope: 'space', supportsSpace: calendarSpaceAvailable },
    { id: 'automations', label: 'Automations', to: '/automations', icon: Clock, scope: 'space' },
  ],
  [
    { id: 'information', label: 'Information', to: '/information', icon: Radar, scope: 'home', activePaths: ['/sources'] },
    { id: 'library', label: 'Reading', to: '/library', icon: Library, scope: 'space' },
    { id: 'knowledge', label: 'Knowledge', to: '/knowledge', icon: BookOpen, scope: 'space' },
  ],
]
export const RAIL_ITEMS = RAIL_GROUPS.flat()
export const MOBILE_TAB_ITEMS = RAIL_ITEMS.slice(0, 4)

export const INBOX_LINKS: RailItem[] = [
  { id: 'review', label: 'Review', to: '/proposals', icon: CheckCircle, scope: 'space' },
]
export const INFORMATION_LINKS: RailItem[] = [
  { id: 'source', label: 'Source settings', to: '/sources', icon: Rss, scope: 'space' },
]
export const AGENT_LINKS: RailItem[] = [
  { id: 'agents', label: 'My agents', to: '/my-agents', icon: Bot, scope: 'home',
    activePaths: ['/agents', '/sessions', '/runs', '/skills', '/data-packs', '/plans'] },
  { id: 'command-center', label: 'Command Center', to: '/command-center', icon: Server, scope: 'space' },
  { id: 'evolution', label: 'Evolution', to: '/evolution', icon: GitBranch, scope: 'space' },
]
export const ACCOUNT_LINKS: RailItem[] = [
  { id: 'settings', label: 'Settings', to: '/settings', icon: Settings, scope: 'home', activePaths: ['/providers', '/usage'] },
  { id: 'connectors', label: 'Connectors', to: '/connectors', icon: Plug, scope: 'home' },
  { id: 'publications', label: 'Shared', to: '/publications', icon: Share2, scope: 'space' },
  { id: 'space-settings', label: 'Space Settings', to: '/space-settings', icon: Building2, scope: 'space', requiresSpaceAdmin: true,
    activePaths: ['/network-profiles', '/plugins', '/retrieval-settings', '/prompts'] },
  { id: 'instance-settings', label: 'Instance Settings', to: '/instance-settings', icon: ServerCog, scope: 'home', requiresInstanceAdmin: true },
]

export function railItemAvailable(item: RailItem, space?: SpaceWithMembership) {
  return item.scope === 'home' || Boolean(space && (!item.supportsSpace || item.supportsSpace(space)))
}

/** Whether a Space offers an entry is `railHref`'s to say; only the instance role is decided here. */
export function accountLinks(instanceAdmin: boolean) {
  return ACCOUNT_LINKS.filter(item => !item.requiresInstanceAdmin || instanceAdmin)
}

/**
 * A scene's second-level navigation.
 *
 * - "filter" scenes drive a single query param the page already honours (no faked views).
 * - "route" scenes link to real sibling routes that belong to the same product area.
 */
export interface FilterSceneItem { label: string; value: string }
export interface RouteSceneItem {
  label: string
  to: string
  children?: RouteSceneItem[]
}

interface SceneBase {
  id: string
  title: string
  icon: LucideIcon
  /** First path segments (after the leading slash) that belong to this scene. */
  segments: string[]
}

export interface FilterScene extends SceneBase {
  kind: 'filter'
  base: string
  filterKey: string
  /** Value treated as active when the filter param is absent (matches the page's own default). */
  defaultValue: string
  items: FilterSceneItem[]
  links?: RouteSceneItem[]
}

export interface RouteScene extends SceneBase {
  kind: 'route'
  items: RouteSceneItem[]
}

export type Scene = FilterScene | RouteScene

/**
 * Scene definitions. Every sidebar item maps to a real route or a real, API-backed filter
 * the target page reads from the URL — nothing fabricated.
 */
export const SCENES: Scene[] = [
  {
    kind: 'filter',
    id: 'inbox',
    title: 'Inbox',
    icon: Inbox,
    segments: ['activity'],
    base: '/activity',
    filterKey: 'status',
    defaultValue: 'raw',
    links: [{ label: 'Review', to: '/proposals' }],
    items: [
      { label: 'All',                value: 'all' },
      { label: 'Raw',                value: 'raw' },
      { label: 'Proposals generated', value: 'proposals_generated' },
      { label: 'Processed',          value: 'processed' },
      { label: 'Archived',           value: 'archived' },
    ],
  },
  {
    kind: 'route',
    id: 'library',
    title: 'Reading',
    icon: Library,
    segments: ['library'],
    items: [
      { label: 'To read', to: '/library/reading' },
      { label: 'Read', to: '/library/reading?view=read' },
      { label: 'All material', to: '/library/reading?view=all' },
      { label: 'Daily editions', to: '/library/digests' },
      {
        label: 'By type',
        to: '/library/items',
        children: [
          { label: 'Articles', to: '/library/items/articles' },
          { label: 'Emails',   to: '/library/items/emails' },
          { label: 'Videos',   to: '/library/items/videos' },
          { label: 'Podcasts', to: '/library/items/podcasts' },
          { label: 'PDFs',     to: '/library/items/pdfs' },
        ],
      },
    ],
  },
  {
    kind: 'route',
    id: 'information',
    title: 'Information',
    icon: Radar,
    segments: ['information', 'sources'],
    items: [
      { label: 'Information', to: '/information' },
      ...INFORMATION_LINKS.map(({ label, to }) => ({ label, to })),
    ],
  },
  // Knowledge intentionally has NO scene: cross-section navigation is the lightweight
  // breadcrumb switcher in each page header (KnowledgeSectionHeader), and each destination
  // owns its own layout (e.g. the Notes collection tree). A persistent section sidebar/tab
  // strip here would collide with that — see .agent/modules/knowledge-base.md.
  {
    kind: 'route',
    id: 'review',
    title: 'Review',
    icon: CheckCircle,
    segments: ['proposals', 'memory'],
    items: [
      { label: 'Inbox', to: '/activity' },
      { label: 'Proposals', to: '/proposals' },
      { label: 'Memory',    to: '/memory' },
    ],
  },
  {
    kind: 'route',
    id: 'agents',
    title: 'Agents',
    icon: Bot,
    segments: ['my-agents', 'agents', 'sessions', 'runs', 'skills', 'data-packs', 'plans'],
    items: [
      { label: 'My agents',  to: '/my-agents' },
      { label: 'Chat history', to: '/sessions' },
      { label: 'Roles',  to: '/agents/roles' },
      { label: 'Plans',      to: '/plans' },
      { label: 'Skills',     to: '/skills' },
      { label: 'Data Packs', to: '/data-packs' },
    ],
  },
  {
    kind: 'route',
    id: 'artifacts',
    title: 'Artifacts',
    icon: Folder,
    segments: ['artifacts'],
    items: [
      { label: 'Artifacts',  to: '/artifacts' },
    ],
  },
]

export type RouteScope = 'home' | 'space'

// In its own module so the sign-in pages and SpaceContext do not load the rail
// and its icons.
export { chooseSpaceHref, isAllSpacesPath, isSpaceOnlyPath, pagePath, spaceHref, spaceOnlyHref, spacePath } from './spacePath'

/**
 * Inverse of {@link spacePath} for matching: strip a leading `/spaces/:id` so a real pathname
 * can be compared against logical nav targets. `/spaces/x/proposals` → `/proposals`,
 * `/spaces/x` → `/`, and non-space paths are returned unchanged.
 */
export function stripSpacePrefix(pathname: string): string {
  const m = pathname.match(/^\/spaces\/[^/]+(\/.*)?$/)
  if (m) return m[1] ?? '/'
  return pathname
}

function firstSegment(pathname: string): string {
  return pathname.replace(/^\/+/, '').split('/')[0] ?? ''
}

export function sceneForPath(pathname: string): Scene | null {
  const seg = firstSegment(stripSpacePrefix(pathname))
  if (!seg) return null
  return SCENES.find(s => s.segments.includes(seg)) ?? null
}

/**
 * A route is space-scoped iff its URL carries a Space (`/spaces/:id/…`). Everything else —
 * Home and the neutral system surfaces — is user-scoped. `activeSpaceId` must never filter Home.
 */
export function routeScopeForPath(pathname: string): RouteScope {
  return pathname.startsWith('/spaces/') ? 'space' : 'home'
}

/** Settings ownership also applies to direct links and nested module routes. */
export function settingsSectionForPath(pathname: string): RailItem | null {
  const logical = stripSpacePrefix(pathname)
  return ACCOUNT_LINKS.find(item => ['settings', 'instance-settings', 'space-settings'].includes(item.id) &&
    [item.to, ...(item.activePaths ?? [])].some(path => logical === path || logical.startsWith(`${path}/`))) ?? null
}

/** One active-route rule for desktop rail and mobile More. */
export function railItemActive(item: RailItem, pathname: string): boolean {
  const logical = stripSpacePrefix(pathname)
  if (item.id === 'home' && pathname === '/') return true
  if (item.activePaths?.some(path => logical === path || logical.startsWith(`${path}/`))) return true
  return logical === item.to || logical.startsWith(`${item.to}/`)
}
