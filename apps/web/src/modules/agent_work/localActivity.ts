import { RUN_TERMINAL_STATUS_VALUES, type AgentAttentionReason } from '@rainver/protocol'

/**
 * Immediate row feedback for a command this tab has in flight. It is a
 * presentation hint only: it never writes, never grants, and never replaces
 * what the attention projection says once that projection has caught up.
 */
export type LocalActivityKind = 'sending' | 'approving' | 'stopping'
/** Where a row's feedback is shown; each settles independently because each reads its own attention window. */
export type LocalActivityContext = 'for_me' | 'directory'

export type LocalActivity = {
  id: number
  kind: LocalActivityKind
  /** Source Space: rows in another Space never match, even for the same ids. */
  spaceId: string
  /** The exact conversation a message went to, when it exists. */
  sessionId: string | null
  /** The exact Run a decision or stop targets. */
  runId: string | null
  /** The exact authorization request decided; other requests of that Run stay visible. */
  requestId: string | null
  phase: 'pending' | 'confirmed'
  /** Confirmed: the Runs the server said it started for a message. */
  runIds: readonly string[]
  /** Confirmed: the Run's status the command's own reread returned. */
  runStatus: string | null
  settledIn: ReadonlySet<LocalActivityContext>
}

export type LocalActivityStart = {
  kind: LocalActivityKind; spaceId: string | undefined | null
  sessionId?: string | null; runId?: string | null; requestId?: string | null
}
export type LocalActivityHandle = {
  /** The server accepted the command; keep the row steady until the projection shows the result. */
  confirm: (result?: { sessionId?: string | null; runIds?: readonly string[]; runStatus?: string | null }) => void
  /** Failure, abort, unmount or a superseded request: the row returns to what the server last said. */
  end: () => void
}

/**
 * Upper bound for a confirmed hint whose result never reaches a mounted
 * window (another window shows it, or access changed). Only ends the local
 * hint; it never decides a Run's or reason's state.
 */
export const CONFIRMED_HINT_MS = 30_000
const TERMINAL = new Set<string>(RUN_TERMINAL_STATUS_VALUES)
const NOOP: LocalActivityHandle = { confirm: () => {}, end: () => {} }

export class LocalActivityStore {
  private entries = new Map<number, LocalActivity>()
  private timers = new Map<number, ReturnType<typeof setTimeout>>()
  private listeners = new Set<() => void>()
  private next = 1
  private closed = false
  snapshot: readonly LocalActivity[] = []

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  getSnapshot = () => this.snapshot
  private publish() {
    this.snapshot = [...this.entries.values()]
    for (const listener of this.listeners) listener()
  }
  private remove(id: number) {
    clearTimeout(this.timers.get(id)); this.timers.delete(id)
    if (this.entries.delete(id)) this.publish()
  }

  begin(start: LocalActivityStart): LocalActivityHandle {
    if (this.closed || !start.spaceId) return NOOP
    const id = this.next++
    this.entries.set(id, {
      id, kind: start.kind, spaceId: start.spaceId, sessionId: start.sessionId ?? null, runId: start.runId ?? null,
      requestId: start.requestId ?? null, phase: 'pending', runIds: [], runStatus: null, settledIn: new Set(),
    })
    this.publish()
    let done = false
    return {
      confirm: result => {
        const entry = this.entries.get(id)
        if (done || !entry) return
        done = true
        const runIds = result?.runIds ?? []
        // A message without known Runs has nothing to converge on; the projection alone shows it.
        if (!entry.runId && !runIds.length) { this.remove(id); return }
        this.entries.set(id, { ...entry, phase: 'confirmed', sessionId: result?.sessionId ?? entry.sessionId, runIds, runStatus: result?.runStatus ?? null })
        this.timers.set(id, setTimeout(() => this.remove(id), CONFIRMED_HINT_MS))
        this.publish()
      },
      end: () => {
        if (done) return
        done = true
        this.remove(id)
      },
    }
  }

  /** The row in this context now shows the projected result; later windows there no longer need the hint. */
  settle(context: LocalActivityContext, ids: readonly number[]) {
    let changed = false
    for (const id of ids) {
      const entry = this.entries.get(id)
      if (!entry || entry.phase !== 'confirmed' || entry.settledIn.has(context)) continue
      this.entries.set(id, { ...entry, settledIn: new Set([...entry.settledIn, context]) })
      changed = true
    }
    if (changed) this.publish()
  }

  open() { this.closed = false }
  /** Account disposal: every hint ends; subscribers stay attached for a StrictMode remount. */
  close() {
    this.closed = true
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear(); this.entries.clear()
    this.publish()
  }
}

/** What one row knows from its own attention window. */
export type ActivityRow = {
  spaceId: string
  /** Conversations this row is the exact source of (a Session's own work, or a directory conversation). */
  sessionIds: readonly string[]
  runs: readonly { run_id: string; status: string }[]
  reasons: readonly AgentAttentionReason[]
  /**
   * Whether the context's whole window (every row it read, not only this one)
   * lists this Run of this Space. A send converges only once all of its Runs are
   * listed there; defaults to this row's own Runs.
   */
  listed?: (runId: string) => boolean
}
/** Exact key of a Run in a window: the same id in another Space is another Run. */
export const windowRunKey = (spaceId: string, runId: string) => `${spaceId}:${runId}`
export type RowActivity = {
  /** A command still waiting for its answer; shown beside, never instead of, the row's own state. */
  pending: LocalActivityKind | null
  /** A confirmed command whose Run the projection has not shown yet. */
  running: boolean
  /** Reasons a confirmed decision answered; every other reason stays visible. */
  resolved: (reason: AgentAttentionReason) => boolean
  /** Entries this row's window has caught up with. */
  converged: number[]
}

const PRIORITY: Record<LocalActivityKind, number> = { stopping: 3, approving: 2, sending: 1 }
const decides = (entry: LocalActivity, reason: AgentAttentionReason) => entry.requestId
  ? reason.kind === 'authorization' && reason.authorization_request_id === entry.requestId
  : (reason.kind === 'authorization' || reason.kind === 'run_decision') && reason.run_id === entry.runId

/** Pure: the feedback a row shows for this tab's own commands, matched by exact source Space and ids. */
export function rowActivity(entries: readonly LocalActivity[], row: ActivityRow, context: LocalActivityContext): RowActivity {
  const status = new Map(row.runs.map(run => [run.run_id, run.status]))
  let pending: LocalActivityKind | null = null
  let running = false
  const resolving: LocalActivity[] = []
  const converged: number[] = []
  const show = (kind: LocalActivityKind) => { if (!pending || PRIORITY[kind] > PRIORITY[pending]) pending = kind }
  const listed = row.listed ?? ((id: string) => status.has(id))
  for (const entry of entries) {
    if (entry.spaceId !== row.spaceId || entry.settledIn.has(context)) continue
    if (!entry.runId) {
      // A message (or a decision continuing a conversation): its conversation's row, until the
      // window lists every Run the server said it started. One of them listed (or seen ended)
      // says nothing about the others, so the row stays running for those.
      const own = Boolean(entry.sessionId && row.sessionIds.includes(entry.sessionId))
      if (!own && !entry.runIds.some(id => status.has(id))) continue
      if (entry.phase === 'pending') show(entry.kind)
      else if (entry.runIds.every(listed)) converged.push(entry.id)
      else if (own) running = true
      continue
    }
    if (!status.has(entry.runId) && !row.reasons.some(reason => 'run_id' in reason && reason.run_id === entry.runId)) continue
    if (entry.phase === 'pending') { show(entry.kind); continue }
    const current = status.get(entry.runId!)
    if (entry.kind === 'stopping') {
      // Accepted is not stopped: it stays "stopping" until the projection shows the Run cancelling or ended.
      if (!current || current === 'cancelling' || TERMINAL.has(current)) converged.push(entry.id)
      else show('stopping')
      continue
    }
    // A decision converges once the projection no longer carries the decided reason or the Run left review.
    if (!row.reasons.some(reason => decides(entry, reason)) || (current && current !== 'waiting_for_review')) { converged.push(entry.id); continue }
    resolving.push(entry)
    if (entry.runStatus && entry.runStatus !== 'waiting_for_review' && !TERMINAL.has(entry.runStatus)) running = true
  }
  return { pending, running, converged, resolved: reason => resolving.some(entry => decides(entry, reason)) }
}

/** Stop and abandon end a Run; approve, reject and resume answer its decision. Other commands show nothing. */
export function runActionActivity(kind: string): LocalActivityKind | null {
  if (kind === 'stop' || kind === 'abandon') return 'stopping'
  if (kind === 'approve' || kind === 'reject' || kind === 'resume') return 'approving'
  return null
}
