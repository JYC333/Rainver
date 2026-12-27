import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AgentAttentionReason, AgentAttentionRun, AgentWorkItem } from '@rainver/protocol'
import type { WindowQuery } from './attentionWindows'
import type { WorkMarks } from './conversationFacts'
import { failureKind } from './attentionStore'
import { reasonSession } from './pageConversations'
import { useAttentionEvidence, useOptionalAgentWorkList } from './useAgentWorkList'

/** Distinct works, so a Task replying in several conversations counts once. */
export type NodeCounts = { needs: number; unread: number }
export type DirectoryBucket = { kind: 'project'; projectId: string } | { kind: 'direct' }

/** What the directory needs of one Space beyond each row's status, which every list reads from `conversationStatusStore.ts`. */
export type SpaceAttention = {
  /** Session-owned works, so opening that conversation keeps its reasons, reading and controls. */
  sessionWork: ReadonlyMap<string, AgentWorkItem>
  /** Projected Runs of each conversation, for exact command feedback. */
  sessionRuns: ReadonlyMap<string, AgentAttentionRun[]>
  /** Reasons that belong to each conversation (its questions, its Runs' decisions). */
  sessionReasons: ReadonlyMap<string, AgentAttentionReason[]>
  /** Whether this window lists a Run of this Space (any work, any conversation). */
  listsRun: (runId: string) => boolean
  /** Of the whole Space without a bucket. */
  counts: (bucket?: DirectoryBucket) => NodeCounts
}

const SPACE = 'space', DIRECT = 'direct'
const projectNode = (id: string) => `project:${id}`
const nodeOf = (bucket?: DirectoryBucket) => !bucket ? SPACE : bucket.kind === 'direct' ? DIRECT : projectNode(bucket.projectId)

/** One Space while its works are gone through. */
class SpaceWorks implements SpaceAttention {
  readonly sessionWork = new Map<string, AgentWorkItem>()
  readonly sessionRuns = new Map<string, AgentAttentionRun[]>()
  readonly sessionReasons = new Map<string, AgentAttentionReason[]>()
  private readonly listed = new Set<string>()
  /** The node that lists each conversation, as far as a work here says; empty when none does. */
  private readonly places = new Map<string, string>()
  private readonly nodes = new Map<string, NodeCounts>()

  list(item: AgentWorkItem) {
    const own = item.identity.kind === 'session' ? item.identity.source_id : undefined
    const push = <T>(target: Map<string, T[]>, key: string, value: T) => { const values = target.get(key); if (values) values.push(value); else target.set(key, [value]) }
    if (own) {
      this.sessionWork.set(own, item)
      const open = item.operations.find(operation => operation.kind === 'open_session')
      if (open?.kind === 'open_session') this.places.set(own, !open.room_id ? DIRECT : item.project_id ? projectNode(item.project_id) : '')
    }
    for (const run of item.runs) {
      this.listed.add(run.run_id)
      const session = run.session_id ?? own
      if (!session) continue
      if (!this.sessionRuns.get(session)?.some(known => known.run_id === run.run_id)) push(this.sessionRuns, session, run)
      // Outside a Room, a conversation the viewer can read is one of their direct chats.
      if (!run.session_id || this.places.has(session)) continue
      if (!run.room_id) this.places.set(session, DIRECT)
      else if (item.project_id) this.places.set(session, projectNode(item.project_id))
    }
    for (const reason of item.reasons) {
      const session = reasonSession(item, reason)
      if (session) push(this.sessionReasons, session, reason)
    }
  }
  /**
   * A work counts once for its Space, for its own Project or direct chat, and
   * wherever a conversation is listed that it marks. A Task or Run without
   * either belongs to the Space alone.
   */
  count(item: AgentWorkItem, marks: WorkMarks) {
    const own = item.identity.kind === 'session' ? item.identity.source_id : undefined
    const home = (own ? this.places.get(own) : undefined) ?? (item.project_id ? projectNode(item.project_id) : own ? DIRECT : '')
    for (const kind of ['needs', 'unread'] as const) {
      const sessions = marks[kind]
      if (!sessions) continue
      for (const node of new Set([SPACE, home, ...sessions.map(id => this.places.get(id))])) {
        if (!node) continue
        const counts = this.nodes.get(node) ?? { needs: 0, unread: 0 }
        counts[kind]++
        this.nodes.set(node, counts)
      }
    }
  }
  listsRun = (runId: string) => this.listed.has(runId)
  counts = (bucket?: DirectoryBucket) => this.nodes.get(nodeOf(bucket)) ?? { needs: 0, unread: 0 }
}

/**
 * Every Space's works, Runs, reasons and counts, from one window gone through
 * once. Counts are distinct works. Needs action and unread are independent, as
 * in the personal count: a work that owes an answer and holds an unread reply
 * is in both.
 */
export function summarizeAttention(items: readonly AgentWorkItem[], marks: (item: AgentWorkItem) => WorkMarks): (spaceId: string) => SpaceAttention {
  const spaces = new Map<string, SpaceWorks>()
  for (const item of items) {
    let space = spaces.get(item.space_id)
    if (!space) spaces.set(item.space_id, space = new SpaceWorks())
    space.list(item)
  }
  for (const item of items) spaces.get(item.space_id)!.count(item, marks(item))
  return spaceId => spaces.get(spaceId) ?? new SpaceWorks()
}

/** Everything the viewer can see that is current, as outlines: rows bring their own content. */
const DIRECTORY: WindowQuery = { scope: 'all_visible', view: 'current', limit: 100, outline: true }
/**
 * One all_visible window from the Shell's attention store, mounted only while
 * the directory is shown. It reuses the store's authorization, SSE invalidation
 * and filtered-read costs, and its numbers are the ones its rows and the
 * personal count are made of, at the same moment (`AttentionStore.everyWork`).
 * Most accounts fit in one page of outlines; a server without them, or a longer
 * window, is read on to its end.
 */
export function useDirectoryAttention(enabled: boolean) {
  const { page, loading, error, refresh } = useOptionalAgentWorkList(DIRECTORY, enabled)
  // Each cursor is requested once: a page that returns the cursor it was asked for has made no progress.
  const requested = useRef<string | null>(null)
  useEffect(() => {
    const cursor = page?.next_cursor ?? null
    // A failed read is retried by the store and rereads the pages; its last cursor may then be due again.
    if (!cursor || error) { requested.current = null; return }
    if (enabled && !loading && cursor !== requested.current) {
      requested.current = cursor
      void refresh(cursor)
    }
  }, [enabled, page?.next_cursor, loading, error, refresh])
  const { store, revision } = useAttentionEvidence()
  // A refusal takes the numbers with it; any other failure keeps the last ones until the store's next try succeeds.
  const bySpace = useMemo(() => summarizeAttention(store && enabled && error !== 'denied' ? store.everyWork(page, DIRECTORY) : [], item => store!.marks(item)),
    [store, enabled, page, error, revision]) // eslint-disable-line react-hooks/exhaustive-deps -- `revision` is what the store's own content changes by
  // Why the numbers may not be right: `unavailable` where nothing of the window can stand for them.
  const status = !enabled || !error ? null : error !== 'denied' && page ? 'stale' as const : 'unavailable' as const
  return { bySpace, status }
}

export type PagedNode<T> = {
  items: T[]; total: number | null; loading: boolean
  /** `changed`: the list kept moving under every bounded attempt; what is shown is still a consistent earlier read. */
  error: 'denied' | 'failed' | 'offline' | 'changed' | null
  loadMore: () => void; retry: () => void
}
export type PageRequest = { offset: number; limit: number }
/** `list_version`: the server's digest of the whole list a page was cut from (rows and order). */
export type PageResult<T> = { items: T[]; total: number; list_version?: string | null }
export type Prefix<T> = { items: T[]; total: number; version: string | null }

/** Whole-prefix rereads attempted before a level reports that it kept changing. */
const ATTEMPTS = 3

/**
 * Extends a verified prefix of the server's current order to at least `want`
 * rows (or all of them). Every page carries the server's version of the whole
 * list it was cut from, and a later page is joined only under the version the
 * prefix was read at: rows are then one list at one moment. Any change in
 * between (A B loaded, then X B C D with the same total; D moving ahead; a
 * removal or insertion) changes the version, so the read is not trusted and
 * the caller rereads from the start instead of skipping, repeating or
 * keeping a row that is gone. A continuation that cannot be verified (no
 * version, an empty page) is treated the same way. Each accepted page adds
 * at least one row, so no request repeats without progress.
 */
async function extendPrefix<T extends { id: string }>(
  load: (page: PageRequest, signal: AbortSignal) => Promise<PageResult<T>>,
  base: Prefix<T> | null, want: number, size: number, signal: AbortSignal,
): Promise<Prefix<T> | null> {
  let items = base?.items ?? []
  let total = base?.total ?? null
  let version = base?.version ?? null
  while (total === null || items.length < Math.min(want, total)) {
    const page = await load({ offset: items.length, limit: size }, signal)
    if (signal.aborted) return null
    if (!page.items.length) {
      // Only a first read of an empty list is consistent without rows.
      if (!items.length && page.total === 0) { total = 0; break }
      return null
    }
    const next = page.list_version ?? null
    if (items.length && (version === null || next !== version || page.total !== total)) return null
    const seen = new Set(items.map(item => item.id))
    if (page.items.some(item => seen.has(item.id) || !seen.add(item.id))) return null
    items = [...items, ...page.items]
    total = page.total
    version = next
  }
  return { items, total: total ?? 0, version }
}

/**
 * The whole list as one verified version (`extendPrefix` without a limit),
 * reread from the start up to `ATTEMPTS` times while it keeps changing; null
 * when it never held still. Refusals and failures reject as the load does.
 */
export async function readWholeList<T extends { id: string }>(
  load: (page: PageRequest, signal: AbortSignal) => Promise<PageResult<T>>, size: number, signal: AbortSignal,
): Promise<T[] | null> {
  return (await readPrefix(load, null, Infinity, size, signal))?.items ?? null
}

export async function readPrefix<T extends { id: string }>(
  load: (page: PageRequest, signal: AbortSignal) => Promise<PageResult<T>>,
  base: Prefix<T> | null, want: number, size: number, signal: AbortSignal,
) {
  let next = base && !signal.aborted ? await extendPrefix(load, base, want, size, signal) : null
  for (let attempt = 0; !next && attempt < ATTEMPTS && !signal.aborted; attempt++) {
    next = await extendPrefix(load, null, want, size, signal)
  }
  return next
}

/**
 * One lazily loaded directory level. Rows are a verified prefix of one
 * version of the server's list (`extendPrefix`): Load more continues it under
 * that version, and a refresh
 * token rereads at least the already loaded count, replacing rows only once
 * a consistent read succeeded. A read that cannot be verified is retried
 * from the start a bounded number of times. Overlapping Load more and retry
 * requests are ignored while one is running; a refresh supersedes them.
 * Unmount and a newer refresh abort older reads.
 */
export function usePagedNode<T extends { id: string }>(
  load: (page: PageRequest, signal: AbortSignal) => Promise<PageResult<T>>,
  enabled: boolean, refreshToken: number, size = 50,
): PagedNode<T> {
  const [state, setState] = useState<{ items: T[]; total: number | null; loading: boolean; error: PagedNode<T>['error'] }>({ items: [], total: null, loading: false, error: null })
  const request = useRef<{ controller: AbortController; mode: 'first' | 'more' | 'reload' } | null>(null)
  const committed = useRef<Prefix<T> | null>(null)
  const loadRef = useRef(load)
  loadRef.current = load
  const read = useCallback((mode: 'first' | 'more' | 'reload') => {
    // Load more and retry never stack; only a refresh replaces a running read.
    if (request.current && mode !== 'reload') return
    request.current?.controller.abort()
    const controller = new AbortController()
    const current = { controller, mode }
    request.current = current
    setState(value => ({ ...value, loading: true, error: mode === 'reload' ? value.error : null }))
    const base = committed.current
    const want = mode === 'more' ? (base?.items.length ?? 0) + size : Math.max(size, base?.items.length ?? 0)
    void (async () => {
      const next = await readPrefix(loadRef.current, mode === 'more' ? base : null, want, size, controller.signal)
      if (controller.signal.aborted) return
      request.current = null
      if (!next) { setState(value => ({ ...value, loading: false, error: 'changed' })); return }
      committed.current = next
      setState({ items: next.items, total: next.total, loading: false, error: null })
    })().catch(cause => {
      if (controller.signal.aborted) return
      request.current = null
      const kind = failureKind(cause)
      // A refusal removes what was read under the old access; other failures keep it, labelled.
      if (kind === 'denied') committed.current = null
      setState(value => kind === 'denied' ? { items: [], total: null, loading: false, error: kind } : { ...value, loading: false, error: kind })
    })
  }, [size])
  const started = useRef(false)
  useEffect(() => {
    if (!enabled) return
    read(started.current ? 'reload' : 'first')
    started.current = true
    return () => { request.current?.controller.abort(); request.current = null }
  }, [enabled, refreshToken, read])
  const loadMore = useCallback(() => read('more'), [read])
  const retry = useCallback(() => { if (!request.current) read(committed.current ? 'reload' : 'first') }, [read])
  return { ...state, loadMore, retry }
}
