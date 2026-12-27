import { useCallback, useEffect, useRef, useState } from 'react'
import type { AgentWorkIdentity, AgentWorkItem } from '@rainver/protocol'
import { agentAttentionApi } from '../../api/client'
import { useConversationScope } from '../conversation/ConversationScope'
import { useListedRuns, useShownRuns, type RunListing } from '../runs/shownRuns'
import { failureKind } from './attentionStore'
import { wasRead } from './conversationFacts'
import { listedRuns } from './listedRuns'
import { nextOrder } from './localActivity'

type Pages = {
  item: AgentWorkItem | null
  /** The further pages of its Runs asked for so far, as one. */
  childPage: AgentWorkItem | null
  /** The access all of it was last read with. */
  scope: object | null
  /** What the answers behind this very state named. */
  listings: readonly RunListing[]
}
const NOTHING: Pages = { item: null, childPage: null, scope: null, listings: [] }

function append(previous: AgentWorkItem | null, next: AgentWorkItem): AgentWorkItem {
  return { ...next, runs: [...(previous?.runs ?? []), ...next.runs], reasons: [...(previous?.reasons ?? []), ...next.reasons], read_states: [...(previous?.read_states ?? []), ...next.read_states] }
}
const same = (held: AgentWorkItem | null, next: AgentWorkItem | null) => JSON.stringify(held) === JSON.stringify(next) ? held : next

/**
 * One open work as the server last gave it: its item and the further pages of its Runs the person asked for, always of
 * one reading. A page belongs to the access and to the item it was asked for with, so there is one request at a time:
 * reading the work again (`revision`, a new access, `reread`) ends a page still being added, whose late answer or failure
 * is nobody's, and reads the item and then as many pages as were asked for, that one included.
 *
 * After a change of access (`ConversationScope`) the earlier copy stays on the screen until the work was read again, but
 * is not `shown` to the new one, also when that is the same person in the same role as before. An unchanged answer keeps
 * the objects, so nothing under them is read or reported again; what it names may still give back a refused Run (`useListedRuns`).
 */
export function useWorkPages({ identity, space_id }: { identity: AgentWorkIdentity; space_id: string }, { opened = null, revision, attempt = 0, onDenied }: {
  /** The full item, when it was just read for this open and revision: it is not read again. */
  opened?: AgentWorkItem | null
  revision: unknown
  /** Incremented by an explicit refresh: also an unchanged item is a new object then, which retries what failed below it. */
  attempt?: number
  /** Access was lost; not called again until it was regained. */
  onDenied?: () => void
}) {
  const scope = useConversationScope()
  const [pages, setPages] = useState<Pages>(() => opened ? { ...NOTHING, item: opened, scope } : NOTHING)
  const [status, setStatus] = useState<{ error: string | null; denied: boolean }>({ error: null, denied: false })
  const [loading, setLoading] = useState(false)
  const [retry, setRetry] = useState(0)
  const openedWith = useRef(scope)
  const loadedAttempt = useRef(0)
  const request = useRef<AbortController | null>(null)
  /** How many pages were asked for, the item's own included. */
  const wanted = useRef(1)
  const deniedRef = useRef(false)
  const restored = opened !== null

  const cancel = useCallback(() => { request.current?.abort(); request.current = null }, [])
  /** A read of the work, or of something it stands on, failed. A refusal removes everything read under the access that was lost. */
  const fail = useCallback((cause: unknown) => {
    const kind = failureKind(cause)
    const denied = kind === 'denied'
    setStatus(current => ({ error: kind, denied: current.denied || denied }))
    if (!denied) return
    cancel()
    setLoading(false)
    if (!deniedRef.current) onDenied?.()
    deniedRef.current = true
    wanted.current = 1
    setPages(NOTHING)
  }, [cancel, onDenied])
  const readPage = useCallback(async (cursor: string | null, signal: AbortSignal) => {
    const asked = nextOrder()
    const page = await agentAttentionApi.item({ ...identity, space_id, ...(cursor ? { runs_cursor: cursor } : {}) }, { signal })
    return { page, listing: listedRuns(page, asked) }
  }, [identity, space_id])

  useEffect(() => {
    if (restored && retry === 0 && openedWith.current === scope) return cancel
    cancel()
    const controller = new AbortController()
    request.current = controller
    const ended = () => controller.signal.aborted || Boolean(scope.signal?.aborted)
    setLoading(true)
    void (async () => {
      const first = await readPage(null, controller.signal)
      if (ended()) return
      const listings = [first.listing]
      let children: AgentWorkItem | null = null
      let cursor = first.page.runs_next_cursor, count = 1
      while (count < wanted.current && cursor) {
        const next = await readPage(cursor, controller.signal)
        if (ended()) return
        listings.push(next.listing)
        children = append(children, next.page)
        cursor = next.page.runs_next_cursor; count++
      }
      wanted.current = count
      // Unrelated invalidations preserve content references; an explicit retry
      // must also retry failed nested reads even if the summary did not change.
      const current = retry + attempt
      const retried = loadedAttempt.current !== current
      loadedAttempt.current = current
      setPages(held => {
        const item = retried ? first.page : same(held.item, first.page)
        // One read on its own has no page's time: every list compares it by when it was asked for. An `opened` one is a list's, with its own reading.
        if (item && item !== opened) wasRead(item, { asOf: null, order: first.listing.asked })
        return { item, childPage: same(held.childPage, children), scope, listings }
      })
      deniedRef.current = false
      setStatus({ error: null, denied: false })
    })().catch(cause => { if (!ended()) fail(cause) })
      .finally(() => { if (request.current === controller) { request.current = null; setLoading(false) } })
    return cancel
  }, [readPage, revision, restored, retry, attempt, scope, cancel, fail])

  const reread = useCallback(() => setRetry(value => value + 1), [])
  const more = async () => {
    // One request at a time: a second click, or one while the work is being read, adds nothing.
    if (request.current || scope.signal?.aborted) return
    // What stands here was read with another access, and so was its cursor.
    if (pages.scope !== scope) { reread(); return }
    const cursor = pages.childPage ? pages.childPage.runs_next_cursor : pages.item?.runs_next_cursor
    if (!cursor) return
    const controller = new AbortController()
    request.current = controller
    wanted.current++
    const ended = () => controller.signal.aborted || Boolean(scope.signal?.aborted)
    try {
      const next = await readPage(cursor, controller.signal)
      if (!ended()) setPages(held => ({ ...held, childPage: append(held.childPage, next.page), listings: [next.listing] }))
    } catch (cause) {
      if (!ended()) { wanted.current--; fail(cause) }
    } finally { if (request.current === controller) request.current = null }
  }
  useListedRuns(useShownRuns(scope), pages.listings)
  return { item: pages.item, childPage: pages.childPage, shown: pages.scope === scope, ...status, loading, more, reread, fail }
}
