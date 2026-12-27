/**
 * Top-level paths that are NOT inside a Space, so they never get a `/spaces/:id` prefix.
 * Home is user-scoped (cross-space); Settings/Time/Cards are neutral system surfaces.
 */
const USER_SCOPED_PREFIXES = ['/home', '/my-notes', '/agent-work', '/information', '/my-agents', '/settings', '/connectors', '/instance-settings', '/time', '/cards', '/login', '/choose-space']

const pathOf = (path: string) => path.split(/[?#]/, 1)[0].replace(/\/+$/, '') || '/'

function isUserScopedPath(path: string): boolean {
  // A query or fragment (`/my-agents?space=…`) does not move a path into a Space.
  const pathname = pathOf(path)
  return USER_SCOPED_PREFIXES.some(p => pathname === p || pathname.startsWith(`${p}/`))
}

/**
 * The lists that also exist over every Space the person belongs to. Without a
 * `/spaces/:id` prefix each is that list for all Spaces; with one, for that
 * Space alone. An object's own page is never here: it is always in its Space.
 */
const ALL_SPACES_LISTS = new Set([
  '/activity', '/proposals', '/memory', '/projects', '/tasks', '/calendar', '/automations',
  '/library', '/library/reading', '/library/digests', '/library/items',
  '/library/items/articles', '/library/items/emails', '/library/items/videos', '/library/items/podcasts', '/library/items/pdfs',
  '/knowledge', '/knowledge/home', '/knowledge/notes', '/knowledge/wiki', '/knowledge/sources', '/knowledge/cards', '/knowledge/domains',
  '/sessions', '/plans', '/artifacts', '/publications',
])

/** Pages of one Space with no all-Spaces page: from outside a Space the person says which. */
const SPACE_ONLY_PATHS = new Set([
  '/sources', '/agents/roles', '/agents/new', '/skills', '/data-packs', '/command-center', '/space-settings', '/network-profiles',
  '/plugins', '/retrieval-settings', '/prompts', '/providers', '/usage', '/evolution', '/evolution/inbox', '/graph', '/ask-space', '/context-ops',
  '/daily-report', '/library/reading/goals',
])

export function isSpaceOnlyPath(path: string): boolean {
  return SPACE_ONLY_PATHS.has(pathOf(path))
}

export function isAllSpacesPath(path: string): boolean {
  return ALL_SPACES_LISTS.has(pathOf(path))
}

/**
 * Compose the actual href for a logical in-space path, e.g. `spacePath('team-1', '/proposals')`
 * → `/spaces/team-1/proposals`. Query strings are preserved. Top-level paths (Home, Settings),
 * already-scoped paths, relative paths, and external URLs are returned unchanged. When no Space
 * id is given the logical path is returned as-is: for a list that is its all-Spaces page.
 */
export function spacePath(spaceId: string | null | undefined, to: string): string {
  if (typeof to !== 'string' || !to.startsWith('/')) return to
  if (to.startsWith('/spaces/')) return to
  if (isUserScopedPath(to)) return to
  if (!spaceId) return to
  return `/spaces/${spaceId}${to}`
}

/**
 * The href for a logical path, or `null` when it is an in-space path and no Space is known
 * (a cold start before `/me/spaces` answers, or a person with no active Space). An unscoped
 * path that is not an all-Spaces list matches no route and lands on Home, so navigation
 * renders it inert instead.
 */
export function spaceHref(spaceId: string | null | undefined, to: string): string | null {
  if (!spaceId && typeof to === 'string' && to.startsWith('/') && !to.startsWith('/spaces/') && !isUserScopedPath(to) && !isAllSpacesPath(to)) return null
  return spacePath(spaceId, to)
}

/**
 * Where a link written on a page leads: into the page's own Space; from an
 * all-Spaces or personal page a list opens over all Spaces, and only what
 * exists in one Space alone falls back to `fallbackSpaceId`.
 */
export function pagePath(activeSpaceId: string | null, fallbackSpaceId: string | null, to: string): string {
  return spacePath(activeSpaceId ?? (isAllSpacesPath(to) ? null : fallbackSpaceId), to)
}

/** An address inside the app with more parameters; those without a value are left out. */
export function withQuery(path: string, fields: Record<string, string | undefined>): string {
  const url = new URL(path, window.location.origin)
  for (const [name, value] of Object.entries(fields)) if (value) url.searchParams.set(name, value)
  return url.pathname + url.search
}

/** Instead of a Space's id: the person's list over every Space they are in. */
export const ALL_SPACES = 'all'

/** The page that asks which Space to open something in that exists in one Space alone. */
export function chooseSpaceHref(to: string): string {
  return `/choose-space?${new URLSearchParams({ to })}`
}

/** From outside a Space, where a page of one Space alone opens: the one Space there is, else asking which. */
export function spaceOnlyHref(spaces: readonly { id: string }[], to: string): string {
  return spaces.length === 1 ? spacePath(spaces[0].id, to) : chooseSpaceHref(to)
}

/**
 * The page of one Room conversation. A Room lives inside its Project's shell (there is no global
 * Rooms route), so a conversation whose Project is not shown to this person has no page: null.
 */
export function roomConversationPath(projectId: string | null | undefined, roomId: string, conversationId: string): string | null {
  if (!projectId) return null
  return `/projects/${encodeURIComponent(projectId)}/rooms?room=${encodeURIComponent(roomId)}&conversation=${encodeURIComponent(conversationId)}`
}
