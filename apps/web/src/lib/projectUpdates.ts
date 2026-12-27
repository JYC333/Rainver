import { PROJECT_WATCH_LIMIT, projectWatch, type ProjectUpdateFrame } from '@rainver/protocol'
import { projectsApi } from '../api/client'
import { currentAccountHandle } from '../api/transport'
import { deadline } from './deadline'
import { registerInMemoryResidue } from './sessionResidue'
import { TabFeed } from './tabFeed'

/** What a tab hears of a Project it shows. */
export interface ProjectWatcher {
  /** Its changes are heard from now on. What was read before may have missed one. */
  live: () => void
  /** `project`: its own facts moved, or may have; `conversations`: those Room conversations did. */
  changed: (project: boolean, conversations: readonly string[]) => void
  /** Nothing is heard until `live` again, which may take a while. Also said at once of a Project shown while no stream is tried. */
  lost: () => void
  /** Nothing is heard still, so something may have changed. Said now and then while the tab shows it. */
  unheard: () => void
  /** The server no longer lets this person watch it. The surface's own read says why. */
  denied: () => void
}

/** Between the tabs of one account: which Projects moved, by id. */
type Said =
  | { type: 'live'; keys: string[] }
  | { type: 'changed'; key: string; project: boolean; conversations: string[] }
  | { type: 'denied'; key: string }
  /** Nothing is heard of these until `live` again. */
  | { type: 'lost'; keys: string[] }
/** What it watches, and for which of these it has said `ready`. With all of them it is open, and `steady` runs until it has proved itself. */
type Stream = { keys: Set<string>; ready: Set<string>; request: AbortController; steady?: ReturnType<typeof setTimeout> }

/** The server answers for all Projects at once; the request may first wait for a free connection. */
export const STREAM_OPEN_MS = 30_000
/** The server says every 30 seconds that it is still there: after this long without a word the stream is dead, whatever the socket says. */
export const STREAM_SILENCE_MS = 75_000
/** A stream that has lasted this long works, and ends the failures before it. After one that ended sooner the pauses go on growing. */
export const STREAM_STEADY_MS = 10_000
/** What a tab shows and does not hear of is read about this often: the stream is down, or watches as many others as it can. */
export const UNHEARD_READ_MS = 60_000

/**
 * The Projects shown in the visible tabs of one account, watched through one
 * stream that one of those tabs holds (`TabFeed`). A hidden tab takes no part.
 * A visible one does before it shows a Project, so that opening one does not
 * wait for the tabs to agree. Losing the stream is told to every tab; each one
 * reads for itself.
 *
 * A stream that watches more replaces the current one Project by Project. Each
 * is read once more in every tab when the new stream says `ready` for it: what
 * was committed before that is in the read, whether or not the old stream still
 * had to tell of it, and what is committed after it the new one tells.
 *
 * While streams fail there is one attempt for each pause, whatever the tabs
 * open or leave meanwhile: it asks for what they show when it is due. A tab
 * that comes to show a Project in a pause is told so, and waits for nothing.
 */
export class ProjectUpdates {
  private readonly watchers = new Map<string, ProjectWatcher>()
  /** Watched Projects whose changes reach this tab. */
  private readonly live = new Set<string>()
  private readonly feed: TabFeed<Said>
  private syncing = false
  /** While this tab shows a Project that it does not hear of. */
  private clock: ReturnType<typeof setTimeout> | undefined
  // Only in the tab that holds the stream. `opening` is to replace `stream`.
  private stream: Stream | undefined
  private opening: Stream | undefined
  /** Denied to this person: not asked for again until a page shows the Project anew. */
  private readonly refused = new Set<string>()
  /** Runs to the end of a pause, while something is shown that the newest stream does not watch. */
  private retry: ReturnType<typeof setTimeout> | undefined
  /** In a row, until a stream has lasted. */
  private failures = 0
  /** The pause after a failure (`performance.now()`): no stream is opened before, not even for a Project shown only now. */
  private pausedUntil = 0
  private get pausing() { return this.pausedUntil > performance.now() }

  constructor(account: string | null) {
    this.feed = new TabFeed<Said>(account && `projects:${account}`, {
      hold: () => { this.forget(); this.open(); return this.end },
      heard: said => {
        this.hear(said)
        // The next stream depends on what the holder knows of this tab.
        if (said.type === 'lost' && said.keys.some(key => this.watchers.has(key))) this.schedule()
      },
      follow: () => this.forget(),
      wanted: asked => {
        for (const key of asked?.wants ?? []) this.refused.delete(key)
        const keys = asked?.wants.filter(key => this.live.has(key))
        if (asked && keys?.length) this.feed.say({ type: 'live', keys }, asked.tab)
        this.open()
        const unheard = this.pausing ? asked?.wants.filter(key => !this.live.has(key)) : undefined
        if (asked && unheard?.length) this.feed.say({ type: 'lost', keys: unheard }, asked.tab)
      },
    })
    document.addEventListener('visibilitychange', this.sync)
    window.addEventListener('online', this.online)
  }

  /** Takes part from now on, whether or not this tab shows a Project yet. */
  join() { this.sync() }
  watch(key: string, watcher: ProjectWatcher): () => void {
    this.watchers.set(key, watcher)
    this.refused.delete(key)
    if (this.live.has(key)) watcher.live()
    // At once: over HTTP/1.1 what the page reads in the same moment would otherwise take the free connections first.
    this.sync()
    if (this.pausing && !this.live.has(key)) watcher.lost()
    return () => {
      if (this.watchers.get(key) !== watcher) return
      this.watchers.delete(key)
      this.schedule()
    }
  }
  close() {
    document.removeEventListener('visibilitychange', this.sync)
    window.removeEventListener('online', this.online)
    this.watchers.clear()
    this.pace()
    this.feed.close()
  }

  /** One change of page can leave one Project and enter another. */
  private schedule() {
    if (this.syncing) return
    this.syncing = true
    queueMicrotask(() => { if (this.syncing) this.sync() })
  }
  private sync = () => {
    this.syncing = false
    if (document.visibilityState !== 'visible') { this.leave(); return }
    const wants = [...this.watchers.keys()]
    // The stream itself says what the holder hears.
    if (!this.feed.holding) for (const key of this.live) if (!wants.includes(key)) this.live.delete(key)
    this.feed.want(wants)
    this.feed.join()
    this.pace()
  }

  private leave() { this.feed.leave(); this.forget() }

  /** Whoever holds the stream from here on says again what is heard. */
  private forget() {
    const heard = [...this.live]
    this.live.clear()
    for (const key of heard) this.watchers.get(key)?.lost()
    this.pace()
  }
  /** One clock for all that is shown here and not heard: read together, now and then. It stops with the tab, a refusal or the stream's word. */
  private pace() {
    const unheard = () => [...this.watchers].filter(([key]) => !this.live.has(key))
    if (document.visibilityState !== 'visible' || !unheard().length) { clearTimeout(this.clock); this.clock = undefined; return }
    this.clock ??= setTimeout(() => {
      this.clock = undefined
      for (const [, watcher] of unheard()) watcher.unheard()
      this.pace()
    }, UNHEARD_READ_MS * (0.75 + Math.random() * 0.5))
  }
  private hear(said: Said) {
    if (said.type === 'changed') { this.watchers.get(said.key)?.changed(said.project, said.conversations); return }
    if (said.type === 'live') for (const key of said.keys) {
      const watcher = this.watchers.get(key)
      if (this.live.has(key) || !watcher && !this.feed.holding) continue
      this.live.add(key)
      watcher?.live()
    } else if (said.type === 'lost') for (const key of said.keys) {
      this.live.delete(key)
      this.watchers.get(key)?.lost()
    } else {
      const watcher = this.watchers.get(said.key)
      this.live.delete(said.key)
      if (watcher) {
        this.watchers.delete(said.key)
        this.schedule()
        watcher.denied()
      }
    }
    this.pace()
  }
  private tell(said: Said) { this.feed.say(said); this.hear(said) }

  /** Holding: watch what the tabs show, unless the newest stream already does. After a failure that waits for the pause to end. */
  private open = () => {
    clearTimeout(this.retry); this.retry = undefined
    const keys = this.feed.wants().filter(key => !this.refused.has(key)).slice(0, PROJECT_WATCH_LIMIT)
    if (!keys.length) {
      // While streams fail, one given up by leaving the last Project counts as another: the next Project does not make up for it.
      if (this.opening && this.failures) this.pause()
      this.shut(); return
    }
    const newest = this.opening ?? this.stream
    if (newest && keys.every(key => newest.keys.has(key))) return
    const wait = this.pausedUntil - performance.now()
    if (wait > 0) { this.retry = setTimeout(this.open, wait); return }
    // While streams fail, the attempt under way first shows whether the server answers at all.
    if (this.opening && this.failures) return
    if (this.opening) this.drop(this.opening)
    this.opening = { keys: new Set(keys), ready: new Set(), request: new AbortController() }
    void this.listen(this.opening)
  }
  /** One more failure: the next attempt waits twice as long as the last one did, 1 to 60 seconds. A pause that is under way goes on as it is. */
  private pause() {
    const delay = Math.min(60_000, 1000 * 2 ** Math.min(this.failures++, 6)), now = performance.now()
    if (this.pausedUntil <= now) this.pausedUntil = now + delay * (0.75 + Math.random() * 0.5)
  }
  private async listen(stream: Stream) {
    const { signal } = stream.request
    const word = deadline('Project stream went silent')
    signal.addEventListener('abort', word.stop, { once: true })
    word.extend(STREAM_OPEN_MS)
    const heard = () => { if (stream.steady !== undefined && !signal.aborted) word.extend(STREAM_SILENCE_MS) }
    let failure: unknown
    try {
      await Promise.race([word.passed, projectsApi.streamUpdates([...stream.keys], frame => {
        if (signal.aborted) return
        this.frame(stream, frame)
        heard()
      }, { signal, onSign: heard })])
    } catch (error) { failure = error }
    this.ended(stream, failure)
  }
  /** Whose word counts for a Project: the newest stream that has said `ready` for it. */
  private source(key: string) { return [this.opening, this.stream].find(stream => stream?.ready.has(key)) }
  /** Heard all along, but through another stream from here on: what the former had not said yet is not said any more. */
  private catchUp(key: string) { this.tell({ type: 'changed', key, project: true, conversations: [] }) }
  private frame(stream: Stream, frame: ProjectUpdateFrame) {
    const key = projectWatch(frame.space_id, frame.project_id), source = this.source(key)
    if (frame.type === 'denied') { stream.keys.delete(key); stream.ready.delete(key) }
    // A stream still speaks of a Project after its successor's `ready`: whatever it says is older than that.
    if (source && source !== stream && stream !== this.opening) return
    if (frame.type === 'changed') this.tell({ type: 'changed', key, project: frame.project, conversations: frame.conversations })
    else if (frame.type === 'denied') { this.refused.add(key); this.tell({ type: 'denied', key }) }
    else if (source !== stream) {
      stream.ready.add(key)
      if (source) this.catchUp(key)
      else this.tell({ type: 'live', keys: [key] })
    }
    if (stream !== this.opening || stream.ready.size < stream.keys.size) return
    stream.steady = setTimeout(() => { this.failures = 0 }, STREAM_STEADY_MS)
    if (this.stream) this.drop(this.stream)
    this.stream = stream; this.opening = undefined
    // The server answers: what the tabs came to show meanwhile waits no longer.
    this.pausedUntil = 0
    this.open()
  }
  /** What it alone told of is not heard any more, nor what a `failed` one never answered for. The rest goes on through the other stream. */
  private drop(stream: Stream, failed = false) {
    const keys = [...stream.keys].filter(key => { const source = this.source(key); return source === stream || failed && !source })
    if (this.stream === stream) this.stream = undefined
    if (this.opening === stream) this.opening = undefined
    clearTimeout(stream.steady)
    stream.request.abort()
    const lost = keys.filter(key => !this.source(key))
    if (lost.length) this.tell({ type: 'lost', keys: lost })
    for (const key of keys) if (this.source(key)) this.catchUp(key)
  }
  private ended(stream: Stream, error: unknown) {
    if (stream.request.signal.aborted) return
    // The session or this tab's account is refused, whatever it shows. The other tabs ask for themselves.
    if ([401, 403, 409].includes((error as { status?: number } | undefined)?.status ?? 0)) {
      const watchers = [...this.watchers.values()]
      this.watchers.clear(); this.leave()
      for (const watcher of watchers) watcher.denied()
      return
    }
    this.pause()
    this.drop(stream, true)
    this.open()
  }
  private online = () => { this.pausedUntil = 0; if (this.retry) this.open() }
  private shut() { for (const stream of [this.stream, this.opening]) if (stream) this.drop(stream) }
  /** Another tab holds the stream from here on, or none: whoever does begins afresh. */
  private end = () => {
    clearTimeout(this.retry); this.retry = undefined
    this.failures = this.pausedUntil = 0
    this.refused.clear(); this.shut()
  }
}

const accounts = new Map<string | null, ProjectUpdates>()
registerInMemoryResidue(() => { for (const updates of accounts.values()) updates.close(); accounts.clear() })

function accountUpdates() {
  const account = currentAccountHandle()
  let updates = accounts.get(account)
  if (!updates) accounts.set(account, updates = new ProjectUpdates(account))
  return updates
}

/** For a signed-in page that may come to show a Project. */
export const joinProjectUpdates = () => accountUpdates().join()

/** Hear one Project's changes while this tab is visible. Returns how to stop. */
export function watchProject(spaceId: string, projectId: string, watcher: ProjectWatcher): () => void {
  return accountUpdates().watch(projectWatch(spaceId, projectId), watcher)
}
