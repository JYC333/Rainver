import { RUN_DETAILS_BATCH, type RunDetailsPage } from '@rainver/protocol'
import { registerInMemoryResidue, sessionEpoch } from '../lib/sessionResidue'
import type { Run } from '../types/api'
import { _spaceId, ApiRequestError, get, type RequestOptions } from './transport'

/** Requests out at once for the whole tab, whoever asked and in whichever Space: of several Runs each, and of one. */
const BATCHES_AT_ONCE = 2
const SINGLES_AT_ONCE = 6

/** One caller waiting for one Run, until its answer or until it leaves, whichever comes first. */
interface Reader {
  waiting: boolean
  resolve(run: Run): void
  reject(error: unknown): void
  /** Leaves without an answer; `left` ends what was asked for nobody else. */
  leave(reason: unknown): void
  left?: () => void
}
type Asked = Map<string, Reader[]>
/** The Runs somebody still waits for. */
const wanted = (runs: Asked): Asked => new Map([...runs].filter(([, readers]) => readers.some(reader => reader.waiting)))

/** What one request asks for: Runs of one Space, each with everyone waiting for it. */
interface Read { spaceId: string; runs: Asked; request: AbortController }

/** Reads of one kind: at most `atOnce` are out, the others wait their turn. */
interface Lane { readonly atOnce: number; out: number; waiting: Set<Read>; send(read: Read): Promise<void> }

/** This server knows no batched read, as one before it was added does. It is not asked again until the page is reloaded. */
let singlesOnly = false

/**
 * The reads of one signed-in session (`sessionEpoch`), from being asked for to being answered. When the session ends,
 * every one of them does, sent or not: its request is aborted, its caller is told, and a late answer finds nobody.
 * Nothing is carried into the next session, whose reads are an object of their own. An account handle the server
 * replaces within a session (a password change) ends nothing: what is still waiting is sent under the new one.
 */
class SessionRunReads {
  readonly epoch = sessionEpoch()
  private readonly readers = new Set<Reader>()
  /** Asked for since the last microtask, by Space. */
  private asked = new Map<string, Asked>()
  private readonly batches: Lane = { atOnce: BATCHES_AT_ONCE, out: 0, waiting: new Set(), send: read => this.readTogether(read) }
  private readonly singles: Lane = { atOnce: SINGLES_AT_ONCE, out: 0, waiting: new Set(), send: read => this.readAlone(read) }

  read(id: string, spaceId: string, signal: AbortSignal | undefined): Promise<Run> {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted()
      const settle = (finish: () => void) => {
        if (!reader.waiting) return
        reader.waiting = false
        this.readers.delete(reader)
        signal?.removeEventListener('abort', aborted)
        finish()
      }
      const reader: Reader = {
        waiting: true, resolve: run => settle(() => resolve(run)), reject: error => settle(() => reject(error)),
        leave: reason => { reader.reject(reason); reader.left?.() },
      }
      const aborted = () => reader.leave(signal!.reason)
      signal?.addEventListener('abort', aborted, { once: true })
      this.readers.add(reader)
      if (!this.asked.size) queueMicrotask(() => this.sendAsked())
      const runs = this.asked.get(spaceId) ?? new Map<string, Reader[]>()
      this.asked.set(spaceId, runs)
      runs.set(id, [...runs.get(id) ?? [], reader])
    })
  }

  end() {
    for (const reader of [...this.readers]) reader.leave(new DOMException('Account changed', 'AbortError'))
  }

  private sendAsked() {
    const asked = this.asked
    this.asked = new Map()
    for (const [spaceId, runs] of asked) {
      const wants = [...wanted(runs)]
      const lane = wants.length === 1 ? this.singles : this.batches
      for (let from = 0; from < wants.length; from += RUN_DETAILS_BATCH) this.queue(lane, spaceId, wants.slice(from, from + RUN_DETAILS_BATCH))
    }
  }

  /** One request for these Runs, sent when its lane has room, and gone as soon as nobody waits for any of them. */
  private queue(lane: Lane, spaceId: string, runs: Iterable<[string, Reader[]]>) {
    const read: Read = { spaceId, runs: new Map(runs), request: new AbortController() }
    const readers = [...read.runs.values()].flat()
    const left = () => {
      if (readers.some(reader => reader.waiting)) return
      lane.waiting.delete(read)
      read.request.abort()
    }
    for (const reader of readers) reader.left = left
    lane.waiting.add(read)
    this.fill(lane)
  }

  private fill(lane: Lane) {
    for (const read of lane.waiting) {
      if (lane.out >= lane.atOnce) return
      lane.waiting.delete(read)
      if (lane === this.batches && singlesOnly) { this.readSingly(read); continue }
      // It may have waited a while: only what is still wanted as it is sent is asked for.
      read.runs = wanted(read.runs)
      lane.out++
      void lane.send(read)
        // What a request fails with is the answer of everyone still waiting for it.
        .catch((error: unknown) => { for (const readers of read.runs.values()) for (const reader of readers) reader.reject(error) })
        .finally(() => { lane.out--; this.fill(lane) })
    }
  }

  /** The Runs of a batch this server cannot read, each in the one lane every single read shares. */
  private readSingly(read: Read) {
    for (const run of wanted(read.runs)) this.queue(this.singles, read.spaceId, [run])
  }

  private async readAlone({ spaceId, runs, request: { signal } }: Read) {
    for (const [id, readers] of runs) {
      const run = await get<Run>(`/runs/${id}`, { spaceId, signal })
      for (const reader of readers) reader.resolve(run)
    }
  }

  private async readTogether(read: Read) {
    const { spaceId, runs, request: { signal } } = read
    const page = await get<Partial<RunDetailsPage<Run>> | null>(`/runs/details?${new URLSearchParams([...runs.keys()].map(id => ['run_id', id]))}`, { spaceId, signal })
      .catch((error: unknown) => { if (error instanceof ApiRequestError && error.status === 404) return null; throw error })
    signal.throwIfAborted()
    // It took `details` for a Run's id, or answered with something else.
    if (!Array.isArray(page?.items)) { singlesOnly = true; this.readSingly(read); return }
    const answers = new Map(page.items.map(item => [item.run_id, item]))
    for (const [id, readers] of runs) {
      const answer = answers.get(id)
      for (const reader of readers) {
        if (answer && 'run' in answer) reader.resolve(answer.run)
        else reader.reject(new ApiRequestError(answer?.error.detail ?? 'The server did not answer for this Run', answer?.error.status ?? 502))
      }
    }
  }
}

let current = new SessionRunReads()
/** The reads of the session this tab is in now; those of an earlier one have ended. */
function sessionReads(): SessionRunReads {
  if (current.epoch !== sessionEpoch()) {
    const ended = current
    current = new SessionRunReads()
    ended.end()
  }
  return current
}
registerInMemoryResidue(sessionReads)

/**
 * One Run as its page reads it. Runs asked for together, as a conversation page or the cards it mounts ask, share a
 * request: each Run once, `RUN_DETAILS_BATCH` at most to a request. Only what is asked for in the same moment is
 * shared, never a request already under way, so a Run read after a write is read after it.
 *
 * Every caller gets the answer its own request would have had, whatever the others get: the Run, the refusal of a Run
 * that is not there or not theirs (404 for both), or a failure that refuses nothing. A caller that leaves (its signal
 * aborts) does so at once, and the request ends when the last one has left. The read belongs to the Space and the
 * session it was asked for in; one the session's end overtakes is rejected as aborted, also without a signal.
 */
export function readRun(id: string, { spaceId = _spaceId, signal }: Pick<RequestOptions, 'spaceId' | 'signal'> = {}): Promise<Run> {
  return sessionReads().read(id, spaceId, signal)
}
