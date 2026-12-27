import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import { namedConversations, type AgentAttentionPage, type AgentAttentionQueryInput, type AgentAttentionReadState, type AgentWorkItem } from '@rainver/protocol'
import { useAttention, useOptionalAttention } from './AgentAttentionProvider'
import { PERSONAL_QUERY, queryKey } from './attentionStore'
import type { WindowQuery } from './attentionWindows'
import { conversationKey } from './conversationStatusStore'
export { failureKind } from './attentionStore'

/** All aggregate reads belong to the Shell provider; filters never affect its personal feed. */
export function useAgentWorkList(query: AgentAttentionQueryInput) {
  useAttention()
  return useOptionalAgentWorkList(query)
}

const EMPTY_STATE = { page: null, error: null, loading: false }
/** Read-only consumers can also render outside the authenticated Shell. */
export function useOptionalAgentWorkList(query: WindowQuery, enabled = true) {
  const context = useOptionalAttention()
  const store = enabled ? context?.store : undefined
  const key = queryKey(query)
  const entry = useMemo(() => store?.entry(key), [store, key])
  const subscribe = useCallback((listener: () => void) => { entry?.listeners.add(listener); return () => { entry?.listeners.delete(listener) } }, [entry])
  const state = useSyncExternalStore(subscribe, () => entry?.state ?? EMPTY_STATE)
  useEffect(() => {
    if (!store || !entry) return
    store.entries.set(key, entry)
    // A second subscriber can reuse an in-flight read. Only real invalidations
    // should schedule a second read after that request settles.
    if (!entry.state.loading && store.isMissing(entry)) void store.refresh(entry)
    return () => { if (key !== PERSONAL_QUERY) queueMicrotask(() => { if (entry.listeners.size === 0 && store.entries.get(key) === entry) { clearTimeout(entry.timer); entry.request?.abort(); entry.token++; store.entries.delete(key) } }) }
  }, [store, entry, key])
  const refresh = useCallback((cursor?: string) => {
    if (!store || !entry || cursor && entry.state.loading) return Promise.resolve()
    return store.refresh(entry, cursor, true)
  }, [store, entry])
  const update = useCallback((workKey: string, next: AgentAttentionReadState, spaceId?: string) => store?.update(workKey, next, spaceId), [store])
  return { ...state, refresh, update }
}

const idle = () => () => {}
/** Everything this tab knows of works and conversations. `revision` moves whenever any of it does. */
export function useAttentionEvidence() {
  const store = useOptionalAttention()?.store
  const revision = useSyncExternalStore(store?.observe ?? idle, () => store?.revision ?? 0)
  return { store, revision }
}

/**
 * A mounted window as its rows show it (`AttentionStore.shown`): every surface
 * that lists works by group, or counts them, takes the page from here. The
 * window follows every conversation its loaded works name, a Task's as well as
 * a row's own, also of a work that is out of its group just now and may come
 * back. What a page or frame has said of them is not asked for again.
 */
export function useShownPage(page: AgentAttentionPage | null, query: WindowQuery): AgentAttentionPage | null {
  const { store, revision } = useAttentionEvidence()
  const window = queryKey(query)
  const shown = useMemo(() => store && page ? store.shown(page, JSON.parse(window) as WindowQuery) : page,
    [store, page, window, revision]) // eslint-disable-line react-hooks/exhaustive-deps -- `revision` is what the store's own content changes by
  const keys = useMemo(() => JSON.stringify(namedConversations([...page?.items ?? [], ...shown?.items ?? []]).map(({ space_id, session_id }) => conversationKey(space_id, session_id)).sort()), [page, shown])
  // One that stays named is followed on: it has not left the screen because others came or went.
  const following = useMemo(() => new Map<string, () => void>(), [store]) // eslint-disable-line react-hooks/exhaustive-deps -- each store's own
  useEffect(() => {
    const named = new Set(store ? JSON.parse(keys) as string[] : [])
    for (const key of named) if (!following.has(key)) following.set(key, store!.statuses.watch(key, () => {}))
    for (const [key, leave] of following) if (!named.has(key)) { leave(); following.delete(key) }
  }, [store, following, keys])
  useEffect(() => () => { for (const leave of following.values()) leave(); following.clear() }, [following])
  return shown
}

/** One work as every list shows it (`AttentionStore.work`), for a row or for a work read on its own. */
export function useShownWork(item: AgentWorkItem): AgentWorkItem {
  const { store, revision } = useAttentionEvidence()
  return useMemo(() => store?.work(item) ?? item, [store, item, revision]) // eslint-disable-line react-hooks/exhaustive-deps -- as above
}
