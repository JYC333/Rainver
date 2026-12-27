import {useCallback, useEffect, useRef, useState} from 'react'
import type {OperationOutput} from '@rainver/protocol'
import {queryOperation} from '../../api/client'
import {useSpace} from '../../contexts/SpaceContext'
import {registerInMemoryResidue, sessionEpoch} from '../../lib/sessionResidue'
import {bundledOperationPlugins} from './manifestCatalog'
import {onPluginStateChanged} from './pluginStateEvents'

export type ProjectPluginBindings = OperationOutput<'official_plugin.project_binding.list'>
const CHANGED = 'rainver:project-plugin-bindings-changed'

/** Whether any bundled package needs a Project binding; without one, nothing mounts this hook or asks the server. */
export const hasProjectBoundPlugins = () => bundledOperationPlugins.some(p => p.manifest.project_binding === 'required')
export const isProjectBound = (pluginId: string) => bundledOperationPlugins.some(p => p.manifest.id === pluginId && p.manifest.project_binding === 'required')

/** Tell every mounted reader of this Project's bindings to read them again. */
export function announceProjectPluginBindingsChanged(projectId: string) {
  window.dispatchEvent(new CustomEvent(CHANGED, {detail: {projectId}}))
}

/** Subscribe to binding changes announced for one Project; returns the unsubscribe. */
export function onProjectPluginBindingsChanged(projectId: string, listener: (event: Event) => void): () => void {
  const changed = (event: Event) => { if ((event as CustomEvent<{projectId?: string}>).detail?.projectId === projectId) listener(event) }
  window.addEventListener(CHANGED, changed)
  return () => window.removeEventListener(CHANGED, changed)
}

type BindingRead = {
  request: ReturnType<typeof queryOperation<'official_plugin.project_binding.list'>>
  controller: AbortController
  readers: Set<AbortSignal>
  event?: Event
}
const pending = new Map<string, BindingRead>()
registerInMemoryResidue(() => {
  for (const read of pending.values()) read.controller.abort()
  pending.clear()
})

// Navigation, the settings card and a mounted plugin slot share only an in-flight
// read. A change event starts a fresh read for all listeners handling that event.
// The read it replaces still answers whoever waits for it: to them an abort would be
// a failure, and a plugin slot would drop its view until its next poll.
export function readProjectPluginBindings(projectId: string, spaceId: string, userId: string | null | undefined,
  signal: AbortSignal, event?: Event) {
  const key = JSON.stringify([sessionEpoch(), userId, spaceId, projectId])
  let read = pending.get(key)
  if (!read || (event && event !== read.event)) {
    const controller = new AbortController()
    const request = queryOperation('official_plugin.project_binding.list', { project_id: projectId }, { spaceId, signal: controller.signal })
    read = { request, controller, event, readers: new Set() }
    pending.set(key, read)
  }
  const shared = read
  shared.readers.add(signal)
  const release = () => {
    signal.removeEventListener('abort', release)
    shared.readers.delete(signal)
    if (shared.readers.size) return
    if (pending.get(key) === shared) pending.delete(key)
    if (signal.aborted) shared.controller.abort()
  }
  signal.addEventListener('abort', release, { once: true })
  return shared.request.finally(release)
}

/**
 * One Project's plugin bindings as the server reports them for this person.
 * The server stays the authority: entries render only for `effective` items,
 * and every operation is checked again. A refusal or failure shows nothing.
 */
export function useProjectPluginBindings(projectId: string | null) {
  const {userId, activeSpaceId, preferredSpaceId} = useSpace()
  const spaceId = activeSpaceId ?? preferredSpaceId ?? ''
  const scope = `${userId}:${spaceId}:${projectId}`
  const activeRead = useRef<AbortController | null>(null)
  const [state, setState] = useState<{scope: string; data: ProjectPluginBindings | null; failed: boolean}>({scope: '', data: null, failed: false})
  const refresh = useCallback((event?: Event) => {
    if (!projectId || !spaceId) return
    activeRead.current?.abort()
    const controller = new AbortController()
    activeRead.current = controller
    const {signal} = controller
    const epoch = sessionEpoch()
    readProjectPluginBindings(projectId, spaceId, userId, signal, event)
      .then(result => {
        if (signal.aborted || epoch !== sessionEpoch()) return
        setState({scope, data: 'status' in result && result.status === 'succeeded' ? result.data : null, failed: !('status' in result && result.status === 'succeeded')})
      })
      .catch(() => {
        if (signal.aborted || epoch !== sessionEpoch()) return
        setState({scope, data: null, failed: true})
      })
  }, [projectId, spaceId, userId, scope])
  useEffect(() => {
    refresh()
    const unsubscribe = projectId ? onProjectPluginBindingsChanged(projectId, refresh) : () => {}
    // Enabling or disabling a package changes which bindings are effective, as a binding change does.
    const unsubscribeState = onPluginStateChanged(refresh)
    window.addEventListener('focus', refresh)
    return () => { activeRead.current?.abort(); unsubscribe(); unsubscribeState(); window.removeEventListener('focus', refresh) }
  }, [refresh, projectId])
  useEffect(() => registerInMemoryResidue(() => { activeRead.current?.abort(); setState({scope: '', data: null, failed: false}) }), [])
  const current = state.scope === scope ? state : {scope, data: null, failed: false}
  const isBound = useCallback((pluginId: string) => current.data?.items.some(i => i.plugin_id === pluginId && i.effective) ?? false, [current.data])
  return {bindings: current.data, failed: current.failed, loading: !current.data && !current.failed, isBound}
}
