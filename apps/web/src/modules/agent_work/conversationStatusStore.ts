import { CONVERSATION_STATUS_BATCH, promptsUnread, type AgentAttentionReadState, type AgentWorkItem, type ConversationStatus } from '@rainver/protocol'
import { agentAttentionApi } from '../../api/client'
import { isTabShown } from '../../lib/tabReturn'
import { failureKind } from './attentionError'
import { nextOrder } from './localActivity'
import { ReadingReceipts } from './readingReceipts'
import { conversationKey } from './readingSubjectKey'
import { SpaceAccess } from './spaceAccess'
export { conversationKey }

export const STATUS_READ_TIMEOUT_MS = 15_000
export const STATUS_RETRY_BASE_MS = 5000
export const STATUS_RETRY_MAX_MS = 60_000
/** Conversations remembered after every list that showed them has gone; the least recently used go first. */
export const STATUSES_KEPT = 4000

/**
 * The latest reading of one conversation. `status: null`: the server had
 * nothing to show for it (idle, read, or not readable). `asOf` is the server's
 * clock at that reading. `order` is this tab's own (`nextOrder`): a command
 * confirmed before it is included. `at`: when it arrived, by the same count.
 * `turn` is the announced change it is as new as. `partial`: it is what a page
 * said through its works, which may leave out another's reply or decision.
 * `exact`: the server itself named every unread version. `version`: the state
 * it was read in, by the stream's name for it, where the answer said so.
 * A status does not say for which work in the conversation it is unread or
 * waits. `work`: its own one, as the last page that listed it did. `without`:
 * the last reading, not a `partial` one, that had no such mark; what any work
 * had said of it before is over.
 */
export type HeldStatus = { status: ConversationStatus | null; asOf: number; order: number; at: number; turn: number; partial: boolean; exact: boolean; version?: string; work?: AgentWorkItem; without?: { [mark in Mark]?: Pick<HeldStatus, 'asOf' | 'order' | 'at'> } }
export type Mark = 'unread' | 'needs'
/** After a refusal, or out of its Space: known to show nothing, so no older page or local hint speaks for it. Any later answer replaces it. */
const REFUSED: HeldStatus = { status: null, asOf: 0, order: Infinity, at: 0, turn: -1, partial: false, exact: true }
/**
 * One answer about conversations: `asOf` by the server's clock, asked for at
 * `began`. `turn`: the announced change it is as new as, or null when it is
 * only partial and leaves their own status to be read. `pushed`: by the stream
 * itself, which speaks last of two answers of the same instant. `version`: the
 * stream's name for the state it was read in, if the answer has it. `works`:
 * the conversations' own ones that it lists.
 */
export type StatusReading = { asOf: number; began: number; turn: number | null; pushed?: boolean; version?: string; works?: ReadonlyMap<string, AgentWorkItem> }
const NONE: ReadonlySet<string> = new Set()
const spaceOf = (key: string) => key.slice(0, key.indexOf(':'))
const prompts = (status: ConversationStatus | null | undefined) => Boolean(status && promptsUnread(status))
/**
 * A server released before `unread_states` says only that something is unread.
 * That is what this tab knew already, unless the answer newly prompts: then it
 * may be another reply, which no reading confirmed here can end.
 */
function named(status: ConversationStatus | null, known: ConversationStatus | null | undefined): ConversationStatus | null {
  if (!status?.unread || status.unread_states) return status
  const same = known?.unread && (prompts(known) || !prompts(status))
  return { ...status, unread_states: same && known.unread_states || [] }
}

/**
 * What every list, group and number knows of a conversation, for one account.
 *
 * Every answer that speaks of a conversation is one reading of it, whichever
 * way it came: its own status read, a stream frame, a snapshot, a page of any
 * list. They all come here, and of two readings the one made later by the
 * server's clock stands, whichever arrives last. On top lies only what the
 * server has confirmed to this tab since: exact readings (`receipts`) and
 * accepted sends.
 *
 * A status read is made for what is on screen and no page has just brought:
 * when the stream announces another version, on reconnect, for a row that
 * mounts without a current reading, or after a confirmed command. Never on a
 * timer; in batches, one request at a time. A failed read keeps what is known
 * and retries with backoff. A hidden tab reads nothing: what it wants is read
 * when it returns (`refresh`).
 *
 * Leaving the screen is not news: a conversation keeps its reading, within
 * `STATUSES_KEPT`, and is only checked again when it returns after a change.
 * A refusal removes everything, and from then on a conversation shows nothing
 * until an answer of its own: one successful status read, even of one row,
 * reads every row still refused again, and nothing asked for before the
 * refusal revives it.
 */
export class ConversationStatusStore {
  readonly receipts = new ReadingReceipts(key => this.held.get(key))
  /** Which Spaces an answer may speak of, for every answer of this account: a conversation's status and a page's works alike. */
  readonly access = new SpaceAccess()
  private readonly watched = new Map<string, Set<() => void>>()
  /** Least recently used first. */
  private readonly held = new Map<string, HeldStatus>()
  private needed = NONE
  private readonly wanted = new Set<string>()
  private closed = false
  private scheduled = false
  private request: AbortController | undefined
  /** What the request under way asks for, and as of which change. */
  private asking: { keys: ReadonlySet<string>; turn: number } | undefined
  private retry: ReturnType<typeof setTimeout> | undefined
  private failures = 0
  /** Counts the changes announced to this tab. An answer is as new as the turn it was asked for in. */
  turn = 0
  /** The latest reading of all: one made after it includes every command that one does. */
  private latest = { asOf: 0, order: 0 }
  /** When the current connection was opened: what was read before it does not hold its first answers back. */
  private since = 0
  /** Refused once: without an answer of its own a conversation shows nothing, however old the refusal. */
  private refused = false
  private refusedAt = 0
  private readonly observers = new Set<() => void>()
  /** Moves whenever any reading or receipt does, for readers of many conversations at once. */
  revision = 0
  /**
   * `ahead`: conversations an answer prompts as unread, or has waiting for the
   * viewer, that this tab did not know so: news, or only never read before.
   * `isLive`: the stream announces changes now, so what is held is current
   * until it does. `answered`: a status read succeeded.
   */
  constructor(private readonly owner: { ahead?: (keys: string[]) => void; isLive?: () => boolean; answered?: () => void } = {}) {}

  /** `undefined`: not read yet. */
  get(key: string): HeldStatus | undefined { return this.held.get(key) ?? (this.refused || this.access.isOut(spaceOf(key)) ? REFUSED : undefined) }
  isRefused(key: string) { return this.get(key) === REFUSED }

  observe = (listener: () => void) => { this.observers.add(listener); return () => { this.observers.delete(listener) } }

  watch(key: string, listener: () => void) {
    const listeners = this.watched.get(key) ?? new Set(), held = this.held.get(key)
    const returns = !listeners.size
    this.watched.set(key, listeners.add(listener))
    if (held) { this.held.delete(key); this.held.set(key, held) }
    const asked = this.asking?.turn === this.turn && this.asking.keys.has(key)
    if (!asked && (!held || held.turn < this.turn || returns && this.owner.isLive?.() === false)) this.want([key])
    return () => {
      listeners.delete(listener)
      if (listeners.size || this.watched.get(key) !== listeners) return
      this.watched.delete(key); this.wanted.delete(key)
    }
  }

  /** Something changed: whatever is not read again from now on may be out of date. */
  outdate() { this.turn++ }
  /** Reads what is on screen and still older than the last change, and what the numbers need of a refused account. */
  update() { this.want([...[...this.watched.keys()].filter(key => (this.get(key)?.turn ?? -1) < this.turn), ...[...this.needed].filter(key => this.isRefused(key))]) }
  /** Something may have changed: read every conversation on screen again. */
  refresh() { this.outdate(); this.update() }
  /** This tab knows of something their last reading may not include. What is shown is read again now; anything else when it returns. */
  ask(keys: readonly string[]) {
    for (const key of keys) { const held = this.held.get(key); if (held && !this.isShown(key)) held.turn = -1 }
    this.want(keys.filter(this.isShown))
  }
  /** The stream said of these, too, that nothing has changed. */
  stand(keys: Iterable<string>) {
    for (const key of keys) { const held = this.held.get(key); if (held) held.turn = this.turn }
  }
  /** Read again as unchanged after `order`, so what was confirmed before it is included. */
  confirm(keys: Iterable<string>, order: number) {
    let moved = false
    for (const key of keys) {
      const held = this.held.get(key)
      if (!held || held.turn < this.turn || held.order >= order) continue
      this.held.set(key, { ...held, order }); this.emit(key)
      moved = true
    }
    if (moved) this.announce()
  }
  /** Never let go of these while they are the ones the numbers are counted from. */
  keep(keys: Iterable<string>) { this.needed = new Set(keys) }
  /** On screen, or behind the numbers. */
  private isShown = (key: string) => this.watched.has(key) || this.needed.has(key)

  /** Nobody asks after a Space the person is out of. */
  private want(keys: Iterable<string>) {
    if (this.closed) return
    for (const key of keys) if (!this.access.isOut(spaceOf(key))) this.wanted.add(key)
    clearTimeout(this.retry); this.retry = undefined
    if (this.scheduled || this.request || !this.wanted.size || !isTabShown()) return
    // Rows mounting together share one read.
    this.scheduled = true
    queueMicrotask(() => { this.scheduled = false; void this.read() })
  }

  private async read() {
    if (this.closed || this.request) return
    const request = new AbortController()
    this.request = request
    try {
      while (this.wanted.size && isTabShown()) {
        const keys = [...this.wanted].slice(0, CONVERSATION_STATUS_BATCH)
        for (const key of keys) this.wanted.delete(key)
        let timer: ReturnType<typeof setTimeout> | undefined
        const attempt = new AbortController()
        const cancel = () => attempt.abort()
        request.signal.addEventListener('abort', cancel, { once: true })
        const began = nextOrder(), turn = this.turn
        this.asking = { keys: new Set(keys), turn }
        try {
          const page = await Promise.race([
            agentAttentionApi.conversationStatuses(keys, { signal: attempt.signal }),
            new Promise<never>((_, reject) => { timer = setTimeout(() => { reject(new Error('Conversation status timed out')); cancel() }, STATUS_READ_TIMEOUT_MS) }),
          ])
          if (request.signal.aborted) return
          this.failures = 0
          // Of a conversation a partial page spoke of meanwhile this answer may know more, but not whether it is as new.
          this.want(this.take(keys, page.items, { asOf: Date.parse(page.as_of), began, turn, version: page.version }))
          // Access is back. Each row still refused is authorized by its own read; an answered one never is asked
          // again here, and another refusal ends the round, so this cannot repeat by itself.
          if (this.refused) this.want([...this.watched.keys(), ...this.needed].filter(key => this.isRefused(key)))
          this.owner.answered?.()
        } catch (error) {
          if (request.signal.aborted) return
          if (failureKind(error) === 'denied') { this.forget(); return }
          for (const key of keys) if (this.isShown(key) && this.access.admits(spaceOf(key), began)) this.wanted.add(key)
          const delay = Math.min(STATUS_RETRY_MAX_MS, STATUS_RETRY_BASE_MS * 2 ** this.failures++)
          clearTimeout(this.retry)
          this.retry = setTimeout(() => { this.retry = undefined; this.want([]) }, delay)
          return
        } finally {
          clearTimeout(timer)
          request.signal.removeEventListener('abort', cancel)
        }
      }
    } finally {
      if (this.request === request) { this.request = undefined; this.asking = undefined }
    }
  }

  /**
   * One reading of all these conversations; one without a status has nothing
   * to show. It says nothing of a Space the person was out of since it was
   * made. Returns those a partial page overtook while this was being read.
   */
  take(keys: Iterable<string>, statuses: readonly ConversationStatus[], { asOf, began, turn, pushed, version, works }: StatusReading): string[] {
    if (this.closed || began < this.refusedAt) return []
    const at = nextOrder(), order = this.orderOf(asOf, began)
    if (asOf >= this.latest.asOf) this.latest = { asOf, order }
    const found = new Map(statuses.map(status => [conversationKey(status.space_id, status.session_id), status]))
    const ahead: string[] = [], behind: string[] = []
    for (const key of keys) {
      if (!this.access.admits(spaceOf(key), order)) continue
      const held = this.held.get(key)
      // Of two of the same instant, the one that arrived while the other was being read stands.
      if (held && (held.asOf > asOf || held.asOf === asOf && !pushed && held.at > began) && !(held.order < this.since && began >= this.since)) {
        if (held.partial && held.at > began) behind.push(key)
        continue
      }
      const answer = found.get(key) ?? null
      // What this tab knew by then, with every reading confirmed before the answer was asked for.
      const known = held?.status && { ...held.status, unread: this.receipts.isUnread(key, held.status, held.order, order) }
      const status = named(answer, known), partial = turn === null
      const without = (mark: Mark, has?: boolean) => has || partial ? held?.without?.[mark] : { asOf, order, at }
      this.held.delete(key)
      // Announced even when it says the same: a later answer also ends what this tab showed ahead of it.
      this.held.set(key, { status, asOf, order, at, turn: turn ?? held?.turn ?? -1, partial, exact: !partial && (!answer?.unread || answer.unread_states !== undefined), version, work: works?.get(key) ?? held?.work,
        without: { unread: without('unread', status?.unread), needs: without('needs', status?.needs_you) } })
      const unread = prompts(status) && this.receipts.isUnread(key, status, order)
      if (!prompts(known) && unread || !known?.needs_you && status?.needs_you) ahead.push(key)
      this.emit(key)
    }
    this.trim()
    this.announce()
    if (ahead.length) this.owner.ahead?.(ahead)
    return behind
  }
  /** How new an answer is by this tab's own order: read by the server after another one, it includes all that one was asked after. */
  orderOf(asOf: number, began: number) { return asOf >= this.latest.asOf ? Math.max(began, this.latest.order) : began }
  private trim() {
    if (this.held.size <= STATUSES_KEPT) return
    for (const key of [...this.held.keys()]) {
      if (this.held.size <= STATUSES_KEPT) return
      if (!this.isShown(key)) this.held.delete(key)
    }
  }
  private emit(key: string) { for (const listener of this.watched.get(key) ?? []) listener() }
  private announce() { this.revision++; for (const listener of this.observers) listener() }

  /** The server confirmed exactly these readings to this tab; `sessionId` displayed them. Their conversations show it at once. */
  settle(spaceId: string, states: readonly AgentAttentionReadState[], sessionId?: string | null) {
    if (this.closed) return
    const touched = this.receipts.hold(spaceId, states, sessionId)
    for (const key of touched) {
      const held = this.held.get(key)
      if (held) this.held.set(key, { ...held })
      this.emit(key)
    }
    this.announce()
    // What does not name its versions cannot say whether anything else is unread: the server can.
    this.ask(touched.filter(key => { const held = this.held.get(key); return held && (!held.exact || held.status?.unread && !held.status.unread_states?.length) }))
  }

  /** Access was refused: nothing read under it stays on screen, nor comes back from an older page. */
  private forget(refused = true) {
    this.refused = refused
    if (refused) this.refusedAt = nextOrder()
    this.wanted.clear(); this.held.clear(); this.receipts.clear()
    for (const key of this.watched.keys()) this.emit(key)
    this.announce()
  }
  deny() { this.stop(); this.forget() }
  /**
   * The person is out of these Spaces, or was refused there: nothing read in
   * them until now stays, whoever still shows it, and no answer already asked
   * for brings it back. What is on screen asks again for itself, except in a
   * Space the membership list says they are out of (`access`).
   */
  leave(isLeft: (spaceId: string) => boolean) {
    const keys = [...new Set([...this.held.keys(), ...this.watched.keys(), ...this.asking?.keys ?? []])].filter(key => isLeft(spaceOf(key)))
    for (const id of new Set(keys.map(spaceOf))) if (!this.access.isOut(id)) this.access.lose(id)
    this.receipts.leave(isLeft)
    for (const key of keys) { this.held.delete(key); this.wanted.delete(key); this.emit(key) }
    this.announce()
    this.want(keys.filter(key => this.watched.has(key)))
  }
  /** Back in these Spaces. Nothing is known of them yet; whoever brings the person back also reads what is on screen. */
  enter(spaceIds: readonly string[]) {
    for (const id of spaceIds) this.access.enter(id)
    for (const key of this.watched.keys()) if (spaceIds.includes(spaceOf(key))) this.emit(key)
    this.announce()
  }
  /** A new connection: its answers are not held back by what an earlier one said. */
  connected(order: number) { this.since = order }
  private stop() {
    clearTimeout(this.retry); this.retry = undefined
    this.request?.abort(); this.request = undefined
    this.failures = 0
  }
  /** Account disposal; subscribers stay attached for a StrictMode remount. */
  close() { this.closed = true; this.stop(); this.forget(false); this.access.clear(); this.latest = { asOf: 0, order: 0 }; this.needed = NONE }
  open() { this.closed = false; this.refresh() }
}
