import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { RUN_TERMINAL_STATUS_VALUES, type AgentAttentionReason, type AgentAttentionRun, type AgentWorkItem, type WorkspaceIntegrationStatus } from '@rainver/protocol'
import { useOptionalAgentWorkList } from './useAgentWorkList'
import { failureKind } from './attentionStore'

/** What one conversation row shows; every flag comes from the authorized attention projection. */
export type SessionMark = { needs: boolean; unread: boolean; working: boolean; integration?: WorkspaceIntegrationStatus }
/** Distinct works, so a Task replying in several conversations counts once. */
export type NodeCounts = { needs: number; unread: number }
export type DirectoryBucket = { kind: 'project'; projectId: string } | { kind: 'direct' }

export type SpaceAttention = {
  sessions: Map<string, SessionMark>
  /** Session-owned works, so opening that conversation keeps its reasons, reading and controls. */
  sessionWork: Map<string, AgentWorkItem>
  /** Projected Runs of each conversation, for exact command feedback and the directory running check. */
  sessionRuns: Map<string, AgentAttentionRun[]>
  /** Reasons that belong to each conversation (its questions, its Runs' decisions). */
  sessionReasons: Map<string, AgentAttentionReason[]>
  /** The reasons that made a conversation need action. */
  needReasons: Map<string, AgentAttentionReason[]>
  /**
   * Conversations marked by a needs-you work whose Runs and reasons continue on
   * later pages: a reason not read here may still need the person, so answering
   * every listed one never withdraws the server's Needs action.
   */
  needsPaged: Set<string>
  /** Whether this window lists a Run of this Space (any work, any conversation). */
  listsRun: (runId: string) => boolean
  counts: (bucket?: DirectoryBucket) => NodeCounts
  /**
   * Whether a directory row's `is_running`, read together with the Runs it rests
   * on and their status versions (`runs`), is already answered by the
   * projection: each of those Runs is listed at a higher status version (a
   * later server state) that is not running, and no projected Run of the
   * conversation is running. The server orders the two reads, never their
   * arrival: a projection of the same or an earlier version (a failed Run since
   * requeued under its id, a review hold since resumed), a missing version (an
   * unreadable Run, an older server or client path) or a Run not yet listed
   * leaves the directory's answer in place.
   */
  runningAnswered: (sessionId: string, runs: readonly RunVersion[] | null | undefined) => boolean
}
/** A Run and the database-owned status version it had in one read. */
export type RunVersion = { run_id: string; status_version: number }

const TERMINAL = new Set<string>(RUN_TERMINAL_STATUS_VALUES)
/** The directory's `is_running` counts neither ended Runs nor Runs held for review. */
const notRunning = (status: string) => TERMINAL.has(status) || status === 'waiting_for_review'

const bucketKey = (bucket: DirectoryBucket) => bucket.kind === 'direct' ? 'direct' : `project:${bucket.projectId}`

/** Sessions an item speaks for: its own, its reasons' and its unread replies. */
function itemSessions(item: AgentWorkItem) {
  const own = item.identity.kind === 'session' ? [item.identity.source_id] : []
  const asked = item.reasons.flatMap(reason => reason.kind === 'awaiting_answer' ? [reason.session_id] : [])
  return { own, asked, unread: item.unread ? item.unread_session_ids ?? own : [] }
}

/**
 * Per-Space conversation status from one all_visible attention window. A
 * needs-you work marks the conversations its questions are in (or its own);
 * a Task waiting on someone has no conversation to mark and appears in For me.
 * Counts are distinct work keys and disjoint: unread excludes works needing action.
 */
export function summarizeSpaceAttention(items: readonly AgentWorkItem[], spaceId: string): SpaceAttention {
  const sessions = new Map<string, SessionMark>()
  const sessionWork = new Map<string, AgentWorkItem>()
  const sessionRuns = new Map<string, Map<string, AgentAttentionRun>>()
  const sessionReasons = new Map<string, AgentAttentionReason[]>()
  const needReasons = new Map<string, AgentAttentionReason[]>()
  const needsPaged = new Set<string>()
  /** Every Run this Space's works list, with its projected status and status version. */
  const runState = new Map<string, { status: string; version: number | undefined }>()
  const push = <T>(target: Map<string, T[]>, key: string, value: T) => target.set(key, [...target.get(key) ?? [], value])
  const needs = new Map<string, Set<string>>()
  const unread = new Map<string, Set<string>>()
  const add = (target: Map<string, Set<string>>, key: string, work: string) => {
    const set = target.get(key) ?? new Set<string>()
    set.add(work)
    target.set(key, set)
  }
  const mark = (id: string, change: Partial<SessionMark>) => {
    const current = sessions.get(id) ?? { needs: false, unread: false, working: false }
    sessions.set(id, {
      needs: current.needs || Boolean(change.needs), unread: current.unread || Boolean(change.unread),
      working: current.working || Boolean(change.working), integration: current.integration ?? change.integration,
    })
  }
  for (const item of items) {
    if (item.space_id !== spaceId) continue
    const { own, asked, unread: unreadSessions } = itemSessions(item)
    if (item.identity.kind === 'session') sessionWork.set(item.identity.source_id, item)
    const needsYou = item.group === 'needs_you'
    for (const id of needsYou ? (asked.length ? asked : own) : []) {
      mark(id, { needs: true })
      if (item.runs_next_cursor) needsPaged.add(id)
    }
    if (needsYou) {
      if (asked.length) for (const reason of item.reasons) { if (reason.kind === 'awaiting_answer') push(needReasons, reason.session_id, reason) }
      else for (const id of own) for (const reason of item.reasons) push(needReasons, id, reason)
    }
    const runSession = new Map<string, string>()
    for (const run of item.runs) {
      runState.set(run.run_id, { status: run.status, version: run.status_version })
      const id = run.session_id ?? own[0]
      if (!id) continue
      runSession.set(run.run_id, id)
      const runs = sessionRuns.get(id) ?? new Map<string, AgentAttentionRun>()
      runs.set(run.run_id, run)
      sessionRuns.set(id, runs)
    }
    for (const reason of item.reasons) {
      const id = reason.kind === 'awaiting_answer' ? reason.session_id : 'run_id' in reason ? runSession.get(reason.run_id) : undefined
      if (id) push(sessionReasons, id, reason)
    }
    for (const id of unreadSessions) mark(id, { unread: true })
    if (item.group === 'working') for (const id of own) mark(id, { working: true })
    for (const id of own) if (item.workspace_integration_status) mark(id, { integration: item.workspace_integration_status })
    const open = item.operations.find(operation => operation.kind === 'open_session')
    const bucket: DirectoryBucket = open?.kind === 'open_session' && !open.room_id || !item.project_id ? { kind: 'direct' } : { kind: 'project', projectId: item.project_id }
    for (const key of ['space', bucketKey(bucket)]) {
      if (needsYou) add(needs, key, item.work_key)
      else if (item.unread) add(unread, key, item.work_key)
    }
  }
  const runsBySession = new Map([...sessionRuns].map(([id, runs]) => [id, [...runs.values()]]))
  return {
    sessions, sessionWork, sessionRuns: runsBySession, sessionReasons, needReasons, needsPaged,
    listsRun: runId => runState.has(runId),
    counts: bucket => {
      const key = bucket ? bucketKey(bucket) : 'space'
      return { needs: needs.get(key)?.size ?? 0, unread: unread.get(key)?.size ?? 0 }
    },
    runningAnswered: (sessionId, runs) => {
      if (!runs?.length || runsBySession.get(sessionId)?.some(run => !notRunning(run.status))) return false
      return runs.every(({ run_id, status_version }) => {
        const seen = runState.get(run_id)
        // Even an ended status can be older than the read (a failed Run requeued under the same
        // id), and a hold for review can be resumed: only a later version of the Run answers.
        // An equal version that disagrees, or no version, keeps the directory's answer.
        return seen?.version !== undefined && seen.version > status_version && notRunning(seen.status)
      })
    },
  }
}

const EMPTY: AgentWorkItem[] = []
/**
 * One all_visible window from the Shell's attention store, mounted only while
 * the directory is shown. It reuses the store's authorization, SSE invalidation
 * and filtered-read costs; every page is loaded so no row loses its status.
 */
export function useDirectoryAttention(enabled: boolean) {
  const { page, loading, error, refresh } = useOptionalAgentWorkList({ scope: 'all_visible', view: 'current', limit: 100 }, enabled)
  // Each cursor is requested once: a page that returns the cursor it was asked for has made no progress.
  const requested = useRef<string | null>(null)
  useEffect(() => {
    const cursor = page?.next_cursor ?? null
    if (!cursor) { requested.current = null; return }
    if (enabled && !loading && !error && cursor !== requested.current) {
      requested.current = cursor
      void refresh(cursor)
    }
  }, [enabled, page?.next_cursor, loading, error, refresh])
  const items = !enabled || error ? EMPTY : page?.items ?? EMPTY
  const bySpace = useMemo(() => {
    const cache = new Map<string, SpaceAttention>()
    return (spaceId: string) => {
      let value = cache.get(spaceId)
      if (!value) cache.set(spaceId, value = summarizeSpaceAttention(items, spaceId))
      return value
    }
  }, [items])
  return { bySpace, error, loading: loading || Boolean(page?.next_cursor && !error && page.next_cursor !== requested.current) }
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
type Prefix<T> = { items: T[]; total: number; version: string | null }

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
  for (let attempt = 0; attempt < ATTEMPTS && !signal.aborted; attempt++) {
    const whole = await extendPrefix(load, null, Infinity, size, signal)
    if (whole) return whole.items
  }
  return null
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
      let next = mode === 'more' && base ? await extendPrefix(loadRef.current, base, want, size, controller.signal) : null
      for (let attempt = 0; !next && attempt < ATTEMPTS && !controller.signal.aborted; attempt++) {
        next = await extendPrefix(loadRef.current, null, want, size, controller.signal)
      }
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
