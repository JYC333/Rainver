import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReadingPage, ReadingStateRequest } from '@rainver/protocol'
import { sessionEpoch } from '../../lib/sessionResidue'
import { informationDigestsApi } from '../../api/client'
import { ApiRequestError } from '../../api/transport'

function isTransient(failure: unknown) {
  return failure instanceof TypeError ||
    (failure instanceof ApiRequestError && failure.status >= 500 && failure.status < 600)
}

export type ReadingTopicFilter = { id: string; selection: 'important' | 'all' }

/** Transports server pages; never derives membership, grouping, counts or cursors.
 * A topic filter is part of every request and cursor, like view and search. */
export function useReading(spaceId: string | null, projectId?: string, view: 'pending' | 'read' | 'all' = 'pending', q = '', limit = 30, topic?: ReadingTopicFilter, sort: 'newest' | 'oldest' = 'newest', favorite?:'only', origin?: 'following' | 'material' | 'supply') {
  const topicId = topic?.id
  const topicSelection = topic ? topic.selection : undefined
  const key = JSON.stringify([spaceId, projectId, view, q, limit, topicId, topicSelection, sort, favorite, origin])
  const current = useRef(key)
  current.current = key
  const generation = useRef(0)
  const mutation = useRef(0)
  const mutationOwner = useRef<{ spaceId: string; projectId?: string; epoch: number } | null>(null)
  const failedWindow = useRef<{ key: string; size: number } | null>(null)
  const retainedWindow = useRef<{ key: string; epoch: number } | null>(null)
  const transport = useRef<{ controller: AbortController; key: string; size: number } | null>(null)
  const [result, setResult] = useState<{ key: string; page: ReadingPage } | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [writeError, setWriteError] = useState<unknown>(null)
  const [busy, setBusy] = useState(false)
  const page = result?.key === key ? result.page : null
  const load = useCallback(async (cursor?: string, windowSize?: number, loadedSize = 0) => {
    transport.current?.controller.abort()
    const controller = new AbortController()
    transport.current = { controller, key, size: loadedSize + (windowSize ?? limit) }
    const request = ++generation.current
    const epoch = sessionEpoch()
    if (!spaceId) return
    const active = () => !controller.signal.aborted && current.current === key && request === generation.current && epoch === sessionEpoch()
    const preserveWindow = retainedWindow.current?.key === key && retainedWindow.current.epoch === epoch
    failedWindow.current = null
    setLoading(true); setError(null)
    // A successful write revalidates the existing window in place. All
    // other first-page reads (including preference changes) drop stale content.
    if (!cursor) setWriteError(null)
    if (!cursor && windowSize === undefined) setResult(null)
    try {
      const wanted = windowSize ?? limit
      const read = (size: number, after?: string) => informationDigestsApi.reading(
        spaceId, { favorite, view, q: q || undefined, limit: size, cursor: after, topic: topicId, topic_selection: topicSelection, sort: sort === 'newest' ? undefined : sort, origin: projectId ? origin : undefined }, projectId, { signal: controller.signal },
      )
      let next = await read(Math.min(100, wanted), cursor)
      if (!active()) return
      // The API caps each page at 100. Re-walk a larger loaded window using
      // only its fresh opaque cursors; publish atomically after every page passes.
      while (windowSize !== undefined && next.items.length < wanted && next.next_cursor) {
        const following = await read(Math.min(100, wanted - next.items.length), next.next_cursor)
        if (!active()) return
        next = { ...following, items: [...next.items, ...following.items] }
        if (following.items.length === 0) break
      }
      if (!cursor && preserveWindow) retainedWindow.current = null
      setResult(previous => ({ key, page: cursor && previous?.key === key
        ? { ...next, items: [...previous.page.items, ...next.items] } : next }))
    } catch (failure) {
      if (!active()) return
      const transient = isTransient(failure)
      if (transient && windowSize !== undefined) failedWindow.current = { key, size: windowSize }
      // Keep unaffected rows during transient pagination or a refresh that preserves the snapshot.
      if (!transient || (!cursor && !preserveWindow)) {
        if (preserveWindow) retainedWindow.current = null
        setResult(null)
      }
      setError(failure)
    } finally {
      if (transport.current?.controller === controller) transport.current = null
      if (active()) setLoading(false)
    }
  }, [spaceId, projectId, view, q, limit, topicId, topicSelection, sort, favorite, origin, key])
  useEffect(() => {
    const owner = mutationOwner.current
    retainedWindow.current = null
    setResult(null); setError(null)
    setBusy(!!owner && owner.spaceId === spaceId && owner.projectId === projectId && owner.epoch === sessionEpoch())
    void load()
    return () => { generation.current++; mutation.current++; transport.current?.controller.abort() }
  }, [load, spaceId, projectId])
  const refreshWindow = Math.max(limit, page?.items.length ?? 0)
  const currentRefresh = useRef<{
    spaceId: string | null
    projectId?: string
    key: string
    windowSize: () => number
    loadWindow: (size: number) => Promise<void>
  } | null>(null)
  useLayoutEffect(() => {
    currentRefresh.current = {
      spaceId, projectId, key,
      windowSize: () => {
        const pending = transport.current
        const failed = failedWindow.current
        return Math.max(refreshWindow, pending?.key === key ? pending.size : 0, failed?.key === key ? failed.size : 0)
      },
      loadWindow: size => load(undefined, size),
    }
    return () => { currentRefresh.current = null }
  }, [spaceId, projectId, key, load, refreshWindow])
  const change = async (itemId: string, body: ReadingStateRequest) => {
    const initial = currentRefresh.current
    if (!spaceId || current.current !== key || initial?.key !== key) return 'retry' as const
    const epoch = sessionEpoch()
    const pending = mutationOwner.current
    if (pending?.spaceId === spaceId && pending.projectId === projectId && pending.epoch === epoch) return 'retry' as const
    const windowSize = initial.windowSize()
    const owner = { spaceId, projectId, epoch }
    mutationOwner.current = owner
    transport.current?.controller.abort()
    const request = ++generation.current
    const action = ++mutation.current
    failedWindow.current = null
    setBusy(true); setLoading(false); setError(null); setWriteError(null)
    try {
      // Do not abort mutations: a transport cancellation cannot undo a write.
      await informationDigestsApi.readingState(spaceId, itemId, body, projectId)
      const target = currentRefresh.current
      if (epoch === sessionEpoch() && target?.key === current.current && target.spaceId === spaceId && target.projectId === projectId) {
        await target.loadWindow(request === generation.current ? windowSize : target.windowSize())
      }
      return current.current === key && action === mutation.current && epoch === sessionEpoch() ? 'applied' as const : 'retry' as const
    } catch (failure) {
      const target = currentRefresh.current
      if (mutationOwner.current === owner && epoch === sessionEpoch() && target?.spaceId === spaceId && target.projectId === projectId) {
        if (current.current === key && request === generation.current) {
          if (isTransient(failure)) failedWindow.current = { key, size: windowSize }
          setResult(null)
          setError(failure)
        } else {
          setWriteError(failure)
        }
      }
      return failure instanceof ApiRequestError && [401, 403, 404].includes(failure.status) ? 'denied' as const : 'retry' as const
    } finally {
      if (mutationOwner.current === owner) {
        mutationOwner.current = null
        if (currentRefresh.current && epoch === sessionEpoch()) setBusy(false)
      }
    }
  }
  const revalidateRejectedItem = (itemId: string) => {
    retainedWindow.current = { key, epoch: sessionEpoch() }
    setResult(previous => previous?.key === key ? {
      key, page: { ...previous.page, items: previous.page.items.filter(item => item.source_item_id !== itemId) },
    } : previous)
    return load(undefined, currentRefresh.current?.windowSize() ?? refreshWindow)
  }
  return { page, loading, revalidateRejectedItem, error: error ?? writeError, busy, retry: () => {
    if (error == null && writeError != null) return load(undefined, currentRefresh.current?.windowSize() ?? refreshWindow)
    const window = failedWindow.current
    return error && window?.key === key ? load(undefined, window.size) : load(error ? page?.next_cursor ?? undefined : undefined, undefined, error ? page?.items.length : undefined)
  }, reload: () => load(), /** Loads the first `size` rows (returning to a list that had more pages open). */ loadWindow: (size: number) => load(undefined, size), refresh: (options?: { retainOnTransientFailure: boolean }) => {
    if (options?.retainOnTransientFailure) retainedWindow.current = { key, epoch: sessionEpoch() }
    return load(undefined, currentRefresh.current?.windowSize() ?? refreshWindow)
  }, more: () => {
    const retained = retainedWindow.current
    const failed = failedWindow.current
    if (retained?.key === key && retained.epoch === sessionEpoch() && failed?.key === key) {
      return load(undefined, failed.size)
    }
    return page?.next_cursor ? load(page.next_cursor, undefined, page.items.length) : Promise.resolve()
  }, change }
}
