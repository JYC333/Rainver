import { attentionGroup, isRetainedWork, namedConversations, strongestActivity, workPromptsUnread, workUnreadPrompt, AgentAttentionGroupSchema, AgentAttentionQuerySchema, AgentAttentionStreamFrameSchema,
  type AgentAttentionPage, type AgentAttentionQueryInput, type AgentAttentionReadState, type AgentAttentionReason, type AgentAttentionStreamFrame, type AgentAttentionViewResult, type AgentWorkItem, type ConversationActivity, type ConversationStatus, type ConversationStatusPage } from '@rainver/protocol'
import { deferred, workRun } from './fixtures.test-support'

/** What a test says about one work; the server derives everything a client is told from it. */
type Held = {
  item: Pick<AgentWorkItem, 'identity' | 'work_key' | 'space_id' | 'project_id' | 'title' | 'mine' | 'operations'>
  activity: ConversationActivity | null
  /** Conversations its Runs speak in; a conversation's own work speaks in its own. */
  sessions: string[]
  replies: AgentAttentionReadState[]
  reasons: AgentAttentionReason[]
  at: number
}
export const VIEWER = 'user'
const GROUPS = AgentAttentionGroupSchema.options

/**
 * A small attention server. It changes at moments of its own clock, and every
 * route answers from one of them, by the protocol's own rules, so no answer in
 * a test can contradict another read at the same moment. An answer is read
 * when it is asked for and arrives when the test lets it (`hold`).
 */
export class AttentionServer {
  /** False: released before a page speaks for its works' conversations, and the viewer's own for all of them. */
  constructor(readonly names = true) {}
  private clock = Date.parse('2026-10-20T12:00:00Z')
  private changes = 0
  private readonly works = new Map<string, Held>()
  private sent: { version: string; page: string } | null = null
  private seq = 0
  private readonly gates = new Map<string, Promise<void>>()
  /** The Spaces the viewer is out of: nothing in them is theirs to read. */
  private readonly shut = new Set<string>()

  private change(held: Held, business = true) { this.clock += 1000; this.changes++; if (business) held.at = this.clock }
  private held(key: string) { const held = this.works.get(key); if (!held) throw new Error(`No work ${key}`); return held }
  /** Nothing changes, but time passes. */
  wait(ms = 1000) { this.clock += ms }

  add(kind: AgentWorkItem['identity']['kind'], id: string, { space = 'space-b', project = 'project-b', room = 'room-b', title = id, mine = true, sessions, activity = null }: {
    space?: string; project?: string | null; room?: string | null; title?: string; mine?: boolean; sessions?: string[]; activity?: ConversationActivity | null } = {}) {
    const held: Held = { activity, replies: [], reasons: [], at: this.clock, sessions: sessions ?? (kind === 'session' ? [id] : []),
      item: { identity: { kind, source_id: id }, work_key: id, space_id: space, project_id: project, title, mine, operations: kind === 'session' ? [{ kind: 'open_session', space_id: space, session_id: id, room_id: room, agent_id: 'agent-b' }] : [] } }
    this.works.set(id, held); this.change(held)
    return id
  }
  /** The viewer is out of a Space from now on, or in it again. */
  leaves(space: string) { this.shut.add(space); this.clock += 1000; this.changes++ }
  joins(space: string) { this.shut.delete(space); this.clock += 1000; this.changes++ }
  /** Whether a query names a Space the server refuses. */
  refuses({ space_id }: AgentAttentionQueryInput) { return Boolean(space_id && this.shut.has(space_id)) }
  /** Access is gone, or the work is no longer current. */
  remove(key: string) { this.change(this.held(key)); this.works.delete(key) }
  /** An Agent goes on, or (null) the last one ended. */
  runs(key: string, activity: ConversationActivity | null) { const held = this.held(key); held.activity = activity; this.change(held) }
  /** An Agent's reply, unread. Without `session` it is in the work's first conversation. */
  replies(key: string, id: string, session = this.held(key).sessions[0]) {
    const held = this.held(key)
    held.replies.push({ subject: { kind: 'message', schema_version: 1, message_id: id, revision: 'r1' }, unread: true, manual_unread: false, read_at: null, state_version: 0, conversation_session_id: session! })
    this.change(held)
  }
  /** Somebody has to decide something of this work, by default the viewer. */
  asks(key: string, reason: Partial<AgentAttentionReason> & { kind: AgentAttentionReason['kind'] } = { kind: 'awaiting_answer' }) {
    const held = this.held(key), responsible = { kind: 'user' as const, id: VIEWER, display_name: 'Reader' }
    const defaults = reason.kind === 'awaiting_answer' ? { message_id: `question-${key}`, session_id: held.sessions[0], agent_id: 'agent-b' } : {}
    held.reasons.push({ ...defaults, responsible, ...reason } as AgentAttentionReason); this.change(held)
  }
  decided(key: string) { const held = this.held(key); held.reasons = []; this.change(held) }
  /** Reading what these messages show, as `recordViews` answers it, or marking them unread again. */
  reads(ids: readonly string[], unread = false): AgentAttentionViewResult {
    const states: AgentAttentionReadState[] = []
    for (const held of this.works.values()) held.replies = held.replies.map(state => {
      if (state.subject.kind !== 'message' || !ids.includes(state.subject.message_id)) return state
      const next = { ...state, unread, manual_unread: unread, read_at: unread ? null : new Date(this.clock).toISOString(), state_version: state.state_version + 1 }
      states.push(next); this.change(held, false)
      return next
    })
    return { read_count: states.length, read_states: states }
  }

  private activityIn(session: string) {
    return strongestActivity([...this.works.values()].filter(held => held.sessions.includes(session)).map(held => held.activity))
  }
  private item({ item, activity, sessions, replies, reasons, at }: Held): AgentWorkItem {
    const own = item.identity.kind === 'session' ? item.identity.source_id : null
    const unread = replies.filter(state => state.unread), holding = [...new Set(replies.map(state => state.conversation_session_id!))]
    const shown: AgentWorkItem = { ...item, source_run_id: null, access_level: 'full', group: 'idle', responsible: { kind: 'user', id: VIEWER, display_name: 'Reader' }, task_status: null, task_completed_at: null,
      activity: own ? this.activityIn(own) : activity, reasons, read_states: replies, unread: unread.length > 0,
      runs: [workRun({ run_id: `run-${item.work_key}`, status: activity === null ? 'succeeded' : activity === 'awaiting_person' ? 'waiting_for_review' : activity === 'queued' ? 'queued' : activity === 'cancelling' ? 'cancelling' : 'running',
        turn_state: activity === null ? 'done' : 'working', ended_at: activity === null ? new Date(at).toISOString() : null, session_id: sessions[0] ?? null })],
      unread_session_ids: [...new Set(unread.map(state => state.conversation_session_id!))].sort(), active_session_ids: holding.filter(session => this.activityIn(session)).sort(),
      last_activity_at: new Date(at).toISOString(), visible_run_count: 1, runs_next_cursor: null }
    const owed = reasons.filter(reason => 'responsible' in reason)
    // Unread cannot be asked about before the group: only a decision the viewer owes changes it, and that is what `needs_you` says.
    const needs_you = owed.some(reason => 'responsible' in reason && reason.responsible.id === VIEWER)
    const prompt = workUnreadPrompt({ ...shown, group: needs_you ? 'needs_you' : 'idle' })
    // Whoever has to answer it has the work in their own list, whosesoever it is (`isMine` on the server).
    return { ...shown, mine: item.mine || needs_you, group: attentionGroup({ activity: shown.activity!, needs_you, awaits_other: owed.length > 0, unread_prompt: prompt.own || prompt.other }) }
  }
  private status(space_id: string, session_id: string): ConversationStatus | null {
    if (this.shut.has(space_id)) return null
    const works = [...this.works.values()].filter(held => held.item.space_id === space_id)
    const unread = works.flatMap(held => held.replies.filter(state => state.unread && state.conversation_session_id === session_id))
    const needs_you = works.some(held => held.reasons.some(reason => 'responsible' in reason && reason.responsible.id === VIEWER
      && (reason.kind === 'awaiting_answer' ? reason.session_id : 'run_id' in reason ? held.sessions[0] : held.item.identity.kind === 'session' ? held.item.identity.source_id : null) === session_id))
    const status = { space_id, session_id, activity: this.activityIn(session_id), needs_you, unread: unread.length > 0, ...(this.names && unread.length ? { unread_states: unread } : {}) }
    return status.activity || status.needs_you || status.unread ? status : null
  }

  private get asOf() { return new Date(this.clock).toISOString() }
  private listed(query: AgentAttentionQueryInput) {
    const { scope, space_id, project_id, view } = AgentAttentionQuerySchema.parse(query)
    return [...this.works.values()].map(held => this.item(held)).filter(item => !this.shut.has(item.space_id) && (scope === 'all_visible' || item.mine) && (!space_id || item.space_id === space_id) && (!project_id || item.project_id === project_id)
      && (view === 'history' || isRetainedWork(item, this.asOf)))
      .sort((a, b) => GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group) || Date.parse(b.last_activity_at) - Date.parse(a.last_activity_at) || (a.work_key < b.work_key ? -1 : 1))
  }
  private window(query: AgentAttentionQueryInput = {}): AgentAttentionPage {
    const { group, limit, cursor } = AgentAttentionQuerySchema.parse(query)
    const all = this.listed(query), from = Number(cursor ?? 0), eligible = group ? all.filter(item => item.group === group) : all
    const items = eligible.slice(from, from + limit), counts = { needs_you: 0, recently_finished: 0, working: 0, waiting: 0, idle: 0 }
    for (const item of all) counts[item.group]++
    return structuredClone({ items, counts, next_cursor: from + limit < eligible.length ? String(from + limit) : null, as_of: this.asOf,
      ...(this.names ? { conversations: namedConversations(items).flatMap(({ space_id, session_id }) => this.status(space_id, session_id) ?? []) } : {}) })
  }
  /** What a list's own read answers: of the works the stream counts, with its name and total for that moment (`readAttentionPage`). */
  page(query: AgentAttentionQueryInput = {}): AgentAttentionPage {
    const { scope, space_id, project_id, group, view } = AgentAttentionQuerySchema.parse(query)
    const counted = this.names && scope === 'mine' && view === 'current' && !space_id && !project_id && !group
    return { ...this.window(query), ...(counted ? { version: this.version, unread_count: this.unread } : {}) }
  }
  statuses(keys: readonly string[]): ConversationStatusPage {
    return structuredClone({ as_of: this.asOf, items: keys.flatMap(key => { const at = key.indexOf(':'); return this.status(key.slice(0, at), key.slice(at + 1)) ?? [] }), ...(this.names ? { version: this.version } : {}) })
  }
  private get version() { return `v${this.changes}` }
  private get unread() { return this.listed({}).filter(item => workPromptsUnread(item)).length }
  /** The stream's next look at the viewer's own works (`agentAttentionStream.ts`). `first`: of a new connection. */
  frame(first = false): AgentAttentionStreamFrame {
    const page = this.window(), shown = JSON.stringify([page.items, page.next_cursor, page.conversations])
    const changed = first || this.sent?.version !== this.version, moved = first || changed && this.sent?.page !== shown
    this.seq = first ? 1 : this.seq + 1
    this.sent = { version: this.version, page: shown }
    return AgentAttentionStreamFrameSchema.parse({ type: first ? 'attention.snapshot' : changed ? 'attention.invalidation' : 'attention.heartbeat', seq: this.seq, version: this.version, page: moved ? page : null,
      counts: page.counts, unread_count: this.unread, notices: [] })
  }
  snapshot(): AgentAttentionStreamFrame {
    const page = this.window()
    return AgentAttentionStreamFrameSchema.parse({ type: 'attention.snapshot', seq: 1, version: this.version, page, counts: page.counts, unread_count: this.unread, notices: [] })
  }

  /** From now on what this route reads waits; the returned function lets it all arrive and ends the wait. Held again, only what is asked from then on waits longer. */
  hold(route: 'statuses' | 'list' | 'snapshot' | 'views') {
    const gate = deferred<void>()
    this.gates.set(route, gate.promise)
    return () => { if (this.gates.get(route) === gate.promise) this.gates.delete(route); gate.resolve() }
  }
  /** Read at this moment, delivered when the route is not held. */
  async answer<T>(route: 'statuses' | 'list' | 'snapshot' | 'views', read: () => T): Promise<T> {
    const answer = read()
    await this.gates.get(route)
    return answer
  }
}
