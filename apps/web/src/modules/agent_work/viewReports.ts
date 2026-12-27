import { ATTENTION_SCOPE_CHANGED, type AgentAttentionReadState, type AgentAttentionViewRequest, type AgentAttentionViewResult } from '@rainver/protocol'
import { commandOutcomeUnknown } from '../../api/operations'
import { refusalCode } from '../../api/transport'
import { readingSubjectKey } from './readingSubjectKey'

export const VIEW_REPORT_DELAY_MS = 300
export const VIEW_REPORT_BATCH = 200
/** A failed report is tried again by itself this often, after 1, 2 and 4 seconds; from then on only an event asks again. */
export const VIEW_REPORT_RETRIES = 3
/**
 * Conflicts that say only that something the report names, or its access, changed while the server was checking it:
 * nothing was written, and asking again is checked against what there is then. Servers released before
 * `attention_scope_changed` name the operation's own code.
 */
const CHANGED_MEANWHILE = new Set<string | undefined>([ATTENTION_SCOPE_CHANGED, 'demotion_exposure_changed', 'release_room_changed', 'operation_conflict', undefined])
/**
 * What a failed report calls for. `same`: its answer was lost or is still being worked on, so only the same request
 * under the same key can settle it. `anew`: it wrote nothing, so whatever is on screen by then is reported as a new
 * request. `refused`: this account may not, or not now; nothing repeats it by itself.
 */
function remedy(failure: unknown): 'same' | 'anew' | 'refused' {
  const status = (failure as { status?: number } | undefined)?.status, code = refusalCode(failure)
  if (failure instanceof TypeError || status && status >= 500 || code === 'idempotency_in_progress') return 'same'
  return status === 409 && CHANGED_MEANWHILE.has(code) ? 'anew' : 'refused'
}
/**
 * One displayed message: its id and a fingerprint of the body shown. A reply
 * updated in place keeps its id, and the server reads it as a new revision, so
 * a changed fingerprint is a new view of that message. A bare id has none.
 */
export type ShownMessage = string | { id: string; shown: string }
export type ShownRunResult = NonNullable<AgentAttentionViewRequest['run_results']>[number]
/**
 * Fingerprint of what a surface shows of a message: the same inputs the server
 * revision covers (body and open-question flag), never the revision itself.
 */
export function shownVersion(content: string, awaitingAnswer = false): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < content.length; i++) hash = Math.imul(hash ^ content.charCodeAt(i), 0x01000193)
  return `${content.length.toString(36)}.${(hash >>> 0).toString(36)}${awaitingAnswer ? '.q' : ''}`
}
/** One mounted surface: displayed id → fingerprint; `reported` holds id+fingerprint evidence. `group` names the explicit open (if any) that may pause it. */
export type ViewReportGroup = object
type Subject = { message_id: string } | { result: ShownRunResult }
type Surface = { shown: Map<string, Subject>; reported: Set<string>; group?: ViewReportGroup }
const evidence = (id: string, shown: string) => `${id}\u0000${shown}`
function shownMap(messages: ShownMessage[], results: ShownRunResult[]) {
  const map = new Map<string, Subject>()
  for (const message of messages) {
    const { id, shown } = typeof message === 'string' ? { id: message, shown: '' } : message
    map.set(evidence(id, shown), { message_id: id })
  }
  for (const result of results) map.set(JSON.stringify([result.run_id, result.attempt_id, result.revision]), { result })
  return map
}
/** One issued request; a manual decision checks only the requests it awaited. */
type Report = { done: Promise<void>; failed: boolean; failure?: unknown }
type Viewing = { spaceId: string; sessionId: string; surfaces: Map<object, Surface>; paused: Set<object>;
  pending: Set<Report>; reads: Map<string, AgentAttentionReadState>; flushing: boolean; failures: number; refused: boolean;
  retry?: { keys: string[]; idempotencyKey: string }; timer?: ReturnType<typeof setTimeout> }
const viewingKey = (spaceId: string, sessionId: string) => `${spaceId}:${sessionId}`
export const isReadingForeground = () => document.visibilityState === 'visible' && document.hasFocus()

/**
 * One account's "I displayed these messages" reports, from every conversation
 * surface alike. Reports are idempotent: the server records a
 * read only for a message still unread. Each surface reports a displayed
 * message once per shown body while the page is in the foreground (an in-place update is
 * shown again) and again when the tab returns; a Session sends one batch
 * at a time for the union of its unpaused surfaces.
 *
 * What a failed report covered stays unreported. Every later attempt, by itself or after an event (`recover`), is
 * made from what is on screen then: a surface that has left, a manual decision or another account ends it.
 */
export class ViewReporter {
  private viewing = new Map<string, Viewing>()
  private departed = new Set<Viewing>()
  private closed = false
  private lifetime = new AbortController()
  constructor(private readonly send: (body: AgentAttentionViewRequest, signal: AbortSignal, idempotencyKey: string) => Promise<AgentAttentionViewResult>, private readonly foreground: () => boolean = isReadingForeground) {}
  /** Reopen after React's effect cleanup/replay and schedule the mounted surfaces. */
  start() { this.closed = false; if (this.lifetime.signal.aborted) this.lifetime = new AbortController(); for (const current of this.viewing.values()) this.schedule(current) }
  /** One mounted surface's current displayed set; an empty set only stops its earlier reports. */
  displayed(surface: object, spaceId: string, sessionId: string, messages: ShownMessage[], group?: ViewReportGroup, results: ShownRunResult[] = []) {
    const current = this.entry(spaceId, sessionId)
    const existing = current.surfaces.get(surface)
    const shown = shownMap(messages, results)
    if (existing) { existing.shown = shown; existing.group = group }
    else current.surfaces.set(surface, { shown, reported: new Set(), group })
    current.refused = false
    this.schedule(current)
  }
  /** The surface unmounted; other surfaces of the same Session keep reporting. */
  left(surface: object, spaceId: string, sessionId: string) {
    const current = this.viewing.get(viewingKey(spaceId, sessionId))
    if (!current?.surfaces.delete(surface)) return
    this.vacate(current)
  }
  /** The explicit open that paused its surfaces ended. */
  release(group: object, spaceId: string, sessionId: string) {
    const current = this.viewing.get(viewingKey(spaceId, sessionId))
    if (!current?.paused.delete(group)) return
    this.vacate(current)
  }
  /** The person is back in front of the page, which is a new view of everything on it. */
  resume() { for (const { surfaces } of this.viewing.values()) for (const surface of surfaces.values()) surface.reported.clear(); this.recover() }
  /** The server answers again, or the person asked: whatever is on screen and still unreported is tried again. Nothing already reported is a new view. */
  recover() { for (const current of this.viewing.values()) { current.failures = 0; current.refused = false; this.schedule(current) } }
  /** The stream announced a change, perhaps the one a report met: what is still unreported is tried once, without another round of its own retries. */
  changed() { for (const current of this.viewing.values()) this.schedule(current) }
  /**
   * Stop one explicit open's surfaces before an explicit unread and wait for
   * every report already issued for that Session. Only one of those awaited
   * that may still have been recorded can fail the decision; return the
   * Session's committed reads.
   */
  async pause(group: object, spaceId: string, sessionId: string): Promise<AgentAttentionReadState[]> {
    if (this.closed) throw new DOMException('Attention account closed', 'AbortError')
    // The summary can be open before its transcript finishes loading. Reserve
    // the paused group now so its later displayed set cannot race the decision.
    const current = this.entry(spaceId, sessionId)
    current.paused.add(group)
    const related = [...this.departed].filter(view => view.spaceId === spaceId && view.sessionId === sessionId)
    related.push(current)
    const awaited = related.flatMap(view => [...view.pending])
    await Promise.all(awaited.map(report => report.done))
    if (this.closed || this.viewing.get(viewingKey(spaceId, sessionId)) !== current) throw new DOMException('Conversation view closed', 'AbortError')
    const failed = awaited.find(report => report.failed && commandOutcomeUnknown(report.failure))
    if (failed) throw failed.failure
    return related.flatMap(view => [...view.reads.values()])
  }
  close() { this.closed = true; this.lifetime.abort(); for (const current of this.viewing.values()) clearTimeout(current.timer); this.viewing.clear(); this.departed.clear() }
  private entry(spaceId: string, sessionId: string) {
    const key = viewingKey(spaceId, sessionId)
    let current = this.viewing.get(key)
    if (!current) { current = { spaceId, sessionId, surfaces: new Map(), paused: new Set(), pending: new Set(), reads: new Map(), flushing: false, failures: 0, refused: false }; this.viewing.set(key, current) }
    return current
  }
  private vacate(current: Viewing) {
    if (current.surfaces.size || current.paused.size) return
    clearTimeout(current.timer); current.timer = undefined
    this.viewing.delete(viewingKey(current.spaceId, current.sessionId))
    // Closing a surface cannot undo a report the server may already be writing.
    // A quick reopen must still order its manual decision after that request.
    if (current.pending.size) this.departed.add(current)
  }
  private unsent(current: Viewing) {
    const subjects = new Map<string, Subject>()
    for (const surface of current.surfaces.values()) {
      if (surface.group && current.paused.has(surface.group)) continue
      for (const [key, subject] of surface.shown) if (!surface.reported.has(key)) subjects.set(key, subject)
    }
    return [...subjects]
  }
  private live(current: Viewing) { return !this.closed && this.foreground() && this.viewing.get(viewingKey(current.spaceId, current.sessionId)) === current }
  private schedule(current: Viewing, delay = VIEW_REPORT_DELAY_MS) {
    if (current.timer || current.flushing || current.refused || !this.live(current) || !this.unsent(current).length) return
    current.timer = setTimeout(() => { current.timer = undefined; void this.flush(current) }, delay)
  }
  /** One serialized loop per Session; each batch recomputes what is still unreported. */
  private async flush(current: Viewing) {
    if (current.flushing) return
    current.flushing = true
    const signal = this.lifetime.signal
    let retryDelay = 0
    try {
      while (!signal.aborted && this.live(current)) {
        const unsent = this.unsent(current)
        const retry = current.retry
        const available = new Map(unsent)
        const replay = retry?.keys.every(key => available.has(key)) ? retry : undefined
        const subjects = replay ? replay.keys.map(key => [key, available.get(key)!] as const) : unsent.slice(0, VIEW_REPORT_BATCH)
        if (!subjects.length) return
        current.retry = undefined
        const idempotencyKey = replay?.idempotencyKey ?? crypto.randomUUID()
        const batch = new Set(subjects.map(([key]) => key))
        const message_ids = [...new Set(subjects.flatMap(([, subject]) => 'message_id' in subject ? [subject.message_id] : []))]
        const run_results = subjects.flatMap(([, subject]) => 'result' in subject ? [subject.result] : [])
        // The evidence this batch covers, as displayed when it was sent: a body
        // that changes while the request is in flight remains unreported.
        const sent = [...current.surfaces.values()].map(surface => ({ surface,
          keys: [...surface.shown.keys()].filter(key => batch.has(key)) }))
        const report: Report = { done: Promise.resolve(), failed: false }
        report.done = this.send({ space_id: current.spaceId, session_id: current.sessionId, message_ids,
          ...(run_results.length ? { run_results } : {}) }, signal, idempotencyKey).then(result => {
          if (signal.aborted) return
          current.failures = 0
          for (const { surface, keys } of sent) for (const key of keys) surface.reported.add(key)
          for (const state of result.read_states) {
            const key = readingSubjectKey(state.subject)
            if ((current.reads.get(key)?.state_version ?? -1) < state.state_version) current.reads.set(key, state)
          }
        }, failure => {
          report.failed = true
          report.failure = failure
        })
        current.pending.add(report)
        await report.done
        current.pending.delete(report)
        if (!current.pending.size) this.departed.delete(current)
        if (report.failed) {
          const next = remedy(report.failure)
          // Reusing the operation key prevents a lost response from turning a
          // committed read into a second decision after a manual unread. A
          // conflict is remembered under its key, so only a new one is checked.
          if (next === 'same') current.retry = { keys: [...batch], idempotencyKey }
          if (next === 'refused') current.refused = true
          else if (current.failures < VIEW_REPORT_RETRIES) retryDelay = 1_000 * 2 ** current.failures++
          return
        }
      }
    } finally {
      current.flushing = false
      if (retryDelay) this.schedule(current, retryDelay)
    }
  }
}
