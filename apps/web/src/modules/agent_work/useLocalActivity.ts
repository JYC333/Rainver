import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import { useOptionalAttention } from './AgentAttentionProvider'
import type { LocalActivity, LocalActivityContext, LocalActivityHandle, LocalActivityStart } from './localActivity'

const NONE: readonly LocalActivity[] = []
const NOOP: LocalActivityHandle = { confirm: () => {}, end: () => {} }
const noSubscription = () => () => {}

/**
 * For a sender or command owner: start a row hint for a request. A request
 * still pending when its surface unmounts (or changes destination and so
 * remounts) ends its hint; a confirmed one stays until the projection shows it.
 * Outside the authenticated Shell this does nothing.
 */
export function useLocalActivityReporter() {
  const store = useOptionalAttention()?.activity
  const pending = useRef(new Set<LocalActivityHandle>())
  useEffect(() => () => {
    for (const handle of pending.current) handle.end()
    pending.current.clear()
  }, [store])
  return useCallback((start: LocalActivityStart): LocalActivityHandle => {
    if (!store) return NOOP
    const handle = store.begin(start)
    pending.current.add(handle)
    return {
      confirm: result => { pending.current.delete(handle); handle.confirm(result) },
      end: () => { pending.current.delete(handle); handle.end() },
    }
  }, [store])
}

/** For row renderers: every hint this tab currently holds. */
export function useLocalActivities(): readonly LocalActivity[] {
  const store = useOptionalAttention()?.activity
  return useSyncExternalStore(store?.subscribe ?? noSubscription, store?.getSnapshot ?? (() => NONE))
}

/** Rows report which hints their own window has caught up with, after rendering. */
export function useSettleLocalActivity(context: LocalActivityContext, ids: readonly number[]) {
  const store = useOptionalAttention()?.activity
  const key = ids.join(',')
  useEffect(() => {
    if (store && key) store.settle(context, key.split(',').map(Number))
  }, [store, context, key])
}
