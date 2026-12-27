import { createContext, useContext, useLayoutEffect, useMemo, useSyncExternalStore } from 'react'
import type { RequestOptions } from '../../api/client'
import type { Run } from '../../types/api'
import { isConversationAccessRefusal } from '../../lib/conversationPageCache'
import { cancelled, untilAborted } from '../../lib/mergeAbortSignals'
import { useLifetime } from '../../lib/useLifetime'
import { nextOrder } from '../agent_work/localActivity'
import { scopeIdentity, type PanelScope } from '../conversation/scopeIdentity'
import { askedAfter, askedBefore, laterRun, readRunInOrder } from './latestRun'

/** The one timer that rereads a Run, at the pace of whoever needs it soonest. */
interface Poll { every: number; readonly followers: Set<{ every: number }>; timer?: number; reading: boolean; readonly request: AbortController }

/**
 * One access of the page to a Run, from when it may be asked for until it is refused. All that is read under it (the
 * Run, its turn, its files) is written, shown and reported only while it lasts, which its signal says.
 */
interface Access { readonly lifetime: AbortController; /** Answers asked for before belong to an earlier access. */ readonly since: number
  /** When the reads of the Run still out were asked for. */ readonly asking: Set<number>; run?: Run; poll?: Poll }
interface Refusal { readonly refusedAt: number }
const begun = (since: number): Access => ({ lifetime: new AbortController(), since, asking: new Set() })
/** Everything answered by now has been taken note of, in whatever order its promises ran: a later task, not a number of turns. */
const momentOver = () => new Promise<void>(resolve => { setTimeout(resolve) })

/** An authorized answer that named Runs as this viewer's to read, and when it was asked for (`nextOrder`). */
export interface RunListing { readonly asked: number; readonly runIds: readonly string[] }

const NONE: ReadonlySet<string> = new Set()

/**
 * The Runs of one page (`ConversationScope`), each held once: the transcript, the activity strip, a turn's controls,
 * a decision card and a work's result all show the Run held here, and all of them read it with `read`, which keeps
 * the answer asked for last. It lives as long as the access it was read with.
 *
 * A Run is not read yet, held, or refused. A refusal (401, 403 or 404, for the Run or its turn, whoever on the page
 * asked) ends the page's access to it: the Run, its poll and every read still out go with it, and what any of them
 * still brings, or a parent supplies from before, is taken by nobody. A new access begins only when the page is opened
 * anew (`reopen`) or the server names the Run again (`restore`), and then the Run is asked for, not assumed.
 */
export class ShownRuns {
  private readonly runs = new Map<string, Access | Refusal>()
  private refusedRuns = NONE
  /** The page itself was refused, and with it every Run. */
  private closed = false
  /** What `Access.since` is for a Run first asked about: the end of the last refusal of the page. */
  private since = 0
  private readonly inner = new Set<ShownRuns>()
  private readonly listeners = new Set<() => void>()

  private current(runId: string): Access | null {
    if (this.closed) return null
    let entry = this.runs.get(runId)
    if (!entry) this.runs.set(runId, entry = begun(this.since))
    return 'refusedAt' in entry ? null : entry
  }

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  /** The present access to a Run, the same signal for as long as it lasts; `null` for one that is refused. */
  readonly access = (runId: string): AbortSignal | null => this.current(runId)?.lifetime.signal ?? null
  readonly get = (runId: string): Run | undefined => this.current(runId)?.run
  readonly refused = (runId: string): boolean => !this.current(runId)
  /** The Runs refused one by one: the same set until another is, or the page is. */
  readonly refusals = (): ReadonlySet<string> => this.refusedRuns

  /** Whether this Run, however it got here, may be on the page. */
  admits(run: Run): boolean {
    const access = this.current(run.id)
    return Boolean(access) && !askedBefore(run, access!.since)
  }

  readonly show = (run: Run) => {
    const access = this.current(run.id)
    if (!access || run === access.run || laterRun(access.run, run) !== run || askedBefore(run, access.since)) return
    access.run = run
    this.changed()
  }

  /**
   * The one way a page reads a Run: the answer shows everywhere on it, and so does a refusal. `take` is given the Run as
   * the page then shows it, which a read asked for later may have answered already. Ends as `ask` does.
   *
   * Of the answers there are, the one asked for last counts. So a refusal is not the Run's when a read asked for after it
   * has been answered, also when both came in the same moment and it happens to be seen first. A later read that has
   * no answer yet does not hold it up.
   */
  async read(runId: string, options: RequestOptions, take: (run: Run) => void = () => undefined): Promise<boolean> {
    const access = this.current(runId)
    if (!access) return false
    const asked = nextOrder()
    const newer = () => askedAfter(access.run, asked) ? access.run : undefined
    access.asking.add(asked)
    try {
      return await this.under(access, options, within => readRunInOrder(runId, within).catch(async (cause: unknown) => {
        if (isConversationAccessRefusal(cause) && !newer() && [...access.asking].some(other => other > asked)) await momentOver()
        throw cause
      }), (run, deliver) => {
        this.show(run)
        if (access.run) deliver(access.run)
      }, (cause, deliver) => {
        const later = newer()
        if (!isConversationAccessRefusal(cause)) throw cause
        if (later) deliver(later)
        else this.refuse([runId])
      }, take)
    } finally { access.asking.delete(asked) }
  }

  /**
   * Reads something of a Run under the present access and gives it to `take`, in the step that finds both that access and
   * the caller's signal still good: whatever is made of the answer is made there. It then says which way it ended:
   * `true` when it was given; `false` when the access was refused, before, by this read or by anyone meanwhile, also if
   * there is a new one since, which has to ask for itself. It fails with an `AbortError` when the caller's own signal
   * ended it, and with any other failure as it is, which says nothing about access. It never waits for an answer that
   * would no longer be the caller's.
   */
  async ask<Answer>(runId: string, options: RequestOptions, request: (options: RequestOptions) => Promise<Answer>, take: (answer: Answer) => void): Promise<boolean> {
    const access = this.current(runId)
    return Boolean(access) && this.under(access!, options, request, (answer, deliver) => deliver(answer), cause => {
      if (!isConversationAccessRefusal(cause)) throw cause
      this.refuse([runId])
    }, take)
  }

  /** One request within an access. `land` and `miss` decide what its answer or failure is worth, and what is delivered of it, at once. */
  private async under<Answer, Given>({ lifetime: { signal: access } }: Access, options: RequestOptions, request: (options: RequestOptions) => Promise<Answer>,
    land: (answer: Answer, deliver: (given: Given) => void) => void, miss: (cause: unknown, deliver: (given: Given) => void) => void, take: (given: Given) => void): Promise<boolean> {
    let given = false
    // Landing shows the answer to the page, and whoever hears of it may end the access or the caller.
    const deliver = (value: Given) => { if (!access.aborted && !options.signal?.aborted) { given = true; take(value) } }
    try {
      await untilAborted([options.signal, access], signal => request({ ...options, signal }), answer => land(answer, deliver), cause => miss(cause, deliver))
    } catch (cause) {
      if (given) throw cause
      if (options.signal?.aborted) throw cancelled()
      if (!access.aborted) throw cause
    }
    if (!given && options.signal?.aborted) throw cancelled()
    return given
  }

  /** This viewer may not read these Runs; without naming any, the page as a whole. */
  refuse(runIds?: readonly string[]) {
    if (this.closed) return
    const refusedAt = nextOrder()
    const ended: Access[] = []
    for (const id of runIds ?? [...this.runs.keys()]) {
      const access = this.current(id)
      if (!access) continue
      ended.push(access)
      this.runs.set(id, { refusedAt })
    }
    if (runIds && !ended.length) return
    this.closed = !runIds
    this.note()
    for (const access of ended) {
      window.clearInterval(access.poll?.timer)
      access.lifetime.abort()
    }
    this.changed()
  }

  /** The page is opened anew: everything refused may be asked for again. */
  reopen() {
    if (!this.closed) { this.begin([...this.refusedRuns]); return }
    this.closed = false
    this.since = nextOrder()
    this.runs.clear()
    this.note()
    this.changed()
  }

  /**
   * An authorized answer names Runs this viewer may read. Those of them refused before it was asked for may be asked for
   * again, here and on the panels within; whether the Run itself is readable is then its own read's to say. A Run it
   * does not name, and one refused since, stays refused.
   */
  restore(listing: RunListing) {
    this.begin(listing.runIds.filter(id => {
      const entry = this.runs.get(id)
      return !this.closed && entry && 'refusedAt' in entry && entry.refusedAt < listing.asked
    }))
    for (const page of this.inner) page.restore(listing)
  }

  /** The Runs of a panel within, read with the same access: what gives a Run back here gives it back there. */
  contain(page: ShownRuns): () => void {
    this.inner.add(page)
    return () => { this.inner.delete(page) }
  }

  private begin(runIds: readonly string[]) {
    if (!runIds.length) return
    const since = nextOrder()
    for (const id of runIds) this.runs.set(id, begun(since))
    this.note()
    this.changed()
  }

  private note() {
    this.refusedRuns = new Set([...this.runs].flatMap(([id, entry]) => 'refusedAt' in entry ? [id] : []))
  }

  /** Rereads a Run every so often until the returned function is called. Everyone who follows it shares one timer. */
  follow(runId: string, every: number, scope: PanelScope): () => void {
    const access = this.current(runId)
    if (!access) return () => undefined
    const poll: Poll = access.poll ??= { every: Infinity, followers: new Set(), reading: false, request: new AbortController() }
    const read = () => {
      if (poll.reading) return
      poll.reading = true
      void this.read(runId, { ...scope, signal: poll.request.signal })
        .catch(() => undefined).finally(() => { poll.reading = false })
    }
    const pace = () => {
      const soonest = Math.min(...[...poll.followers].map(follower => follower.every))
      if (soonest === poll.every || access.poll !== poll || access.lifetime.signal.aborted) return
      window.clearInterval(poll.timer)
      if (!poll.followers.size) {
        poll.request.abort()
        access.poll = undefined
        return
      }
      const sooner = soonest < poll.every
      poll.every = soonest
      poll.timer = window.setInterval(read, soonest)
      if (sooner) read()
    }
    const follower = { every }
    poll.followers.add(follower)
    pace()
    return () => { if (poll.followers.delete(follower)) pace() }
  }

  private changed() { for (const listener of [...this.listeners]) listener() }
}

/** The Runs of the page around, given by its `ConversationScope`. */
export const ShownRunsContext = createContext<ShownRuns | null>(null)

/** The page's Runs, or for a control used outside any page its own, which end with the scope's identity just the same. */
export function useShownRuns(scope: PanelScope): ShownRuns {
  const [own] = useLifetime(scopeIdentity(scope), () => new ShownRuns())
  return useContext(ShownRunsContext) ?? own
}

/** One Run as the page shows it. A parent that read it itself supplies it, which counts like any other read. */
export function useShownRun(runs: ShownRuns, runId: string, supplied?: Run | null): Run | null {
  const held = useSyncExternalStore(runs.subscribe, () => runs.get(runId))
  useLayoutEffect(() => { if (supplied) runs.show(supplied) }, [runs, supplied])
  return held ?? (supplied && runs.admits(supplied) ? supplied : null)
}

/**
 * The page's present access to a Run, or `null` where it is refused, by whatever on the page asked. What is read of the
 * Run is kept with it: another access is another signal, so what was held under an earlier one is not taken for this one's.
 */
export function useRunAccess(runs: ShownRuns, runId: string): AbortSignal | null {
  return useSyncExternalStore(runs.subscribe, () => runs.access(runId))
}

/** The same for several Runs, in the order given: the same list until one of them changes. */
export function useRunAccesses(runs: ShownRuns, runIds: readonly string[]): readonly (AbortSignal | null)[] {
  const read = useMemo(() => {
    let last: readonly (AbortSignal | null)[] = []
    return () => {
      const next = runIds.map(runs.access)
      if (next.length !== last.length || next.some((access, index) => access !== last[index])) last = next
      return last
    }
  }, [runs, runIds])
  return useSyncExternalStore(runs.subscribe, read)
}

/** Takes what authorized answers named, with the commit that shows them, so what is asked for again is what they show. */
export function useListedRuns(runs: ShownRuns, listings: readonly RunListing[]) {
  useLayoutEffect(() => { for (const listing of listings) runs.restore(listing) }, [runs, listings])
}

/** Every Run refused on the page so far: the same set until there is another. */
export function useRefusedRuns(runs: ShownRuns): ReadonlySet<string> {
  return useSyncExternalStore(runs.subscribe, runs.refusals)
}

/** The named Runs the page holds, in the order named: the same object for as long as each is the same. */
export function useNamedRuns(runs: ShownRuns, named: ReadonlySet<string>): Record<string, Run> {
  const read = useMemo(() => {
    let last: Record<string, Run> = {}
    return () => {
      const next = Object.fromEntries([...named].flatMap(id => { const run = runs.get(id); return run ? [[id, run]] : [] }))
      const ids = Object.keys(next)
      if (ids.length !== Object.keys(last).length || ids.some(id => next[id] !== last[id])) last = next
      return last
    }
  }, [runs, named])
  return useSyncExternalStore(runs.subscribe, read)
}
