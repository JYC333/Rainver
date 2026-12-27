import {useSpace} from '../../contexts/SpaceContext'
import {registerInMemoryResidue,sessionEpoch} from '../../lib/sessionResidue'
import {isTabShown,onTabReturn} from '../../lib/tabReturn'
import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import type { OfficialPluginEffectiveMap } from '@rainver/protocol'
import { pluginsApi } from '../../api/client'
import i18n from '../../i18n'
import { MODULE_REGISTRY, modulesWithEffectivePlugins, type Module } from '../registry'
import { onPluginStateChanged } from './pluginStateEvents'

type EffectivePluginMap = OfficialPluginEffectiveMap

interface UseEffectivePluginsResult {
  plugins: EffectivePluginMap
  loading: boolean
  error: string | null
  refresh: () => void
  isEnabled: (pluginId: string) => boolean
  isVisible: (pluginId: string) => boolean
}

/** What the last read answered: the state of each Space the person was in. `null` before the first answer. */
interface ReadState { spaces: ReadonlyMap<string, EffectivePluginMap> | null; loading: boolean; error: string | null }
const INITIAL: ReadState = { spaces: null, loading: true, error: null }
const NONE: EffectivePluginMap = {}

/**
 * One read per signed-in session (epoch) and person, of every Space they are in
 * at once, shared by every mounted reader (the Shell rail, Project navigation
 * and plugin slots) whichever Spaces they show. A response is applied only for
 * the person and the read that asked for it; a newer read, a change of
 * memberships, an unmount of the last reader or a sign-out makes it stale.
 */
interface Scope {
  userId: string
  state: ReadState
  listeners: Set<() => void>
  /** The memberships the page last knew, as one text; null until it knows them. */
  members: string | null
  /** Advanced for every read that supersedes the one in flight. */
  generation: number
  request: Promise<void> | null
  /** Session epoch the read in flight began in; a later session never joins it. */
  requestEpoch: number
  /** A change came while the tab was hidden: read when it returns, whatever is in flight. */
  owed: boolean
  stop: (() => void) | null
}

const scopes = new Map<string, Scope>()

function publish(scope: Scope, state: ReadState) {
  scope.state = state
  for (const listener of [...scope.listeners]) listener()
}

/** Join the read in flight unless `fresh` asks for one that starts after now. */
function read(scope: Scope, fresh = false): Promise<void> {
  const epoch = sessionEpoch()
  if (scope.request && !fresh && scope.requestEpoch === epoch) return scope.request
  scope.owed = false
  const generation = ++scope.generation
  const current = () => generation === scope.generation && epoch === sessionEpoch() && scopes.get(scope.userId) === scope
  if (!scope.state.loading || scope.state.error) publish(scope, { ...scope.state, loading: true, error: null })
  const request = pluginsApi.effectiveBySpace()
    .then(data => { if (current()) publish(scope, { spaces: new Map(data.spaces.map(space => [space.space_id, space.plugins])), loading: false, error: null }) })
    .catch((err: unknown) => {
      if (current()) publish(scope, { spaces: new Map(), loading: false,
        error: err instanceof Error ? err.message : i18n.t('management_ui.plugins.state_load_failed') })
    })
    .finally(() => { if (scope.request === request) scope.request = null })
  scope.request = request
  scope.requestEpoch = epoch
  return request
}

/** Something changed: what is in flight may predate it. A hidden tab reads it on its return. */
function changed(scope: Scope) {
  if (isTabShown()) void read(scope, true)
  else scope.owed = true
}

function scopeFor(userId: string): Scope {
  let scope = scopes.get(userId)
  if (!scope) {
    scope = { userId, state: INITIAL, listeners: new Set(), members: null, generation: 0, request: null, requestEpoch: -1, owed: false, stop: null }
    scopes.set(userId, scope)
  }
  return scope
}

function forget(scope: Scope) {
  scope.stop?.()
  scope.stop = null
  scope.generation++
  scope.request = null
  if (scopes.get(scope.userId) === scope) scopes.delete(scope.userId)
}

/**
 * The person joined or left a Space: what was read for a Space they left goes at
 * once, and one they joined is read now. The first memberships a page learns are
 * those its own first read already answers for.
 */
function membershipsKnown(scope: Scope, members: string) {
  const before = scope.members
  scope.members = members
  if (before === null || before === members) return
  const ids = new Set(JSON.parse(members) as string[])
  if (scope.state.spaces) publish(scope, { ...scope.state, spaces: new Map([...scope.state.spaces].filter(([id]) => ids.has(id))) })
  changed(scope)
}

function subscribe(scope: Scope, listener: () => void): () => void {
  // A reader can render a scope and subscribe after the previous reader let it go.
  if (!scopes.has(scope.userId)) scopes.set(scope.userId, scope)
  scope.listeners.add(listener)
  // A reader mounting after the first read settled reuses it; a failure, or a
  // read abandoned when the last reader left, is read again.
  if (!scope.request && (!scope.state.spaces || scope.state.error || scope.state.loading)) void read(scope)
  if (!scope.stop) {
    // One set of triggers for the person, however many readers and Spaces share it. A hidden tab asks nothing until it returns.
    const refresh = () => { if (isTabShown()) void read(scope, scope.owed) }
    const stopReturn = onTabReturn(refresh)
    const unsubscribe = onPluginStateChanged(() => changed(scope))
    const timer = window.setInterval(refresh, 30000)
    scope.stop = () => { stopReturn(); unsubscribe(); window.clearInterval(timer) }
  }
  return () => {
    scope.listeners.delete(listener)
    // A StrictMode or route remount resubscribes in the same task.
    queueMicrotask(() => { if (scope.listeners.size === 0) forget(scope) })
  }
}

// Sign-out, a 401 and another tab's sign-out: nothing read for that session
// stays visible, and its read in flight is never applied or joined. No read
// starts here — a reader still mounted reads again on its next trigger, as
// before, rather than answering a sign-out with another refused request.
registerInMemoryResidue(() => {
  for (const scope of scopes.values()) {
    scope.generation++
    scope.request = null
    publish(scope, INITIAL)
  }
})

/** The shared state of the signed-in person, only for Spaces the page does not know them to have left. */
function useScope(observe: boolean) {
  const { userId, spaces, spacesLoading, spacesError } = useSpace()
  const members = !spaces || spacesLoading || spacesError === 'failed' ? null : JSON.stringify(spaces.map(space => space.id).sort())
  const scope = useMemo(() => scopeFor(userId), [userId])
  const listen = useCallback((listener: () => void) => observe ? subscribe(scope, listener) : () => {}, [scope, observe])
  const state = useSyncExternalStore(listen, () => scope.state)
  useEffect(() => { if (observe && members !== null) membershipsKnown(scope, members) }, [scope, observe, members])
  const answered = useMemo(() => {
    if (!state.spaces || members === null) return state.spaces ?? new Map<string, EffectivePluginMap>()
    const ids = new Set(JSON.parse(members) as string[])
    return new Map([...state.spaces].filter(([id]) => ids.has(id)))
  }, [state.spaces, members])
  return { scope, state, answered }
}

/** Over no one Space: a plugin is on where any of the person's Spaces has it on. */
function anywhere(spaces: ReadonlyMap<string, EffectivePluginMap>): EffectivePluginMap {
  const merged: EffectivePluginMap = {}
  for (const plugins of spaces.values()) {
    for (const [id, plugin] of Object.entries(plugins)) if (!merged[id]?.enabled) merged[id] = plugin
  }
  return merged
}

/**
 * Fetches effective plugin state from GET /api/v1/me/plugins/effective and
 * exposes one Space's as a map keyed by plugin_id.
 *
 * The frontend is NOT the source of truth for plugin enabled state.
 * This hook bridges the static MODULE_REGISTRY with the backend control plane.
 *
 * Usage:
 *   const { isEnabled, isVisible, loading } = useEffectivePlugins()
 *   const showDiary = isEnabled('diary')
 */
export function useEffectivePlugins(observe = true, spaceOverride?: string | null): UseEffectivePluginsResult {
  const { activeSpaceId, preferredSpaceId } = useSpace()
  const { scope, state, answered } = useScope(observe)
  // An explicit null is no one Space (a page over all of them).
  const space = spaceOverride === undefined ? activeSpaceId ?? preferredSpaceId ?? null : spaceOverride
  const plugins = useMemo(() => space === null ? anywhere(answered) : answered.get(space) ?? NONE, [answered, space])
  const refresh = useCallback(() => { void read(scope, true) }, [scope])

  const isEnabled = useCallback((pluginId: string): boolean => plugins[pluginId]?.enabled ?? false, [plugins])
  const isVisible = useCallback((pluginId: string): boolean => plugins[pluginId]?.visible ?? true, [plugins])

  return { plugins, loading: state.loading || !state.spaces, error: state.error, refresh, isEnabled, isVisible }
}

/**
 * Each of several Spaces' official modules, for navigation over all Spaces: a
 * module one Space enables is offered there whichever Space was opened last.
 */
export function useModulesBySpace(spaceIds: readonly string[]): ReadonlyMap<string, Module[]> {
  const { answered } = useScope(spaceIds.length > 0)
  const ids = JSON.stringify(spaceIds)
  return useMemo(() => new Map((JSON.parse(ids) as string[]).map(id =>
    [id, modulesWithEffectivePlugins(MODULE_REGISTRY, answered.get(id) ?? NONE)])), [ids, answered])
}

interface UseEffectiveModulesResult {
  modules: Module[]
  refresh: () => void
}

export function useEffectiveModules(spaceId?: string | null): UseEffectiveModulesResult {
  const { plugins, refresh } = useEffectivePlugins(true, spaceId)
  const modules = useMemo(
    () => modulesWithEffectivePlugins(MODULE_REGISTRY, plugins),
    [plugins],
  )
  return { modules, refresh }
}
