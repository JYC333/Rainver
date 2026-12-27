/**
 * One live connection per browser instead of one per tab.
 *
 * A browser opens at most six HTTP/1.1 connections to an origin for all its
 * tabs together, and every open stream keeps one. Of the tabs taking part in
 * a feed, one holds the connection and tells the others what it hears.
 *
 * - BroadcastChannel alone decides who holds it. A Web Lock needs a secure
 *   context and stays with a tab the system has suspended. Two tabs can hold
 *   for a moment; the newest claim stays and the other closes.
 * - A follower asks regularly whether the holder is still there, and holds
 *   the connection itself when nobody answers. The answer is a message event:
 *   a hidden tab gives it on time although its timers are slowed down.
 * - An ask also says what the follower wants. The holder forgets that when it
 *   is not said again, so a follower that wants something asks on time however
 *   much it hears meanwhile. One that wants nothing asks after a silence only.
 * - Without a name (no known account) or BroadcastChannel nothing is shared:
 *   the tab holds its own connection at once.
 *
 * What a member says or wants reaches every tab of the same name. A feed of an
 * account's data is named after that account and carries identities and
 * versions only, never content or a permission: each tab reads content itself,
 * under its own authorization.
 */
type Message<Said> = { tab: string } & (
  | { kind: 'ask'; wants: readonly string[] }
  | { kind: 'held'; at: number }
  | { kind: 'left' }
  | { kind: 'said'; at: number; to?: string; value: Said }
)
export interface TabFeedHandlers<Said> {
  /** This tab holds the connection from now on. Returns how to close it. */
  hold: () => () => void
  /** Something the holding tab said, while another tab holds it. */
  heard: (value: Said) => void
  /** Another tab holds the connection from now on: at the start, or after a change of holder. */
  follow?: () => void
  /**
   * While holding: a follower is new, or what the members want has changed
   * (`TabFeed.wants`). `asked` names the follower and what it wants that it did
   * not before; `say(value, asked.tab)` answers it alone.
   */
  wanted?: (asked?: { tab: string; wants: string[] }) => void
}

/** The time between two asks of a follower. A crashed or frozen holder is replaced within this and an answer's wait. */
export const FEED_ASK_MS = 10_000
/** A holder in the middle of rendering answers late; replacing it needlessly costs a reconnection. */
export const FEED_ANSWER_MS = 1000
/** A follower that crashed does not say that it left: what it wanted counts until it has not asked for this long. */
export const FEED_GONE_MS = 3 * FEED_ASK_MS
/** A tab that starts waits this long for a holder before it opens a connection: it delays the first page of a single tab. */
export const FEED_START_MS = 40
/** A hidden tab lets a visible one start first. */
export const FEED_START_HIDDEN_MS = 300

export class TabFeed<Said> {
  /** How the other tabs know this one, for as long as it takes part. */
  readonly tab = crypto.getRandomValues(new Uint32Array(4)).join('-')
  private channel: BroadcastChannel | undefined
  private role: 'out' | 'asking' | 'holding' | 'following' = 'out'
  private joined = false
  /** The page is frozen or in the back/forward cache: its connection is dead or about to be. */
  private suspended = false
  private claimedAt = 0
  /** The newest claim this tab knows of. Its own next one is later, whatever the clock did meanwhile. */
  private newest = 0
  private holder: { tab: string; at: number } | undefined
  private release: (() => void) | undefined
  /** Until this tab asks again. */
  private clock: ReturnType<typeof setTimeout> | undefined
  /** Until an ask counts as not answered. */
  private deadline: ReturnType<typeof setTimeout> | undefined
  private mine: readonly string[] = []
  private followers = new Map<string, { wants: readonly string[]; asked: number }>()

  constructor(name: string | null, private readonly handlers: TabFeedHandlers<Said>) {
    if (name !== null && typeof BroadcastChannel !== 'undefined') {
      try { this.channel = new BroadcastChannel(`rainver:feed:1:${name}`) } catch { /* This tab holds its own connection. */ }
    }
    if (this.channel) this.channel.onmessage = event => this.receive(event.data as Message<Said>)
    window.addEventListener('pagehide', this.suspend)
    window.addEventListener('pageshow', this.resume)
    document.addEventListener('freeze', this.suspend)
    document.addEventListener('resume', this.resume)
    document.addEventListener('visibilitychange', this.visible)
  }

  get holding() { return this.role === 'holding' }

  join() { this.joined = true; this.start() }
  /** Stops taking part. Another member holds the connection at once. */
  leave() { this.joined = false; this.stop() }
  /** Holds the connection from now on, instead of the member that does. */
  take() { if (this.role === 'asking' || this.role === 'following') this.claim() }
  close() {
    this.leave()
    this.channel?.close()
    window.removeEventListener('pagehide', this.suspend)
    window.removeEventListener('pageshow', this.resume)
    document.removeEventListener('freeze', this.suspend)
    document.removeEventListener('resume', this.resume)
    document.removeEventListener('visibilitychange', this.visible)
  }

  /** The holder tells every follower, or the one it names. Nothing happens in another role. */
  say(value: Said, to?: string) {
    if (this.role === 'holding') this.post({ tab: this.tab, kind: 'said', at: this.claimedAt, to, value })
  }
  /** What this tab needs of the connection. */
  want(wants: readonly string[]) {
    this.mine = [...wants]
    if (this.role === 'holding') this.handlers.wanted?.()
    else if (this.role === 'following') this.ask()
  }
  /** While holding: what this tab and its followers need, each once. */
  wants(): string[] { return [...new Set([...this.mine, ...this.present().flatMap(([, { wants }]) => wants)])] }
  /** While holding: one follower that wants this. */
  member(want: string): string | undefined { return this.present().find(([, { wants }]) => wants.includes(want))?.[0] }
  private present() {
    for (const [tab, { asked }] of this.followers) if (Date.now() - asked >= FEED_GONE_MS) this.followers.delete(tab)
    return [...this.followers]
  }

  private post(message: Message<Said>) { this.channel?.postMessage(message) }
  private ask() { this.post({ tab: this.tab, kind: 'ask', wants: this.mine }) }
  /** Asks, and holds the connection when nobody says within this time that it does. */
  private check(within: number) {
    this.ask()
    clearTimeout(this.deadline)
    this.deadline = setTimeout(() => this.claim(), within)
  }
  private checkLater() {
    clearTimeout(this.clock)
    this.clock = setTimeout(() => { this.checkLater(); this.check(FEED_ANSWER_MS) }, FEED_ASK_MS)
  }
  private stopChecking() { clearTimeout(this.clock); clearTimeout(this.deadline) }

  private start() {
    if (this.role !== 'out' || !this.joined || this.suspended) return
    if (!this.channel) { this.claim(); return }
    this.seek()
  }
  /** Nobody is known to hold the connection: ask, and hold it when nobody says so. */
  private seek() {
    this.stopChecking()
    this.role = 'asking'; this.holder = undefined
    const wait = document.visibilityState === 'visible' ? FEED_START_MS : FEED_START_HIDDEN_MS
    this.check(wait * (1 + Math.random() / 2))
  }
  private claim() {
    this.stopChecking()
    this.claimedAt = this.newest = Math.max(Date.now(), this.newest + 1)
    this.role = 'holding'; this.holder = undefined; this.followers.clear()
    this.post({ tab: this.tab, kind: 'held', at: this.claimedAt })
    this.release = this.handlers.hold()
  }
  private drop() {
    const release = this.release
    this.release = undefined; this.followers.clear()
    release?.()
  }
  private stop() {
    if (this.role === 'out') return
    const held = this.role === 'holding'
    this.stopChecking()
    this.role = 'out'; this.holder = undefined
    if (held) this.drop()
    this.post({ tab: this.tab, kind: 'left' })
  }

  private receive(message: Message<Said>) {
    if (this.role === 'out' || !message || typeof message.tab !== 'string') return
    const { tab } = message
    if (message.kind === 'ask') {
      if (this.role !== 'holding') return
      this.post({ tab: this.tab, kind: 'held', at: this.claimedAt })
      const before = this.present().find(([follower]) => follower === tab)?.[1].wants, wants = message.wants.filter(want => !before?.includes(want))
      this.followers.set(tab, { wants: message.wants, asked: Date.now() })
      if (!before || wants.length || before.length !== message.wants.length) this.handlers.wanted?.({ tab, wants })
      return
    }
    if (message.kind === 'left') {
      if (this.role === 'holding') {
        const wanted = this.followers.get(tab)?.wants.length
        this.followers.delete(tab)
        if (wanted) this.handlers.wanted?.()
      } else if (this.holder?.tab === tab) this.seek()
      return
    }
    const known = this.role === 'holding' ? { tab: this.tab, at: this.claimedAt } : this.holder
    if (known && known.tab !== tab && (known.at > message.at || known.at === message.at && known.tab > tab)) {
      // An earlier claim than the one that stands. The tab that made it learns of the later one.
      if (this.role === 'holding' && message.kind === 'held') this.post({ tab: this.tab, kind: 'held', at: this.claimedAt })
      return
    }
    const changed = known?.tab !== tab
    this.newest = Math.max(this.newest, message.at)
    if (this.role === 'holding') this.drop()
    this.role = 'following'; this.holder = { tab, at: message.at }
    clearTimeout(this.deadline)
    if (changed || !this.mine.length) this.checkLater()
    if (changed) { this.ask(); this.handlers.follow?.() }
    if (message.kind === 'said' && (!message.to || message.to === this.tab)) this.handlers.heard(message.value)
  }

  private suspend = () => { this.suspended = true; this.stop() }
  private resume = () => { this.suspended = false; this.start() }
  /** Back in front of the person: what this tab last heard may be from a holder long gone. */
  private visible = () => {
    if (document.visibilityState === 'visible' && this.role === 'following') this.check(FEED_START_HIDDEN_MS)
  }
}
