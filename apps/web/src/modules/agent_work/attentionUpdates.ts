import type { AgentAttentionNotice } from '@rainver/protocol'
import { AgentAttentionStreamFrameSchema } from '@rainver/protocol'
import { agentAttentionApi } from '../../api/client'
import { deadline } from '../../lib/deadline'
import { mergeAbortSignals } from '../../lib/mergeAbortSignals'
import { TabFeed } from '../../lib/tabFeed'
import { isTabShown, onTabReturn } from '../../lib/tabReturn'
import type { AttentionDelivery } from './attentionDelivery'
import { failureKind, FILTER_REFRESH_MS, PERSONAL_QUERY, type AttentionStore } from './attentionStore'
import { nextOrder } from './localActivity'
import type { ViewReporter } from './viewReports'

export const RECONNECT_BASE_MS = 5000
export const RECONNECT_MAX_MS = 60_000
/** The server says at least every ten seconds that nothing changed: this long without a frame means the stream is dead, whatever the socket says. */
export const STREAM_SILENCE_MS = 25_000
/** The first frame may wait for a cold projection. */
export const STREAM_OPEN_MS = 60_000
/** Returning to the tab: a stream quiet for this long is replaced at once instead of waited on. */
export const STREAM_RETURN_MS = 15_000
/** Capped exponential backoff with equal jitter, so failed tabs do not retry in lockstep. */
export function reconnectDelay(failures: number, random: () => number = Math.random) {
  const ceiling = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** failures)
  return Math.round(ceiling / 2 + random() * ceiling / 2)
}

/** From the tab that holds the stream to the others: versions and content-free notices. */
type Said =
  /** `by`: the tab that shows the notices. Nobody was looking without one: the first tab to be visible does. */
  | { type: 'version'; version: string; notices: AgentAttentionNotice[]; by?: string }
  | { type: 'lost' }
const VISIBLE = 'visible'

/**
 * Keeps one tab's `AttentionStore` current and announces new results in it.
 *
 * One tab of the account holds the stream for all of them (`TabFeed`). Hidden
 * tabs take part too: alerts go on in the background, whichever tab holds it.
 * The others hear which version it reached and the notices that came with it,
 * and read their own window, under their own authorization, while visible.
 *
 * What the person has seen is reported by each tab itself (`views`); a report
 * that failed is tried again when either of them hears that the server answers.
 */
export class AttentionUpdates {
  private readonly feed: TabFeed<Said>
  /** Refused to this tab. Only what may have brought access back asks again: a return, another Space, an answer to another read, or the person. */
  private refused = false
  // Holding the stream.
  private connection: AbortController | undefined
  private retry: ReturnType<typeof setTimeout> | undefined
  private failures = 0
  /** When the stream was opened or last said something. */
  private lastSignAt = 0
  /** This tab's stream has spoken since it took over, so a later first frame follows a gap. */
  private spoken = false
  /** What the others were last told; empty while the stream is not heard. */
  private told = ''
  private lost = false
  // Following another tab's stream.
  /** Whether it is heard; undefined until it says so. */
  private heard: boolean | undefined
  /** The version it last reached. */
  private said = ''
  /** This tab's window may be older than what the stream reached. */
  private due = false
  private reading: AbortController | undefined
  private pause: ReturnType<typeof setTimeout> | undefined
  private readAfter = 0
  /** What waits to be shown is shown after the next read: that says which of it was read elsewhere meanwhile. */
  private showing = false
  private readonly stopReturns: () => void

  constructor(account: string | null, private readonly store: AttentionStore, private readonly delivery: AttentionDelivery,
    private readonly views: Pick<ViewReporter, 'recover' | 'changed'>,
    /** `toast` shows a notice in this tab; `alert` may deliver it as sound or a system notification. */
    private readonly present: { toast: (notice: AgentAttentionNotice) => void; alert: (notice: AgentAttentionNotice) => void }) {
    this.feed = new TabFeed<Said>(account && `attention:${account}`, {
      hold: () => { this.stopReading(); this.due = this.spoken = false; void this.connect(); return this.disconnect },
      heard: said => this.hear(said),
      follow: () => {
        this.heard = undefined; this.said = ''
        // What this tab shows is checked when the new holder says its version.
        if (!this.store.state.version) { this.due = true; this.read() }
      },
      wanted: asked => {
        if (!asked) return
        if (this.told) this.feed.say({ type: 'version', version: this.told, notices: [] }, asked.tab)
        else if (this.lost) this.feed.say({ type: 'lost' }, asked.tab)
      },
    })
    window.addEventListener('online', this.online); window.addEventListener('offline', this.offline)
    document.addEventListener('visibilitychange', this.visibility)
    this.stopReturns = onTabReturn(this.returned)
  }
  start() { this.refused = false; this.feed.want(isTabShown() ? [VISIBLE] : []); this.feed.join() }
  close() {
    window.removeEventListener('online', this.online); window.removeEventListener('offline', this.offline)
    document.removeEventListener('visibilitychange', this.visibility); this.stopReturns()
    this.stopReading(); this.feed.close()
  }

  private visibility = () => {
    this.feed.want(isTabShown() ? [VISIBLE] : [])
    // A hidden tab reads nothing, and what it heard since may not be all there was.
    if (!isTabShown()) return
    this.due = !this.feed.holding; this.showing = true; this.readAfter = 0
    this.check()
  }
  /** Back in front of the person: what is shown is checked now, and a stream that stopped meanwhile is not trusted. */
  private returned = () => { this.check(); this.store.returned() }
  private get open() { return ['live', 'connecting'].includes(this.store.state.freshness) }
  private check() {
    if (this.refused) { this.start(); return }
    if (this.feed.holding) {
      if (!this.open || Date.now() - this.lastSignAt > STREAM_RETURN_MS) void this.connect()
    } else this.read()
    if (!this.reading) this.flush()
  }
  /** An explicit refresh, or an answer after a refusal, does not sit out the pause of a connection that is not open. */
  reopen() { if (!this.open) this.reconnect() }
  private reconnect() {
    if (this.refused) this.start()
    else if (this.feed.holding) void this.connect()
    else { this.due = true; this.readAfter = 0; this.read() }
  }
  private online = () => {
    this.views.recover()
    // The list does not wait for the new stream's first frame, which may be a cold one.
    this.store.reread(this.store.entry(PERSONAL_QUERY), true)
    this.reconnect()
  }
  private offline = () => { this.connection?.abort(); clearTimeout(this.retry); this.told = ''; this.stopReading(); this.store.status('offline', 'offline') }

  /** New results: `here`, in this tab, or once it is visible. */
  private announce(notices: readonly AgentAttentionNotice[], here: boolean) {
    for (const notice of notices) {
      if (!here) this.delivery.defer(notice)
      else if (this.delivery.acceptToast(notice)) this.present.toast(notice)
      this.present.alert(notice)
    }
  }
  private flush() {
    if (!this.showing || !isTabShown()) return
    this.showing = false
    this.delivery.flushToasts(notice => !this.store.isWorkRead(notice.work_key)).forEach(this.present.toast)
  }
  private deny() {
    this.refused = true
    this.delivery.clearPending(); this.store.deny()
    // Another tab takes the stream over and is judged for itself.
    this.stopReading(); this.feed.leave()
  }

  private disconnect = () => { this.connection?.abort(); this.connection = undefined; clearTimeout(this.retry); this.told = ''; this.lost = false }
  private async connect() {
    this.connection?.abort(); clearTimeout(this.retry)
    const request = this.connection = new AbortController()
    this.told = ''; this.lastSignAt = Date.now()
    this.store.begin()
    const socket = new AbortController()
    const silence = deadline('Attention stream went silent')
    request.signal.addEventListener('abort', silence.stop, { once: true })
    silence.extend(STREAM_OPEN_MS)
    try {
      // Resolves only when aborted; a server disconnect or a silent stream rejects.
      await Promise.race([silence.passed, agentAttentionApi.stream(frame => {
        if (request.signal.aborted || socket.signal.aborted) return
        this.lastSignAt = Date.now()
        silence.extend(STREAM_SILENCE_MS)
        if (!this.store.apply(frame)) { if (frame.seq > this.store.state.seq) throw new Error('Attention resync required'); return }
        this.failures = 0; this.lost = false
        if (frame.type === 'attention.denied') { this.deny(); return }
        if (frame.type === 'attention.snapshot' || frame.type === 'attention.resync') { this.reconcile(); this.views.recover() }
        else if (frame.type === 'attention.invalidation') this.views.changed()
        this.spoken = true
        const notices = frame.type === 'attention.invalidation' ? frame.notices : []
        if (frame.version !== this.told || notices.length) {
          this.told = frame.version
          this.feed.say({ type: 'version', version: frame.version, notices, by: isTabShown() ? this.feed.tab : this.feed.member(VISIBLE) })
        }
        this.announce(notices, true)
      }, { signal: mergeAbortSignals(request.signal, socket.signal) })])
    } catch (cause) {
      silence.stop(); socket.abort()
      if (request.signal.aborted) return
      const streamError = failureKind(cause)
      if (streamError === 'denied') { this.deny(); return }
      this.told = ''; this.lost = true
      this.feed.say({ type: 'lost' })
      // A disconnected stream changes freshness. Reporting a list failure
      // here would move the open transcript on every successful fallback.
      this.store.status('stale')
      const answer = deadline('Attention snapshot timed out')
      answer.extend(STREAM_OPEN_MS)
      try {
        const snapshot = AgentAttentionStreamFrameSchema.parse(await Promise.race([answer.passed, agentAttentionApi.snapshot({ signal: request.signal })]))
        if (request.signal.aborted) return
        this.store.apply(snapshot, false)
        this.reconcile(); this.views.recover()
      } catch (error) {
        if (request.signal.aborted) return
        const kind = failureKind(error)
        if (kind === 'denied') { this.deny(); return }
        this.store.status('stale', streamError === 'offline' ? 'offline' : kind)
      } finally { answer.stop() }
      if (!request.signal.aborted) this.retry = setTimeout(() => { void this.connect() }, reconnectDelay(this.failures++))
    }
  }
  /** A whole window without notices. After a gap in this tab's own stream it is silent; one taken over goes on where it was. */
  private reconcile() { if (this.spoken) this.delivery.clearPending(); else { this.showing = true; this.flush() } }

  private hear(said: Said) {
    if (said.type === 'lost') {
      // Said again after each attempt to reconnect; this tab's own reads have their own pauses.
      if (this.heard !== false) { this.due = true; this.readAfter = 0 }
      this.heard = false
      this.store.status('stale'); this.read()
      return
    }
    this.heard = true; this.said = said.version
    this.announce(said.notices, said.by === this.feed.tab)
    if (said.notices.length && !said.by) this.showing = true
    const { version, freshness } = this.store.state
    // A read can be sooner than the stream.
    if (said.version === version && !said.notices.length && !this.failures) {
      this.due = false
      if (freshness !== 'live') this.store.status('live')
      return
    }
    // The server answers again.
    if (this.failures) this.readAfter = 0
    const before = this.reading
    this.due = true; this.read()
    // While the window waits for its pause, the statuses in every list do not.
    if (version && isTabShown() && (before || !this.reading)) this.store.statuses.refresh()
  }
  /** Reads this tab's window if it may be behind: now, or at the end of the pause between two reads, or when the tab is shown again. */
  private read() {
    if (!this.due || this.reading || !isTabShown() || this.feed.holding) return
    clearTimeout(this.pause)
    const wait = this.readAfter - Date.now()
    if (wait > 0) this.pause = setTimeout(() => this.read(), wait)
    else void this.readWindow()
  }
  private async readWindow() {
    const request = this.reading = new AbortController()
    this.due = false; this.readAfter = Date.now() + FILTER_REFRESH_MS
    // After a failure every mounted list shows it: they are all read again, like after a reconnection.
    const whole = this.failures > 0 || this.store.state.freshness === 'offline' || !this.store.state.version
    if (whole) this.store.begin()
    const began = nextOrder()
    const answer = deadline('Attention snapshot timed out')
    request.signal.addEventListener('abort', answer.stop, { once: true })
    answer.extend(STREAM_OPEN_MS)
    try {
      const window = AgentAttentionStreamFrameSchema.parse(await Promise.race([answer.passed,
        agentAttentionApi.snapshot({ signal: request.signal, knownVersion: whole ? undefined : this.store.state.version })]))
      if (request.signal.aborted) return
      this.failures = 0
      const { seq, version } = this.store.state
      const type = whole ? 'attention.snapshot' : window.version === version ? 'attention.heartbeat' : 'attention.invalidation'
      this.store.apply({ ...window, type, seq: seq + 1 }, this.heard !== false, began)
      if (whole) this.views.recover()
      else if (type === 'attention.invalidation') this.views.changed()
      if (window.version === this.said) this.due = false
      this.flush()
    } catch (error) {
      if (request.signal.aborted) return
      const kind = failureKind(error)
      if (kind === 'denied') { this.deny(); return }
      this.due = true; this.readAfter = Date.now() + reconnectDelay(this.failures++)
      this.store.status('stale', kind)
    } finally {
      answer.stop()
      if (this.reading === request) this.reading = undefined
    }
    this.read()
  }
  private stopReading() { this.reading?.abort(); this.reading = undefined; clearTimeout(this.pause) }
}
