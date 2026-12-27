import type { AgentAttentionReadState, AgentWorkItem, ConversationStatus } from '@rainver/protocol'
import { nextOrder } from './localActivity'
import { conversationKey, readingSubjectKey } from './readingSubjectKey'

/** Beyond these only what a held reading still needs is kept (`trim`). */
const RECEIPTS_KEPT = 1000
type Receipt = { spaceId: string; state: AgentAttentionReadState; order: number; conversation: string | null }
/** One exact version: its subject, revision and, for a result, its attempt. */
const versionKey = (spaceId: string, { subject }: AgentAttentionReadState) =>
  JSON.stringify([spaceId, readingSubjectKey(subject), subject.revision, subject.kind === 'run_result' ? subject.attempt_id : null])

/**
 * The exact versions the server has confirmed to this tab as read, or as
 * marked unread again. Any answer may have been read before one of them, so
 * each settles its own version wherever that version appears, by the server's
 * `state_version`, and never another reply, revision or conversation.
 */
export class ReadingReceipts {
  private readonly held = new Map<string, Receipt>()
  private readonly byConversation = new Map<string, Set<string>>()
  /** `readingOf`: the latest reading held of a conversation, which is shown together with its receipts. */
  constructor(private readonly readingOf: (conversation: string) => { status: ConversationStatus | null; order: number } | undefined = () => undefined) {}

  /** `sessionId`: the conversation that displayed them, for a server that does not attribute them itself. Returns the conversations they speak of. */
  hold(spaceId: string, states: readonly AgentAttentionReadState[], sessionId?: string | null): string[] {
    const touched = new Set<string>(), order = nextOrder()
    for (const state of states) {
      const key = versionKey(spaceId, state), known = this.held.get(key)
      if (known && known.state.state_version > state.state_version) continue
      const session = state.conversation_session_id ?? sessionId
      const conversation = session ? conversationKey(spaceId, session) : known?.conversation ?? null
      this.drop(key)
      this.held.set(key, { spaceId, state, order, conversation })
      if (!conversation) continue
      touched.add(conversation)
      const versions = this.byConversation.get(conversation) ?? new Set()
      this.byConversation.set(conversation, versions.add(key))
    }
    if (this.held.size > RECEIPTS_KEPT) this.trim()
    return [...touched]
  }
  /**
   * The oldest go first, but none that the reading held of its conversation
   * still needs: an older one would say the opposite again without it, as it
   * names this version as unread, or the person marked it unread since. The
   * conversation's next reading has it included.
   */
  private trim() {
    const named = new Map<string, ReadonlySet<string>>()
    const isNeeded = (key: string, { state, order, conversation }: Receipt) => {
      const reading = conversation ? this.readingOf(conversation) : undefined
      if (!conversation || !reading || reading.order >= order) return false
      if (state.unread) return true
      let versions = named.get(conversation)
      if (!versions) named.set(conversation, versions = new Set(reading.status?.unread_states?.map(read => versionKey(reading.status!.space_id, read))))
      return versions.has(key)
    }
    for (const [key, receipt] of this.held) {
      if (this.held.size <= RECEIPTS_KEPT) return
      if (!isNeeded(key, receipt)) this.drop(key)
    }
  }

  /** What was confirmed after `order`. */
  since(order: number): AgentAttentionReadState[] { return [...this.held.values()].flatMap(receipt => receipt.order > order ? [receipt.state] : []) }

  /** What was confirmed in these Spaces says nothing of what is read there from now on. */
  leave(isLeft: (spaceId: string) => boolean) { for (const [key, { spaceId }] of [...this.held]) if (isLeft(spaceId)) this.drop(key) }

  private drop(key: string) {
    const conversation = this.held.get(key)?.conversation
    if (!this.held.delete(key) || !conversation) return
    const versions = this.byConversation.get(conversation)
    if (versions?.delete(key) && !versions.size) this.byConversation.delete(conversation)
  }

  private settled(spaceId: string, read: AgentAttentionReadState, until = Infinity): AgentAttentionReadState {
    const receipt = this.held.get(versionKey(spaceId, read)), next = receipt?.state
    if (!next || receipt.order >= until) return read
    const confirmsDerivedRead = read.state_version === next.state_version && read.unread && !read.manual_unread && !next.unread
    if (read.state_version >= next.state_version && !confirmsDerivedRead) return read
    return next.conversation_session_id || !read.conversation_session_id ? next : { ...next, conversation_session_id: read.conversation_session_id }
  }

  /** This work with what was confirmed since its page was read (and before `until`); the same object when that is nothing. */
  settle(item: AgentWorkItem, until?: number): AgentWorkItem {
    if (!this.held.size) return item
    const reads = item.read_states.map(read => this.settled(item.space_id, read, until))
    if (reads.every((read, index) => read === item.read_states[index])) return item
    const unread = reads.some(read => read.unread) || Boolean(item.runs_next_cursor && item.unread)
    const attributed = new Set(reads.flatMap(read => read.conversation_session_id ? [read.conversation_session_id] : []))
    const stillUnread = new Set(reads.flatMap(read => read.unread && read.conversation_session_id ? [read.conversation_session_id] : []))
    const unread_session_ids = item.unread_session_ids && [...new Set([
      ...item.unread_session_ids.filter(id => unread && (item.runs_next_cursor || !attributed.has(id))),
      ...stillUnread,
    ])].sort()
    return { ...item, read_states: reads, unread, unread_session_ids }
  }

  /**
   * Whether a conversation last read as `status`, after everything confirmed
   * before `order`, holds an unread version now. Unread that names no version
   * stays: no receipt proves that all of it was read. `until`: only what was
   * confirmed before that order.
   */
  isUnread(key: string, status: ConversationStatus | null, order: number, until = Infinity): boolean {
    if (status?.unread) {
      const named = status.unread_states ?? []
      if (!named.length) return true
      const before = (read: AgentAttentionReadState) => (this.held.get(versionKey(status.space_id, read))?.order ?? Infinity) < until
      if (named.some(read => !before(read) || this.settled(status.space_id, read).unread)) return true
    }
    // The person marked a version unread after this reading called it read.
    for (const version of this.byConversation.get(key) ?? []) {
      const receipt = this.held.get(version)!
      if (receipt.state.unread && receipt.order > order && receipt.order < until) return true
    }
    return false
  }

  clear() { this.held.clear(); this.byConversation.clear() }
}
