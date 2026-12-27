import { useEffect, useRef } from 'react'
import { mergeAbortSignals } from '../../lib/mergeAbortSignals'
import { roomsApi } from '../../api/client'
import { LIST_PAGE_SIZE } from '../../lib/loadAllPages'
import { isConversationAccessRefusal } from '../../lib/conversationPageCache'
import type { RoomConversation } from '../../types/api'
import { useOptionalAttention } from '../agent_work/AgentAttentionProvider'

/** Mirrors the server's message-activity order, including stable empty-thread ties. */
export function sortRoomConversations(items: RoomConversation[]): RoomConversation[] {
  return items
    .map(item => ({ item, activityAt: Date.parse(item.last_message_at ?? item.created_at) }))
    .sort((a, b) => b.activityAt - a.activityAt || b.item.id.localeCompare(a.item.id))
    .map(({ item }) => item)
}

/** A whole list of a Room's conversations as the server returned it at one visible revision. */
export type RoomConversationSnapshot = { revision: string; items: RoomConversation[] }

/**
 * What one read of a Room's conversation list established, asked for at
 * `requestedAt` (`performance.now()`, the start of its last attempt).
 *
 * - `complete`: every conversation the viewer may see, every page at one
 *   visible revision. Only this (or `unchanged`) can say a conversation is not
 *   in the list — and only of what was there when it was asked for.
 * - `unchanged`: the server confirmed that the revision of `known` is still
 *   current; `snapshot` is that list, as the server returned it.
 * - `incomplete`: the pages disagreed on both attempts (the list changed
 *   between requests), so this read holds no list at all.
 */
export type RoomConversationRead =
  | { state: 'complete' | 'unchanged'; snapshot: RoomConversationSnapshot; requestedAt: number }
  | { state: 'incomplete'; requestedAt: number }

/**
 * Reads a Room's whole conversation list, every page at one visible revision.
 *
 * Each read names the revision its first page saw; a page at another revision
 * means the list changed between requests, and the read starts over once
 * without a known revision. Two pages from different revisions are never
 * spliced into one list — a conversation that moved across a page boundary
 * would otherwise be missing from it, or listed twice.
 *
 * `known` is the last whole list this caller holds as the server returned it,
 * never one merged with anything else: the server can then answer that it is
 * unchanged. Answered unchanged without that list, the read asks again
 * without a revision rather than trusting a list it does not have.
 * `onFirstPage` sees each attempt's first page before the older ones are
 * read, with whether there are more. A failed page rejects the read.
 */
export async function readRoomConversations(roomId: string, options: {
  known?: RoomConversationSnapshot | null
  request?: Parameters<typeof roomsApi.conversations>[2]
  onFirstPage?: (items: RoomConversation[], requestedAt: number, more: boolean) => void | Promise<void>
} = {}): Promise<RoomConversationRead> {
  let known = options.known ?? null
  let requestedAt = 0
  for (let attempt = 0; attempt < 2; attempt++) {
    requestedAt = performance.now()
    const items: RoomConversation[] = []
    let revision = ''
    let consistent = true
    for (let offset = 0; ; offset += LIST_PAGE_SIZE) {
      const page = await roomsApi.conversations(roomId, {
        limit: LIST_PAGE_SIZE, offset, knownRevision: offset === 0 ? known?.revision ?? '' : '',
      }, options.request)
      const signal = options.request?.signal
      if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
      if (page.unchanged) {
        if (known && (page.revision ?? known.revision) === known.revision) return { state: 'unchanged', snapshot: known, requestedAt }
        consistent = false
        break
      }
      if (offset === 0) revision = page.revision ?? ''
      else if ((page.revision ?? '') !== revision) {
        consistent = false
        break
      }
      items.push(...page.items)
      const more = page.items.length === LIST_PAGE_SIZE && items.length < page.total
      if (offset === 0) await options.onFirstPage?.(page.items, requestedAt, more)
      if (!more) break
    }
    if (consistent) return { state: 'complete', snapshot: { revision, items: sortRoomConversations(items) }, requestedAt }
    known = null
  }
  return { state: 'incomplete', requestedAt }
}

/**
 * What one background read of a Room's conversation list established.
 *
 * - `complete`: every conversation the viewer may see, at one visible
 *   revision, asked for at `requestedAt` (`performance.now()`). Only this
 *   and `unchanged` can say a conversation is not in the list — and only of
 *   what was there when it was asked for.
 * - `unchanged`: the server confirmed, for a read asked for at
 *   `requestedAt`, the revision of the last `complete` list this poll
 *   delivered; `items` is that list as the server returned it, so it says as
 *   of `requestedAt` what that list said. An owner that only shows the list
 *   can ignore it: that list still stands.
 * - `incomplete`: the pages kept disagreeing (the list changed between
 *   requests, twice), so this read holds no list at all — what it did not
 *   return says nothing. `requestedAt` is when its last attempt was asked
 *   for, so an owner can tell a whole list asked for since. The next read
 *   starts over.
 */
export type RoomConversationRefresh =
  | { state: 'complete' | 'unchanged'; items: RoomConversation[]; requestedAt: number }
  | { state: 'incomplete'; requestedAt: number }

/**
 * Polls `roomId`'s conversation list, for the rows themselves; what each row
 * shows as its status is pushed (`agent_work/conversationStatusStore.ts`). An
 * unchanged list is asked for less and less often, until Agent work changes
 * somewhere. `stamp`, when given, is asked when each
 * read starts, and its answer is handed back with what that read
 * established (`onRefresh`) or its refusal (`onRefused`), so an owner can
 * tell a read asked for before something it did since (a handoff, its own
 * read of the Room) and change nothing on it. A refusal stops the poll
 * unless `onRefused` answers `false`. A list `onRefresh` answers `false` to
 * is disowned: the poll keeps the last list it delivered as its known
 * revision, so the next read is not conditional on a list nobody took.
 */
export function useRoomConversationRefresh<Stamp = undefined>(
  roomId: string | null,
  onRefresh: (refresh: RoomConversationRefresh, stamp: Stamp) => boolean | void,
  scope?: Parameters<typeof roomsApi.conversations>[2],
  onRefused?: (error: unknown, stamp: Stamp) => boolean | void,
  generation: unknown = null,
  stamp?: () => Stamp,
) {
  const attention = useOptionalAttention()?.store
  const callback = useRef(onRefresh)
  callback.current = onRefresh
  const refused = useRef(onRefused)
  refused.current = onRefused
  const stampOf = useRef(stamp)
  stampOf.current = stamp
  useEffect(() => {
    if (!roomId) return
    const controller = new AbortController()
    const signal = mergeAbortSignals(scope?.signal, controller.signal)!
    let pending = false
    // The last whole list this poll delivered, as the server returned it.
    let known: RoomConversationSnapshot | null = null
    const initialDelay = 5000
    let delay = initialDelay
    let timer: number | undefined
    let wakePending = false
    const schedule = () => {
      window.clearTimeout(timer)
      if (!signal.aborted && document.visibilityState !== 'hidden') timer = window.setTimeout(poll, delay)
    }
    const poll = async () => {
      if (signal.aborted || pending || document.visibilityState === 'hidden') return
      pending = true
      const asked = stampOf.current?.() as Stamp
      try {
        const read = await readRoomConversations(roomId, { known, request: { ...scope, signal } })
        if (signal.aborted) return
        if (read.state === 'incomplete') {
          // Repeated churn: no coherent page set this time, which is not an empty list.
          delay = initialDelay
          if (callback.current({ state: 'incomplete', requestedAt: read.requestedAt }, asked) !== false) known = null
          return
        }
        delay = read.state === 'unchanged' ? Math.min(delay * 2, 30_000) : initialDelay
        const owned = callback.current({ state: read.state, items: read.snapshot.items, requestedAt: read.requestedAt }, asked) !== false
        if (owned && read.state === 'complete') known = read.snapshot
      } catch (error) {
        // An owner answering `false` disowns this read (asked before what it
        // did since): polling goes on, and the next read reports for itself.
        if (!signal.aborted && isConversationAccessRefusal(error) && refused.current?.(error, asked) !== false) {
          controller.abort()
          window.clearTimeout(timer)
        }
        // Otherwise keep the last successful view on a transient poll failure.
      } finally {
        pending = false
        if (wakePending) { delay = initialDelay; wakePending = false }
        schedule()
      }
    }
    const wake = () => {
      window.clearTimeout(timer)
      if (document.visibilityState === 'hidden' || signal.aborted) return
      delay = initialDelay
      if (pending) wakePending = true
      else void poll()
    }
    // A backed-off poll returns to its base interval, never below it.
    let version = attention?.state.version
    const stopListening = attention?.subscribe(() => {
      if (attention.state.version === version) return
      version = attention.state.version
      if (delay === initialDelay || signal.aborted) return
      delay = initialDelay
      if (!pending) schedule()
    })
    window.addEventListener('focus', wake)
    window.addEventListener('conversation-settings-saved', wake)
    document.addEventListener('visibilitychange', wake)
    schedule()
    return () => {
      controller.abort()
      stopListening?.()
      window.clearTimeout(timer)
      window.removeEventListener('focus', wake)
      window.removeEventListener('conversation-settings-saved', wake)
      document.removeEventListener('visibilitychange', wake)
    }
  }, [roomId, scope, generation, attention])
}
