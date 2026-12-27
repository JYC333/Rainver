import { attentionGroup, isRetainedWork, workActivity, workUnreadPrompt, type AgentAttentionPage, type AgentAttentionQueryInput, type AgentWorkItem, type ConversationActivity, type ConversationStatus, type KnownConversation, type WorkspaceIntegrationStatus } from '@rainver/protocol'
import type { ConversationStatusStore, HeldStatus, Mark } from './conversationStatusStore'
import type { LocalActivity } from './localActivity'
import { asksIn, listsUnread, owedBy, reasonSession } from './pageConversations'
import { conversationKey } from './readingSubjectKey'

/** What a list knows about one conversation (or whole work): independent facts, before any choice of what to show. */
export type StatusFacts = {
  activity: ConversationActivity | null
  needsYou: boolean
  unread: boolean
  integration?: WorkspaceIntegrationStatus
}

/** `active`: this tab has seen work accepted that the server's answer does not show yet. */
export const conversationFacts = (status: ConversationStatus | null, active = false): StatusFacts => ({
  activity: status?.activity ?? (active ? 'executing' : null),
  needsYou: status?.needs_you ?? false,
  unread: status?.unread ?? false,
  integration: status?.workspace_integration_status,
})

/** A send the server accepted for this conversation after `order`. */
const sentSince = (local: readonly LocalActivity[], spaceId: string, sessionId: string, order: number) =>
  local.some(entry => entry.phase === 'confirmed' && !entry.runId && entry.spaceId === spaceId && entry.sessionId === sessionId && entry.order > order)

/** One conversation's facts in every list: its latest reading, plus what the server has confirmed to this tab since (and before `until`). */
export function shownFacts(statuses: ConversationStatusStore, local: readonly LocalActivity[], spaceId: string, sessionId: string, until?: number): StatusFacts | undefined {
  const key = conversationKey(spaceId, sessionId), held = statuses.get(key)
  if (!held) return undefined
  return { ...conversationFacts(held.status, sentSince(local, spaceId, sessionId, held.order)), unread: statuses.receipts.isUnread(key, held.status, held.order, until) }
}

/**
 * How a work was read: when, what was said then of the work's own conversation,
 * and the work as the server sent it, before any receipt. `asOf`: its page's
 * moment by the server's clock. A work read on its own has none, so only this
 * tab's `order` can say whether a status is as new. `version`: the state it was
 * read in, by the stream's name for it, where the answer said so.
 */
export type WorkReading = { asOf: number | null; order: number; version?: string; own: ConversationStatus | null; outline?: boolean; sent: AgentWorkItem }
const readings = new WeakMap<AgentWorkItem, WorkReading>()
/** What a conversation's own work says of it by itself. */
const saidOfOwn = (item: AgentWorkItem): ConversationStatus | null => item.identity.kind !== 'session' ? null
  : { space_id: item.space_id, session_id: item.identity.source_id, activity: workActivity(item), needs_you: asksIn(item, item.identity.source_id), unread: listsUnread(item, item.identity.source_id) }
/** A work nobody has recorded was read before anything this tab holds. */
export const readingOf = (item: AgentWorkItem): WorkReading => readings.get(item) ?? { asOf: -Infinity, order: 0, own: saidOfOwn(item), sent: item }
export const wasRead = (item: AgentWorkItem, { own = saidOfOwn(item), ...reading }: Omit<WorkReading, 'sent' | 'own'> & { own?: ConversationStatus | null }) => {
  readings.set(item, { ...reading, own, sent: item })
}
/** Whether a conversation was read together with the work, or later. */
const isAsNew = (held: HeldStatus, reading: WorkReading) => reading.asOf === null ? held.order >= reading.order : held.asOf >= reading.asOf
/**
 * When a conversation last went without a mark, if that was after the work was
 * read. Should it have the mark again, that is news of a work no status names,
 * not what this one said before. A page asked for since then knows better.
 */
export function overSince(held: HeldStatus, mark: Mark, reading: WorkReading) {
  const last = held.without?.[mark]
  return last && (reading.asOf === null ? last.order > reading.order : last.asOf > reading.asOf && last.at > reading.order) ? last : undefined
}
/** Of two readings of one work, the later: by the server's clock, or by this tab's order when either has no time of its own. */
export function latestOf(item: AgentWorkItem, other: AgentWorkItem | undefined): AgentWorkItem {
  if (!other) return item
  const one = readingOf(item), two = readingOf(other)
  return (one.asOf === null || two.asOf === null ? two.order > one.order : two.asOf > one.asOf) ? other : item
}
/** `next`: the same work with readings the server has confirmed since its page. */
export function settledFrom(item: AgentWorkItem, next: AgentWorkItem): AgentWorkItem {
  const reading = readings.get(item)
  if (next !== item && reading) readings.set(next, reading)
  return next
}

const NOTHING = { own: false, other: false }
const ownKey = (item: AgentWorkItem) => item.identity.kind === 'session' ? conversationKey(item.space_id, item.identity.source_id) : null
/**
 * `workUnreadPrompt` with what this tab knows: the rows and the personal count
 * both ask here, so a count can never disagree with a row about the same work.
 *
 * A conversation read together with the work, or later, says itself whether
 * anything goes on in it, and whether anything in it is still unread. Which
 * work an unread reply belongs to only the work's own page says, so a later
 * status can end what the page named but adds nothing to it: the numbers are
 * read again for that (`AttentionStore.catchUp`).
 */
export function shownUnread(item: AgentWorkItem, statuses: ConversationStatusStore, local: readonly LocalActivity[], until?: number) {
  const key = ownKey(item)
  if (key && statuses.isRefused(key)) return NOTHING
  const reading = readingOf(item)
  return workUnreadPrompt(item, (sessionId): KnownConversation => {
    const held = statuses.get(conversationKey(item.space_id, sessionId))
    if (!held || !isAsNew(held, reading)) return sentSince(local, item.space_id, sessionId, reading.order) ? { activity: 'executing' } : {}
    const { activity, unread } = shownFacts(statuses, local, item.space_id, sessionId, until)!, over = held.status?.unread && overSince(held, 'unread', reading)
    // An unread version this work names no conversation for is none of a conversation's to answer.
    if (!listsUnread(item, sessionId)) return { activity }
    return { activity, unread: over ? statuses.receipts.isUnread(conversationKey(item.space_id, sessionId), null, over.order, until) : unread }
  })
}

/**
 * What a work is counted for now, each with the conversations it says so in:
 * none when only the work itself does. Absent when it is not counted.
 */
export type WorkMarks = { needs?: readonly string[]; unread?: readonly string[] }
/** The marks of a work under its shown group (`shownGroup`), for this viewer. */
export function shownMarks(item: AgentWorkItem, statuses: ConversationStatusStore, local: readonly LocalActivity[], viewer?: string): WorkMarks {
  const prompts = (of: AgentWorkItem) => { const { own, other } = shownUnread(of, statuses, local); return own || other }
  const holding = () => [...new Set([...item.unread_session_ids ?? [], ...item.read_states.flatMap(read => read.unread ? read.conversation_session_id ?? [] : [])])]
  return {
    ...(item.group === 'needs_you' ? { needs: [...new Set(owedBy(item, viewer).flatMap(reason => reasonSession(item, reason) ?? []))] } : {}),
    // Each conversation by itself: its reply may still wait for that conversation to end.
    ...(prompts(item) ? { unread: holding().filter(id => prompts(settledFrom(item, { ...item, unread_session_ids: [id], read_states: item.read_states.filter(read => read.conversation_session_id === id) }))) } : {}),
  }
}

/** The group of a work the viewer owes no decision, by what goes on in it and its own unread. */
const groupOf = (item: AgentWorkItem, activity: ConversationActivity | null, prompt: { own: boolean; other: boolean }) => attentionGroup({
  activity,
  needs_you: false,
  awaits_other: item.reasons.some(reason => reason.kind !== 'resource'),
  unread_prompt: prompt.own || prompt.other,
})
/**
 * Everything this work's page lists as waiting for a person is in its own
 * conversation, as far as the page can tell: a reason no conversation is named
 * for is the work's own, one of a Run the page does not list may be anywhere.
 */
const asksOnlyIn = (item: AgentWorkItem, sessionId: string) => item.reasons.every(reason => !('responsible' in reason)
  || (reasonSession(item, reason) ?? ('run_id' in reason && !item.runs.some(run => run.run_id === reason.run_id) ? undefined : sessionId)) === sessionId)
/** Whether everything its page lists as owed in a conversation's own work is settled there since, by a later status. */
function isAnswered(item: AgentWorkItem, held: HeldStatus | undefined): boolean {
  const reading = readingOf(item)
  return Boolean(held && isAsNew(held, reading) && (!held.status?.needs_you || overSince(held, 'needs', reading))
    && reading.own?.needs_you && asksOnlyIn(reading.sent, item.identity.source_id))
}

/**
 * The group a list shows a work in. The page's own group stands until something
 * learned since (a later reading of its conversation, a confirmed reading or
 * command) changes the answer of the protocol's one rule (`attentionGroup`);
 * then that answer does, so the heading, its number and the row's mark change
 * at one moment.
 *
 * A status speaks for every work in its conversation. What goes on there is
 * the conversation's own work's as well, so that counts at once; whose a new
 * reply or question is only a page of works says, and until one does neither
 * moves it. An outline tells of the question; it names no unread version, so a
 * reply waits for the work itself. Nor does a status name a reason: it ends
 * only what could not be owed anywhere else, and any other decision stays until
 * a page says it is made.
 *
 * Asked again about a work already moved, the answer is the same. `until`:
 * only with what was confirmed to this tab before that order.
 */
export function shownGroup(item: AgentWorkItem, statuses: ConversationStatusStore, local: readonly LocalActivity[], until?: number): AgentWorkItem['group'] {
  const key = ownKey(item)
  if (key && statuses.isRefused(key)) return 'idle'
  const held = key ? statuses.get(key) : undefined, reading = readingOf(item), { sent, own } = reading
  if ([item, latestOf(item, held?.work)].some(work => work.group === 'needs_you' && !isAnswered(work, held))) return 'needs_you'
  const facts = held && isAsNew(held, reading) ? shownFacts(statuses, local, item.space_id, item.identity.source_id, until) : undefined
  const now = groupOf(item, facts ? facts.activity : workActivity(item), shownUnread(item, statuses, local, until))
  const then = groupOf(sent, facts ? own?.activity ?? null : workActivity(sent), workUnreadPrompt(sent))
  return item.group !== 'needs_you' && now === then ? item.group : now
}

const NONE: ReadonlySet<string> = new Set()
/** The server's order within a group; groups themselves are ordered by the list. */
export const latestFirst = (items: readonly AgentWorkItem[]) =>
  [...items].sort((a, b) => Date.parse(b.last_activity_at) - Date.parse(a.last_activity_at) || (a.work_key < b.work_key ? -1 : 1))
/**
 * A list page as this tab knows it now: each loaded work under its shown group,
 * the complete server counts corrected by exactly those moves, and without a
 * work the current list no longer keeps or a group filter no longer matches.
 * Nothing is said about works the page does not hold, and the page itself stays
 * as the server sent it, so a later answer simply replaces both. Returns the
 * same page when nothing moved.
 *
 * `countedAt`: when the counts were asked for (`nextOrder`). Of a work read
 * before that they include whatever its conversations have said since, so only
 * what was confirmed to this tab after it still moves them. `apart`: works read
 * in another state than the counts. What is learned of one since may be in them
 * already, so for it they stand as the server counted them.
 */
export function shownPage(page: AgentAttentionPage, query: Pick<AgentAttentionQueryInput, 'view' | 'group'>, statuses: ConversationStatusStore, local: readonly LocalActivity[], countedAt = 0, apart: ReadonlySet<string> = NONE): AgentAttentionPage {
  let moved = false
  const counts = { ...page.counts }, before = local.filter(entry => entry.order < countedAt)
  /** The work in this group, or nothing where the current list no longer keeps it. */
  const placed = (item: AgentWorkItem, group: AgentWorkItem['group']) => {
    if (group === item.group) return item
    const next = settledFrom(item, { ...item, group })
    return query.view === 'history' || isRetainedWork(next, page.as_of) ? next : null
  }
  const placedThen = ({ sent }: WorkReading) => {
    const then = settledFrom(sent, statuses.receipts.settle(sent, countedAt))
    return placed(then, shownGroup(then, statuses, before, countedAt))
  }
  const items = page.items.flatMap(item => {
    const reading = readingOf(item), now = placed(item, shownGroup(item, statuses, local))
    const then = apart.has(item.work_key) ? now : reading.order < countedAt ? placedThen(reading) : item
    if (now === item && then === item) return [item]
    moved = true
    if (now?.group !== then?.group) {
      if (then) counts[then.group] = Math.max(0, counts[then.group] - 1)
      if (now) counts[now.group]++
    }
    return now && (!query.group || query.group === now.group) ? [now] : []
  })
  return moved ? { ...page, items: latestFirst(items), counts } : page
}
