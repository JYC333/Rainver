import { useEffect, useMemo, useRef, useState } from 'react'
import type { RecentConversation } from '@rainver/protocol'
import { ApiRequestError, sessionsApi } from '../../api/client'
import { isTabShown, onTabReturn } from '../../lib/tabReturn'
import { failureKind, listRetryDelay, type AttentionError } from './attentionStore'
import { readPrefix, type PageRequest, type Prefix } from './conversationDirectory'
import type { ConversationTarget } from './conversationTarget'

type Address = { spaceId: string; sessionId: string; projectId: string | null; roomId: string | null }
type Entry = ConversationTarget & { activity: string }
export const RECENT_PAGE = 20

async function windowFor(spaceId: string, userId: string, signal: AbortSignal, page: PageRequest, sessionId?: string) {
  const result = await sessionsApi.recent({ ...page, session_id: sessionId }, { spaceId, signal })
  if (result.space_id !== spaceId || result.user_id !== userId) throw new ApiRequestError('Directory scope changed', 409)
  return result
}

export function recentEntry(spaceId: string, row: RecentConversation): Entry {
  return {
    space_id: spaceId, session_id: row.id, project_id: row.project_id, projectName: row.project_name ?? undefined,
    room_id: row.room_id, agent_id: row.agent_id, title: row.title ?? '', activity: row.activity,
    notebook_chat: row.notebook_chat ? true : undefined,
  }
}

export async function restoreConversation(saved: Address, userId: string, signal: AbortSignal) {
  if (!saved.sessionId) return
  const { items } = await windowFor(saved.spaceId, userId, signal, { limit: 1, offset: 0 }, saved.sessionId)
  const row = items[0]
  if (row && row.id === saved.sessionId && row.room_id === saved.roomId && row.project_id === saved.projectId) {
    return recentEntry(saved.spaceId, row)
  }
}

// The newest N rows across Spaces must be within each Space's newest N.
// Continue verified windows only on Load more. Refresh reauthorizes from zero.
export function readRecent(spaceId: string, userId: string, signal: AbortSignal, want: number, base: Prefix<RecentConversation> | null) {
  return readPrefix(page => windowFor(spaceId, userId, signal, page), base, want, RECENT_PAGE, signal)
}

export function recentFirst(entries: Entry[]) {
  const unique = new Map<string, Entry>()
  for (const entry of entries) {
    const key = JSON.stringify([entry.space_id, entry.session_id])
    const previous = unique.get(key)
    if (!previous || Date.parse(previous.activity) < Date.parse(entry.activity)) unique.set(key, entry)
  }
  return [...unique.values()].sort((a, b) => Date.parse(b.activity) - Date.parse(a.activity)
    || a.space_id.localeCompare(b.space_id) || (a.session_id < b.session_id ? -1 : a.session_id > b.session_id ? 1 : 0))
}

/**
 * One Space's part of Recent: its newest conversations as last read, and how
 * its latest read went (`changed`: the list never held still; null before the
 * first answer). A read that failed leaves the rows of the one before it, a
 * refused one none.
 */
export type SpaceRecent = { read: Prefix<RecentConversation> | null; outcome: 'read' | 'changed' | AttentionError | null; reading: boolean }
const isShort = (read: SpaceRecent['read'], wanted: number) => read !== null && read.items.length < Math.min(wanted, read.total)
const hasFailed = (outcome: SpaceRecent['outcome']) => outcome !== null && outcome !== 'read' && outcome !== 'denied'

/**
 * The newest `wanted` conversations of what every Space has answered so far.
 * One that has not answered yet adds its own when it does. While one is being
 * read further, nothing older than its last row is shown yet: its next ones
 * may come before that, and more rows only ever follow those on screen.
 */
export function recentWindow(spaces: ReadonlyMap<string, SpaceRecent>, wanted: number) {
  const entries: Entry[] = []
  let total = 0, certain = -Infinity
  for (const [id, { read, outcome }] of spaces) {
    if (!read) continue
    entries.push(...read.items.map(row => recentEntry(id, row)))
    total += read.total
    if (outcome === 'read' && isShort(read, wanted)) certain = Math.max(certain, Date.parse(read.items.at(-1)!.activity))
  }
  const rows = recentFirst(entries).filter(row => Date.parse(row.activity) >= certain).slice(0, wanted)
  return { rows, more: total > rows.length, readingOn: certain > -Infinity }
}

/**
 * Reads one Space's part, one read at a time, so a slow Space holds back none
 * of the others. Whatever asks for a refresh meanwhile gets one more read after
 * it. A read that failed is tried again like any other list (`listRetryDelay`);
 * a refusal is asked about again only by the next refresh. A hidden tab does
 * not try again by itself: it does when it returns.
 */
class SpaceReader {
  private read: SpaceRecent['read'] = null
  private outcome: SpaceRecent['outcome'] = null
  private wanted = RECENT_PAGE
  private reading = false
  private again = false
  private failures = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  /** Tried again was due while the tab was hidden. */
  private due = false
  constructor(private readonly spaceId: string, private readonly userId: string, private readonly signal: AbortSignal,
    private readonly tell: (change: Partial<SpaceRecent>) => void) {
    signal.addEventListener('abort', () => clearTimeout(this.timer), { once: true })
  }
  refresh() { void this.run(true) }
  retry() { if (hasFailed(this.outcome)) void this.run(true) }
  /** By itself: after its pause, or with the network back. */
  retryShown = () => {
    if (isTabShown()) this.retry()
    else this.due = true
  }
  returned() { if (this.due) this.retry() }
  want(wanted: number) {
    this.wanted = wanted
    if (isShort(this.read, wanted)) void this.run(false)
  }
  private async run(anew: boolean) {
    if (this.reading) { this.again ||= anew; return }
    this.reading = true; this.due = false
    clearTimeout(this.timer)
    // A list that stands is read again without a word.
    if (this.outcome !== 'read') this.tell({ reading: true })
    while (this.reading) {
      this.again = false
      try {
        const next = await readRecent(this.spaceId, this.userId, this.signal, this.wanted, anew ? null : this.read)
        this.outcome = next ? 'read' : 'changed'
        if (next) this.read = next
      } catch (cause) {
        this.outcome = failureKind(cause)
        if (this.outcome === 'denied') this.read = null
      }
      if (this.signal.aborted) return
      anew = this.again
      this.reading = anew || this.outcome === 'read' && isShort(this.read, this.wanted)
      // The rows on screen may be from before this reader: its own first read failing takes none of them away.
      this.tell({ outcome: this.outcome, reading: this.reading, ...(hasFailed(this.outcome) ? {} : { read: this.read }) })
    }
    if (hasFailed(this.outcome)) this.timer = setTimeout(this.retryShown, listRetryDelay(this.failures++))
    else this.failures = 0
  }
}

const NOT_YET: SpaceRecent = { read: null, outcome: null, reading: true }
/**
 * One person's newest conversations across these Spaces, read only while
 * `active`. Each Space is read, refreshed, retried and withdrawn on its own:
 * coming back or refreshing reads again as much as was shown, and replaces it
 * Space by Space. Whose list it is stays fixed while mounted; for another
 * person or another set of Spaces the caller mounts another (`key`).
 */
export function useRecentConversations(whose: { userId: string; spaceIds: readonly string[] }, active: boolean, refreshToken: number) {
  const [{ userId, spaceIds }] = useState(whose)
  const [spaces, setSpaces] = useState<ReadonlyMap<string, SpaceRecent>>(() => new Map())
  const [wanted, setWanted] = useState(RECENT_PAGE)
  const readers = useRef<SpaceReader[]>([])
  const retry = () => { for (const space of readers.current) space.retry() }
  useEffect(() => {
    if (!active) return
    const lifetime = new AbortController(), { signal } = lifetime
    readers.current = spaceIds.map(id => new SpaceReader(id, userId, signal, change =>
      setSpaces(current => new Map(current).set(id, { ...current.get(id) ?? NOT_YET, ...change }))))
    window.addEventListener('online', () => { for (const space of readers.current) space.retryShown() }, { signal })
    const stopReturns = onTabReturn(() => { for (const space of readers.current) space.returned() })
    return () => { lifetime.abort(); stopReturns(); readers.current = [] }
  }, [active, spaceIds, userId])
  useEffect(() => { for (const space of readers.current) space.want(wanted) }, [active, wanted])
  useEffect(() => { for (const space of readers.current) space.refresh() }, [active, refreshToken])
  const lists = spaceIds.map(id => ({ id, ...spaces.get(id) ?? NOT_YET }))
  return {
    ...useMemo(() => recentWindow(spaces, wanted), [spaces, wanted]),
    /** Some Space has not answered yet, or is asked again after it failed. */
    loading: lists.some(space => space.reading && (!space.outcome || hasFailed(space.outcome))),
    failed: lists.filter(space => hasFailed(space.outcome)).map(space => space.id),
    denied: lists.filter(space => space.outcome === 'denied').map(space => space.id),
    loadMore: () => setWanted(count => count + RECENT_PAGE),
    retry,
  }
}
