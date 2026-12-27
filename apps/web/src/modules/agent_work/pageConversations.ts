import { namedConversations, workActivity, type AgentAttentionPage, type AgentAttentionReadState, type AgentAttentionReason, type AgentWorkItem, type ConversationStatus } from '@rainver/protocol'
import { conversationKey, readingSubjectKey } from './readingSubjectKey'

const ownSession = (item: Pick<AgentWorkItem, 'identity'>) => item.identity.kind === 'session' ? item.identity.source_id : undefined
/** The conversation a reason certainly belongs to. A proposal or a Task's own decision names none. */
export function reasonSession(item: Pick<AgentWorkItem, 'identity' | 'runs'>, reason: AgentAttentionReason): string | undefined {
  if (reason.kind === 'awaiting_answer') return reason.session_id
  const run = 'run_id' in reason ? item.runs.find(run => run.run_id === reason.run_id) : undefined
  return run && (run.session_id ?? ownSession(item))
}
/** The conversation a reading belongs to. A server that attributes none leaves a conversation's own work to speak for its replies. */
const readSession = (item: Pick<AgentWorkItem, 'identity' | 'unread_session_ids'>, read: AgentAttentionReadState) => read.conversation_session_id
  ?? (!item.unread_session_ids && (read.subject.kind === 'message' || read.subject.kind === 'run_result') ? ownSession(item) : undefined)
/** Whether a work holds an unread version in this conversation, as its page or a later receipt says. */
export const listsUnread = (item: Pick<AgentWorkItem, 'identity' | 'unread_session_ids' | 'read_states'>, sessionId: string): boolean =>
  Boolean(item.unread_session_ids?.includes(sessionId)) || item.read_states.some(read => read.unread && readSession(item, read) === sessionId)
/** What a work still waits for a person to answer: the viewer, where they are known. */
export const owedBy = (item: Pick<AgentWorkItem, 'reasons'>, viewer?: string) =>
  item.reasons.filter(reason => 'responsible' in reason && reason.responsible.kind === 'user' && (!viewer || reason.responsible.id === viewer))
/** Whether a work says that this conversation waits for the viewer. A reason that names no conversation speaks for the work's own. */
export function asksIn(item: AgentWorkItem, sessionId: string, viewer?: string): boolean {
  if (item.group !== 'needs_you') return false
  const own = ownSession(item), owed = owedBy(item, viewer).map(reason => reasonSession(item, reason) ?? own)
  return owed.length ? owed.includes(sessionId) : own === sessionId
}

/** What one page's works say together of one conversation. `own`: the conversation's own work, which speaks for all that goes on in it. */
type Said = { spaceId: string; sessionId: string; own?: AgentWorkItem; active?: boolean; unread: AgentWorkItem[]; needs: AgentWorkItem[] }
/** By conversation, with the works that say it is unread and those that say it waits for the viewer. */
export function said(items: Iterable<AgentWorkItem>, viewer?: string): Map<string, Said> {
  const found = new Map<string, Said>()
  for (const item of items) {
    const own = ownSession(item), held = new Set(item.read_states.map(read => readSession(item, read)))
    const named = new Set([own, ...held, ...item.unread_session_ids ?? [], ...item.active_session_ids ?? [], ...item.reasons.map(reason => reasonSession(item, reason))])
    for (const id of named) {
      if (!id) continue
      const key = conversationKey(item.space_id, id)
      const word = found.get(key) ?? { spaceId: item.space_id, sessionId: id, unread: [], needs: [] }
      found.set(key, word)
      if (id === own) word.own = item
      // `active_session_ids` answers only for conversations that hold a reply of this work.
      if (item.active_session_ids?.includes(id)) word.active = true
      else if (item.active_session_ids && (held.has(id) || item.unread_session_ids?.includes(id))) word.active ??= false
      if (listsUnread(item, id)) word.unread.push(item)
      if (asksIn(item, id, viewer)) word.needs.push(item)
    }
  }
  return found
}
const subjects = (items: readonly AgentWorkItem[]) => new Set(items.flatMap(item => item.read_states.map(read => readingSubjectKey(read.subject))))

export type PageConversations = {
  /** Every conversation the page speaks for; one without a status has nothing to show. */
  keys: string[]
  statuses: ConversationStatus[]
  /** The page says all there is to say of them, so they need no read of their own. */
  complete: boolean
}
/**
 * What a page of works says of their conversations at the moment it was read.
 *
 * A server released before `conversations` leaves that to the works, and none
 * of them speaks for another's reply in the same conversation. What the works
 * this window held before (`previous`) said then and no longer say is over;
 * anything else `known` stays until the conversation's own status is read.
 */
export function pageConversations(page: AgentAttentionPage, previous: readonly AgentWorkItem[], known: (key: string) => ConversationStatus | null | undefined, viewer?: string): PageConversations {
  if (page.conversations) {
    return { keys: namedConversations(page.items).map(({ space_id, session_id }) => conversationKey(space_id, session_id)), statuses: page.conversations, complete: true }
  }
  const now = said(page.items, viewer), listed = new Set(page.items.map(item => item.work_key))
  // A work missing from a page that has more after it may only have moved there.
  const spokenFor = previous.filter(item => !page.next_cursor || listed.has(item.work_key))
  const before = said(spokenFor, viewer)
  let told: Set<string> | undefined
  const statuses: ConversationStatus[] = []
  const keys = new Set([...now.keys(), ...before.keys()])
  for (const key of keys) {
    const word = now.get(key), was = before.get(key), { spaceId, sessionId } = (word ?? was)!
    const last = known(key), rest = (last?.unread && last.unread_states || []).filter(read =>
      !(told ??= subjects([...page.items, ...spokenFor])).has(readingSubjectKey(read.subject)))
    // A work with more Runs than its page holds cannot name them all.
    const versions = word?.unread.map(item => item.runs_next_cursor ? [] : item.read_states.filter(read => read.unread && readSession(item, read) === sessionId)) ?? []
    // Unread nobody has named is explained by the works that held it here; otherwise it is somebody else's.
    const unnamed = Boolean(last?.unread && !last.unread_states?.length && !was?.unread.length)
    const unread = versions.length > 0 || rest.length > 0 || unnamed
    const active = word?.own ? workActivity(word.own) : word?.active === undefined ? last?.activity ?? null : word.active ? last?.activity ?? 'active' : null
    const integration = word?.own ? word.own.workspace_integration_status : last?.workspace_integration_status
    const status: ConversationStatus = { space_id: spaceId, session_id: sessionId, activity: active,
      needs_you: Boolean(word?.needs.length || last?.needs_you && !was?.needs.length), unread,
      ...(unread ? { unread_states: versions.some(states => !states.length) || !versions.length && unnamed ? [] : [...versions.flat(), ...rest] } : {}),
      ...(integration ? { workspace_integration_status: integration } : {}) }
    if (status.activity || status.needs_you || status.unread || integration) statuses.push(status)
  }
  return { keys: [...keys], statuses, complete: false }
}
