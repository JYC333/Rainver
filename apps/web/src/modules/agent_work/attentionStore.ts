import type { AgentAttentionPage, AgentAttentionQueryInput, AgentAttentionReadState, AgentAttentionStreamFrame, AgentWorkItem } from '@rainver/protocol'
import { AgentAttentionQuerySchema, attentionUnreadBadge } from '@rainver/protocol'
import { agentAttentionApi, ApiRequestError } from '../../api/client'
import { readingSubjectKey, sameReadingRevision } from './readingSubjectKey'
export type AttentionError = 'denied' | 'offline' | 'failed'
export function failureKind(error: unknown): AttentionError {
  // 409 is `account_switched`: this tab's account is no longer the browser's, and retrying cannot change that.
  // A 401 is being checked against /me. Keep reconnecting unless AuthProvider
  // confirms sign-out and unmounts the stream.
  if (error instanceof ApiRequestError && [403, 404, 409].includes(error.status)) return 'denied'
  return !navigator.onLine || error instanceof TypeError ? 'offline' : 'failed'
}
export const queryKey = (query: AgentAttentionQueryInput) => JSON.stringify(AgentAttentionQuerySchema.parse(query))
export const PERSONAL_QUERY = queryKey({})
type ListState = { page: AgentAttentionPage | null; error: AttentionError | null; loading: boolean }
export type AttentionEntry = { key: string; state: ListState; pages: number; listeners: Set<() => void>; request?: AbortController; token: number; dirty: boolean; lastRefresh: number; timer?: ReturnType<typeof setTimeout> }
export const FILTER_REFRESH_MS = 5000
const MAX_VIEW_RECEIPTS = 1000

const indexReads = (states: readonly AgentAttentionReadState[]) => new Map(states.map(state => [readingSubjectKey(state.subject), state]))
const unreadCount = (items: readonly AgentWorkItem[]) => items.reduce((count, item) => count + Number(attentionUnreadBadge(item)), 0)
const viewReceiptKey = (spaceId: string, { subject }: AgentAttentionReadState) =>
  JSON.stringify([spaceId, readingSubjectKey(subject), subject.revision, subject.kind === 'run_result' ? subject.attempt_id : null])

function reconcileReads(item: AgentWorkItem, bySubject: ReadonlyMap<string, AgentAttentionReadState>) {
  const reads = item.read_states.map(old => {
    const next = bySubject.get(readingSubjectKey(old.subject))
    const confirmsDerivedRead = next && old.state_version === next.state_version && old.unread && !old.manual_unread && !next.unread
    return next && (old.state_version < next.state_version || confirmsDerivedRead) && sameReadingRevision(old.subject, next.subject) ? next : old
  })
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

/** One account lifetime: a personal stream window and only mounted filtered windows. */
export class AttentionStore {
  private localReceipts = new WeakSet<AgentAttentionReadState>()
  private viewReceipts = new Map<string, AgentAttentionReadState>()
  entries = new Map<string, AttentionEntry>()
  listeners = new Set<() => void>()
  state = { unread: 0, needsYou: 0, freshness: 'connecting', version: '', seq: 0 }
  closed = false
  entry(key: string) {
    let entry = this.entries.get(key)
    if (!entry) { entry = { key, state: { page: null, error: null, loading: false }, pages: 1, listeners: new Set(), token: 0, dirty: false, lastRefresh: 0 }; this.entries.set(key, entry) }
    return entry
  }
  /** Work-level positive knowledge only; unsettled/multipage windows mean unknown. */
  isWorkRead(workKey: string) {
    const current = (entry: AttentionEntry) => entry.pages === 1 && !entry.state.loading && !entry.state.error && !entry.timer && !entry.dirty
    const personal = this.entries.get(PERSONAL_QUERY)
    if (personal && !current(personal)) return false
    const item = personal?.state.page?.items.find(item => item.work_key === workKey)
    if (item) return !item.unread
    return [...this.entries.values()].some(entry => entry.listeners.size && current(entry) && entry.state.page?.items.some(item => item.work_key === workKey && !item.unread))
  }
  emit(entry?: AttentionEntry) { for (const listener of entry?.listeners ?? this.listeners) listener() }
  set(entry: AttentionEntry, next: Partial<ListState>) { entry.state = { ...entry.state, ...next }; this.emit(entry) }
  private acceptPage(entry: AttentionEntry, page: AgentAttentionPage, next: Partial<ListState> = {}) {
    // An in-flight list read or precomputed stream frame may precede a
    // committed view receipt. Preserve newer decisions only for matching rows.
    const previous = new Map(entry.state.page?.items.map(item => [item.work_key, item.read_states.filter(state => this.localReceipts.has(state))]))
    this.set(entry, { ...next, page: { ...page, items: page.items.map(item => {
      const states = previous.get(item.work_key)
      const held = states?.length ? reconcileReads(item, indexReads(states)) : item
      const receipts = held.read_states.flatMap(state => {
        const receipt = this.viewReceipts.get(viewReceiptKey(item.space_id, state))
        return receipt ? [receipt] : []
      })
      return receipts.length ? reconcileReads(held, indexReads(receipts)) : held
    }) } })
  }
  private adjustUnread(delta: number) {
    if (!delta || !this.state.version) return
    this.state = { ...this.state, unread: Math.max(0, this.state.unread + delta) }
    this.emit()
  }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  begin() { this.state = { ...this.state, seq: 0, freshness: 'connecting' }; this.emit() }
  status(freshness: string, error?: AttentionError) {
    this.state = { ...this.state, freshness }; this.emit()
    if (error) for (const entry of this.entries.values()) this.set(entry, { error })
  }
  deny() {
    this.viewReceipts.clear()
    this.state = { unread: 0, needsYou: 0, freshness: 'denied', version: '', seq: 0 }; this.emit()
    for (const entry of this.entries.values()) { clearTimeout(entry.timer); entry.timer = undefined; entry.request?.abort(); entry.token++; this.set(entry, { page: null, loading: false, error: 'denied' }) }
  }
  apply(frame: AgentAttentionStreamFrame, live = true): boolean {
    if (this.closed || live && frame.seq <= this.state.seq) return false
    if (live && frame.seq !== this.state.seq + 1) return false
    if (frame.type === 'attention.denied') { this.deny(); return true }
    const changed = frame.version !== this.state.version
    this.state = { unread: !changed && !frame.page ? this.state.unread : frame.unread_count,
      needsYou: frame.counts?.needs_you ?? frame.page?.counts.needs_you ?? this.state.needsYou,
      freshness: live ? 'live' : 'snapshot', version: frame.version, seq: live ? frame.seq : 0 }; this.emit()
    const personal = this.entry(PERSONAL_QUERY)
    if (!frame.page && frame.counts && personal.state.page) this.set(personal, { page: { ...personal.state.page, counts: frame.counts } })
    if (frame.page && !personal.listeners.size) {
      // Off-page pagination is disposable; keep the Shell window authoritative and
      // invalidate any older list response before replacing it with the stream page.
      clearTimeout(personal.timer); personal.timer = undefined; personal.request?.abort(); personal.token++
      personal.pages = 1; personal.dirty = false
      this.acceptPage(personal, frame.page, { loading: false, error: null })
      this.adjustUnread(unreadCount(personal.state.page!.items) - unreadCount(frame.page.items))
    } else if (frame.page && personal.pages === 1 && !personal.state.loading) {
      this.acceptPage(personal, frame.page, { error: null })
      this.adjustUnread(unreadCount(personal.state.page!.items) - unreadCount(frame.page.items))
    } else if ((frame.page || personal.state.error || changed && personal.pages > 1) && personal.listeners.size) this.invalidate(personal)
    if (changed || frame.type === 'attention.snapshot' || frame.type === 'attention.resync') for (const entry of this.entries.values()) if (entry.key !== PERSONAL_QUERY && entry.listeners.size) {
      if (frame.type === 'attention.snapshot' || frame.type === 'attention.resync') void this.refresh(entry)
      else this.invalidate(entry)
    }
    return true
  }
  /** Coalesced invalidation, never a periodic reader; explicit/reconnect reads bypass it. */
  invalidate(entry: AttentionEntry) {
    if (this.closed || entry.timer) return
    if (entry.state.loading) { entry.dirty = true; return }
    const remaining = Math.max(0, FILTER_REFRESH_MS - (Date.now() - entry.lastRefresh))
    if (!remaining) { void this.refresh(entry); return }
    entry.timer = setTimeout(() => { entry.timer = undefined; if (!this.closed && entry.listeners.size) void this.refresh(entry) }, remaining)
  }
  async refresh(entry: AttentionEntry, cursor?: string, explicit = false) {
    if (this.closed) return
    if (entry.state.loading && !explicit) { entry.dirty = true; return }
    clearTimeout(entry.timer); entry.timer = undefined; entry.lastRefresh = Date.now()
    entry.request?.abort()
    const request = new AbortController(); entry.request = request
    const token = ++entry.token
    this.set(entry, { loading: true, error: null })
    const current = () => !this.closed && !request.signal.aborted && token === entry.token
    try {
      const query = JSON.parse(entry.key)
      let next = await agentAttentionApi.list({ ...query, cursor }, { signal: request.signal })
      const items = [...next.items]; const seen = new Set(items.map(item => item.work_key)); let pages = 1
      while (current() && !cursor && pages < entry.pages && next.next_cursor) {
        next = await agentAttentionApi.list({ ...query, cursor: next.next_cursor }, { signal: request.signal })
        for (const item of next.items) if (!seen.has(item.work_key)) { seen.add(item.work_key); items.push(item) }
        pages++
      }
      if (!current()) return
      entry.pages = cursor ? entry.pages + 1 : pages
      this.acceptPage(entry, { ...next, items: cursor && entry.state.page ? [...entry.state.page.items, ...items.filter(item => !entry.state.page!.items.some(old => old.work_key === item.work_key))] : items })
    } catch (cause) {
      if (current()) { const error = failureKind(cause); this.set(entry, { error, ...(error === 'denied' ? { page: null } : {}) }) }
    } finally {
      if (current()) {
        this.set(entry, { loading: false })
        if (entry.dirty) { entry.dirty = false; this.invalidate(entry) }
      }
    }
  }
  update(workKey: string, state: AgentAttentionReadState) {
    this.updateReads(item => item.work_key === workKey, [state])
  }
  confirmViews(spaceId: string, states: AgentAttentionReadState[]) {
    if (this.closed || !states.length) return
    // A filtered first read can have no prior row to carry the local receipt.
    // Keep a bounded account-local overlay for those in-flight windows.
    for (const state of states) {
      const key = viewReceiptKey(spaceId, state)
      if ((this.viewReceipts.get(key)?.state_version ?? -1) > state.state_version) continue
      this.viewReceipts.delete(key)
      this.viewReceipts.set(key, state)
    }
    while (this.viewReceipts.size > MAX_VIEW_RECEIPTS) this.viewReceipts.delete(this.viewReceipts.keys().next().value!)
    this.updateReads(item => item.space_id === spaceId, states)
  }
  private updateReads(matches: (item: AgentWorkItem) => boolean, states: readonly AgentAttentionReadState[]) {
    if (this.closed) return
    for (const state of states) this.localReceipts.add(state)
    const bySubject = indexReads(states)
    for (const entry of this.entries.values()) {
      const page = entry.state.page
      if (!page) continue
      const items = page.items.map(item => matches(item) ? reconcileReads(item, bySubject) : item)
      if (items.some((item, index) => item !== page.items[index])) {
        this.set(entry, { page: { ...page, items } })
        if (entry.key === PERSONAL_QUERY) this.adjustUnread(unreadCount(items) - unreadCount(page.items))
      }
    }
  }
  close() { this.closed = true; this.viewReceipts.clear(); for (const entry of this.entries.values()) { clearTimeout(entry.timer); entry.timer = undefined; entry.request?.abort(); entry.token++ }; for (const entry of this.entries.values()) entry.state = { page: null, error: null, loading: false }; this.listeners.clear(); this.state = { unread: 0, needsYou: 0, freshness: 'connecting', version: '', seq: 0 } }
}
