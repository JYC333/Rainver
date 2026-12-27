import { railItemAvailable, stripSpacePrefix, type RailItem } from './navigation'
import { isAllSpacesPath, isSpaceOnlyPath, spaceOnlyHref, spacePath } from './spacePath'
import type { SpaceWithMembership } from '../types/api'

/** Personal pages that show every Space and can be narrowed to one with `?space=`. */
const FILTERABLE = ['/agent-work', '/information', '/my-agents']

const trimmed = (pathname: string) => pathname.replace(/\/+$/, '') || '/'

function filteredPath(path: string, spaceId: string | null) {
  return spaceId ? `${path}?${new URLSearchParams({ space: spaceId })}` : path
}

export function informationSceneHref(pathname: string, params: URLSearchParams, spaceId: string | null) {
  return trimmed(pathname) === '/information'
    ? '/information' + (params.size ? `?${params}` : '')
    : filteredPath('/information', pathname.startsWith('/spaces/') ? spaceId : null)
}

export function shellSpaceFilter(pathname: string, search: string) {
  return FILTERABLE.includes(trimmed(pathname)) ? new URLSearchParams(search).get('space') : null
}

/**
 * Notes show their list beside the open note. A note's address names its own
 * Space; this mark in the history entry says the list beside it is over all of
 * them, so a reload or going back keeps both. A shared link carries no mark.
 */
export const NOTES_ALL_SPACES = { notesAllSpaces: true } as const
export function notesOverAllSpaces(pathname: string, state: unknown) {
  return stripSpacePrefix(pathname).startsWith('/knowledge/notes/') && (state as { notesAllSpaces?: boolean } | null)?.notesAllSpaces === true
}

/** Every page outside a Space is over all of them, unless its own filter names one Space or one Project. */
export function shellShowsAllSpaces(pathname: string, search: string, state?: unknown) {
  if (pathname.startsWith('/spaces/')) return notesOverAllSpaces(pathname, state)
  const params = new URLSearchParams(search)
  return !(FILTERABLE.includes(trimmed(pathname)) && (params.has('space') || params.get('project')))
}

export interface NavigationScope {
  /** The Space the page is narrowed to; undefined over all Spaces. */
  space?: SpaceWithMembership
  spaces: readonly SpaceWithMembership[]
  allSpaces: boolean
  /** The address names a Space the person is not in: nothing may quietly lead to another one. */
  unavailableSpace?: boolean
}

function meetsRole(item: RailItem, space: SpaceWithMembership) {
  return !item.requiresSpaceAdmin || space.role === 'owner' || space.role === 'admin'
}

/** Whether one Space offers this entry to the person. */
export function offeredIn(item: RailItem, space: SpaceWithMembership) {
  return railItemAvailable(item, space) && meetsRole(item, space)
}

/**
 * Where an entry leads from the current scope. Over all Spaces a list opens
 * over all Spaces when any of them offers it, and an entry that exists in one
 * Space alone goes to that Space when only one offers it, else asks which.
 */
export function railHref(item: RailItem, { space, spaces, allSpaces, unavailableSpace }: NavigationScope) {
  if (FILTERABLE.includes(item.to)) return unavailableSpace ? null : filteredPath(item.to, allSpaces ? null : space?.id ?? null)
  if (item.scope !== 'space') return item.to
  if (unavailableSpace) return null
  if (!allSpaces) return space && offeredIn(item, space) ? spacePath(space.id, item.to) : null
  const offering = spaces.filter(candidate => offeredIn(item, candidate))
  if (!offering.length) return null
  if (isAllSpacesPath(item.to)) return item.to
  return spaceOnlyHref(offering, item.to)
}

/** Over all Spaces, an entry that is not itself an all-Spaces page must say it asks for one. */
export function asksForSpace(item: RailItem, scope: NavigationScope) {
  return railHref(item, scope)?.startsWith('/choose-space') ?? false
}

/** The list a page belongs to: `/tasks/42` → `/tasks`, `/knowledge/wiki/x` → `/knowledge/wiki`. */
function listOf(logical: string): string | null {
  for (let path = trimmed(logical); path !== '/' && path; path = path.slice(0, path.lastIndexOf('/'))) {
    if (isAllSpacesPath(path) || isSpaceOnlyPath(path)) return path
  }
  return null
}

// Only objects inherit the browsing scope. An explicit list or a page
// that asks for a Space (including a reading goal) has its own scope.
export function isObjectPage(logical: string) {
  const page = trimmed(logical)
  const list = listOf(page)
  return list ? list !== page && isAllSpacesPath(list) : /^\/(agents|runs|jobs)\/[^/]+/.test(page)
}

/** Filters that mean the same in every Space. An object's id, a page position and a cursor belong to one Space. */
const PORTABLE = ['status', 'view', 'q', 'sort', 'type', 'urgency', 'expired', 'favorite', 'created_by', 'since', 'date', 'mine', 'tab', 'calendar_view', 'kind', 'priority', 'risk', 'manage', 'source_type', 'artifact_type', 'visibility']

function withPortable(path: string, search: string) {
  const from = new URLSearchParams(search)
  const kept = new URLSearchParams()
  for (const key of PORTABLE) for (const value of from.getAll(key)) kept.append(key, value)
  // My Agents' `source` is a kind of Agent; elsewhere it names one Source or Space.
  if (path === '/my-agents' && from.get('source')) kept.set('source', from.get('source')!)
  // Memory's `scope=agent` is a filter; the Projects list once used `scope=all` to mean every Space.
  if (path === '/memory' && from.get('scope') === 'agent') kept.set('scope', 'agent')
  return kept.size ? `${path}?${kept}` : path
}

/**
 * The same list in another scope. An object belongs to its own Space, so its
 * page leads to its list; filters that mean the same everywhere are kept.
 */
export function spaceSwitchHref(pathname: string, search: string, target: SpaceWithMembership | undefined) {
  const logical = trimmed(stripSpacePrefix(pathname))
  const narrowed = (path: string) => {
    if (!target) return withPortable(path, trimmed(pathname) === path ? search : '')
    const params = new URLSearchParams(withPortable(path, trimmed(pathname) === path ? search : '').split('?')[1])
    params.set('space', target.id)
    return `${path}?${params}`
  }
  if (FILTERABLE.includes(logical)) return narrowed(logical)
  if (logical === '/runs' || logical.startsWith('/runs/')) return narrowed('/agent-work')
  if (logical === '/choose-space' && target) {
    const to = new URLSearchParams(search).get('to')
    if (to?.startsWith('/') && !to.startsWith('//')) return spacePath(target.id, to)
  }
  const list = listOf(logical)
  if (!list && (logical === '/agents' || logical.startsWith('/agents/'))) return narrowed('/my-agents')
  if (list && target) return spacePath(target.id, withPortable(list, search))
  if (list && isAllSpacesPath(list)) return withPortable(list, search)
  if (!target) {
    if (list === '/sources' || list === '/library/reading/goals') return '/information'
    if (list && ['/skills', '/data-packs', '/agents/roles', '/agents/new'].includes(list)) return '/my-agents'
    return '/home'
  }
  return spacePath(target.id, '/today')
}
