import { TabFeed } from '../lib/tabFeed'
import { BASE } from './transport'

/** `stream`: over a stream of its own. `read`: by reading it again and again. `wait`: not now. */
type Access = 'stream' | 'read' | 'wait'
export interface TurnSeat {
  readonly access: Access
  /** Aborted when `access` becomes another one. */
  readonly changed: AbortSignal
  leave: () => void
}

/**
 * Whether everything the server answers shares one connection (HTTP/2 or
 * later), as the browser reports of its latest answer. The page cannot know it
 * from its address: a proxy decides it. Not reported counts as not shared.
 */
function sharesConnection() {
  const answers = performance.getEntriesByType('resource') as PerformanceResourceTiming[]
  const latest = answers.filter(({ name, nextHopProtocol }) => nextHopProtocol && name.startsWith(`${location.origin}${BASE}/`)).at(-1)
  return /^h[23]/.test(latest?.nextHopProtocol ?? '')
}

/**
 * How each turn this tab follows reaches it.
 *
 * A hidden tab follows none; it takes them up again when it is shown. Over
 * HTTP/1.1 a stream keeps one of the six connections all tabs of a browser
 * have together, and the feeds they share take three. There one turn is
 * streamed: the newest one in the tab the person last worked in. The others
 * are read again and again, which frees the connection in between.
 */
export class TurnConnections {
  private readonly seats = new Set<{ access: Access; change: AbortController }>()
  private feed: TabFeed<never> | undefined
  /** Over HTTP/1.1, whether the one stream is this tab's; undefined while it asks. */
  private holds: boolean | undefined

  follow(): TurnSeat {
    const seat = { access: 'wait' as Access, change: new AbortController() }
    // Outside a browser there are no tabs to share with.
    if (typeof document === 'undefined') return { access: 'stream', changed: seat.change.signal, leave: () => {} }
    if (!this.seats.size) this.listen()
    this.seats.add(seat)
    this.assign()
    // The person works here: what this tab opens is streamed here.
    if (document.hasFocus()) this.feed?.take()
    return {
      get access() { return seat.access },
      get changed() { return seat.change.signal },
      leave: () => { if (this.seats.delete(seat)) { this.assign(); if (!this.seats.size) this.close() } },
    }
  }

  private listen() {
    document.addEventListener('visibilitychange', this.assign)
    window.addEventListener('focus', this.focused)
  }
  private close() {
    document.removeEventListener('visibilitychange', this.assign)
    window.removeEventListener('focus', this.focused)
    this.feed?.close(); this.feed = undefined
  }
  private focused = () => { if (document.visibilityState === 'visible') this.feed?.take() }
  private assign = () => {
    const shown = document.visibilityState === 'visible', free = sharesConnection()
    if (!shown || free || !this.seats.size) this.feed?.leave()
    else {
      this.feed ??= new TabFeed<never>('turns', {
        hold: () => { this.holds = true; this.assign(); return () => { this.holds = undefined } },
        follow: () => { this.holds = false; this.assign() },
        heard: () => {},
      })
      this.feed.join()
    }
    const newest = [...this.seats].at(-1)
    for (const seat of this.seats) {
      const access = !shown ? 'wait' : free ? 'stream' : this.holds === undefined ? 'wait' : this.holds && seat === newest ? 'stream' : 'read'
      if (seat.access === access) continue
      seat.access = access
      const { change } = seat
      seat.change = new AbortController(); change.abort()
    }
  }
}
export const turnConnections = new TurnConnections()
