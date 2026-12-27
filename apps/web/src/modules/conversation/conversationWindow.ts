import { useEffect, useMemo, useState } from 'react'
import type { RequestOptions } from '../../api/client'
import type { RoomMessage, Run } from '../../types/api'
import { messageFingerprint } from '../../lib/conversationPageCache'
import { untilAborted } from '../../lib/mergeAbortSignals'
import { nextOrder } from '../agent_work/localActivity'
import { askedAfter } from '../runs/latestRun'
import type { ShownRuns } from '../runs/shownRuns'
import { ConversationDiscussions, later, NO_DISCUSSIONS, type HeldDiscussions } from './conversationDiscussions'
import { namedDiscussionId } from './DiscussionGroup'
import { isTerminalRunStatus, messageRunIds } from './roomTimeline'

/** The messages on screen, what is held of their discussions, and the Runs that are this conversation's: always of one moment. */
export interface ShownWindow { readonly messages: readonly RoomMessage[]; readonly runs: ReadonlySet<string>; readonly discussions: HeldDiscussions }
const NOTHING: ShownWindow = { messages: [], runs: new Set(), discussions: NO_DISCUSSIONS }

/** A Run the server said is at work here: a page's `active_run_ids`, or the receipt of a command that started it. */
interface AtWork {
  /** When that was asked for or received (`nextOrder`): a page asked for before says nothing of it. */
  readonly said: number
  /** The message it is accounted for beside: the newest one by then. */
  readonly beside: string | undefined
  /** When a later page did not have it any more. */
  over?: number
}
/** What a Run is read and followed under for as long as anything makes it this conversation's. `asked`: when it was read last. */
interface Standing { readonly lifetime: AbortController; asked: number }

const ended = (run: Run) => isTerminalRunStatus(run.status) && run.status !== 'waiting_for_review'

/**
 * The accepted window of one conversation: the messages on screen, and all that follows from them. Nothing else says
 * which discussions are read (those the messages name) or which Runs are the conversation's. A Run is, while at least
 * one of these has it: a message, a discussion on screen (its waves), or the server's word that it is at work here.
 * These are derived again from what is held whenever that changes, never added up, so each can also take a Run away.
 *
 * A Run has one `standing` from the first of these to the last, however they come and go in between. Its reads, its
 * stream, its turn and the reread after a command all last as long as that, and end with it at once.
 */
export class ConversationWindow {
  private shown = NOTHING
  /** What was given to `show` last. */
  private told = NOTHING
  /** Of the messages held: the Runs they name, those of the newest first. */
  private named: readonly string[] = []
  private readonly atWork = new Map<string, AtWork>()
  private readonly standings = new Map<string, Standing>()
  /** The same Runs, in the order they are asked for when they do not all fit one request. */
  private order: readonly string[] = []
  /** The conversation was refused: nothing is on screen until it is opened anew. */
  private closed = false
  readonly discussions: ConversationDiscussions

  constructor(roomId: string, conversationId: string | null, private readonly shownRuns: ShownRuns, private readonly around: {
    readonly show: (shown: ShownWindow) => void
    /** These Runs are the conversation's no longer: what is held and read of them beside the Run goes too. */
    readonly release: (runIds: readonly string[]) => void
    /** A read failed and is to be made again soon. */
    readonly missed: () => void
  }) {
    this.discussions = new ConversationDiscussions(roomId, conversationId, { readRuns: this.readRuns, missed: around.missed })
    this.discussions.subscribe(() => this.settle())
  }

  get messages() { return this.shown.messages }

  /** Lasts while the Run is this conversation's; `null` when it is not. */
  readonly standing = (runId: string): AbortSignal | null => this.standings.get(runId)?.lifetime.signal ?? null

  /** The conversation is opened anew, or left. */
  readonly clear = () => {
    this.closed = false
    this.atWork.clear()
    this.discussions.clear()
    this.hold([])
  }

  readonly refuse = () => {
    this.clear()
    this.closed = true
    this.discussions.refuse()
  }

  /** The newest page, `asked` for then. It `replaces` what is on screen, or goes on from it. */
  readonly accept = (page: { items: readonly RoomMessage[]; active_run_ids?: readonly string[] }, asked: number, replaces: boolean) => {
    const beside = page.items.at(-1)?.id, active = new Set(page.active_run_ids), before = this.named
    for (const id of active) this.atWork.set(id, { said: asked, beside })
    for (const [id, work] of this.atWork) if (!active.has(id) && work.said < asked) work.over ??= nextOrder()
    const messages = replaces ? keepMessages(this.messages, page.items) : mergeMessages(this.messages, page.items)
    // One whose messages leave while it was at work, as far as is known here, has ended or is not told about any more.
    const named = new Set(messages === this.messages ? before : runsNamed(messages))
    for (const id of before) {
      const run = this.shownRuns.get(id)
      if (run && !ended(run) && !named.has(id) && !this.atWork.has(id)) this.atWork.set(id, { said: asked, beside: undefined, over: nextOrder() })
    }
    this.hold(messages)
  }

  /** One round of reading: each Run is asked for once in it, also one that a discussion's detail brings meanwhile. */
  readonly round = (newest: readonly RoomMessage[], scope: RequestOptions) => {
    const since = nextOrder()
    return { runs: this.readRuns(since, scope), discussions: this.discussions.round(discussionsNamed(newest), since, scope) }
  }

  /** Older messages, put before those held. What they name is read, but no Run that something else had read already. */
  readonly older = (items: readonly RoomMessage[], scope: RequestOptions) => {
    const held = new Set(this.messages.map(message => message.id))
    this.hold(uniqueMessages([...items.filter(message => !held.has(message.id)), ...this.messages]))
    void this.readRuns(1, scope, runsNamed(items))
    void this.discussions.bring(discussionsNamed(items), nextOrder(), scope)
  }

  /** A held copy, until the page itself is read. */
  readonly preview = (messages: readonly RoomMessage[]) => this.hold(messages)

  /** A message the server has just accepted. */
  readonly add = (message: RoomMessage) => this.hold(uniqueMessages([...this.messages, message]))

  readonly remove = (ids: ReadonlySet<string>) => this.hold(this.messages.filter(message => !ids.has(message.id)))

  /** A receipt says these are at work, which stands until a page asked for after it. */
  readonly started = (runIds: readonly string[]) => {
    if (this.closed) return
    const said = nextOrder(), beside = this.messages.at(-1)?.id
    for (const id of runIds) this.atWork.set(id, { said, beside })
    this.settle()
  }

  /**
   * Reads Runs of this conversation that are not known to have ended, each once `since` then (`nextOrder`), whoever
   * names it. Each answer shows as it lands: one that is slow or fails keeps no other from the screen. A read that
   * ends with the Run's standing has not failed.
   */
  private readonly readRuns = async (since: number, scope: RequestOptions, runIds = this.order): Promise<void> => {
    await Promise.all(runIds.map(id => {
      const standing = this.standings.get(id), held = this.shownRuns.get(id)
      if (!standing || standing.asked >= since || held && ended(held)) return
      standing.asked = nextOrder()
      const { signal } = standing.lifetime
      return untilAborted([scope.signal, signal], within => this.shownRuns.read(id, { ...scope, signal: within }), () => undefined)
        .then(() => { if (this.atWork.get(id)?.over !== undefined) this.settle() }, () => { if (!signal.aborted) this.around.missed() })
    }))
  }

  private hold(messages: readonly RoomMessage[]) {
    if (this.closed) return
    if (messages !== this.messages) {
      this.shown = { ...this.shown, messages }
      this.named = runsNamed(messages)
      const discussions = new Map<string, string>()
      for (const message of messages) {
        const id = namedDiscussionId(message)
        if (id) discussions.set(id, later(discussions.get(id) ?? '', message.created_at))
      }
      this.discussions.within(discussions)
    }
    this.settle()
  }

  /** Derives which Runs are the conversation's now, and shows what has changed. */
  private settle() {
    this.letGoOfWork()
    const discussions = this.discussions.snapshot()
    if (discussions !== this.shown.discussions) this.shown = { ...this.shown, discussions }
    const order = [...new Set([...this.atWork.keys(), ...this.named, ...Object.values(discussions.waves).flat()])]
    const runs = new Set(order)
    this.order = order
    const gone = [...this.standings].filter(([id]) => !runs.has(id))
    const come = order.filter(id => !this.standings.has(id))
    for (const [id] of gone) this.standings.delete(id)
    for (const id of come) this.standings.set(id, { lifetime: new AbortController(), asked: 0 })
    if (gone.length || come.length) this.shown = { ...this.shown, runs }
    for (const [, { lifetime }] of gone) lifetime.abort()
    if (gone.length) this.around.release(gone.map(([id]) => id))
    if (this.told === this.shown) return
    this.told = this.shown
    this.around.show(this.shown)
  }

  /**
   * One that is at work no longer stays until its ending has been read, and then as long as the message it is accounted
   * for beside: when it failed it left none of its own. It goes when a message names it, which then has it, when it
   * is refused, and when it still reads as unfinished though the page does not have it.
   */
  private letGoOfWork() {
    const over = [...this.atWork].filter(([, work]) => work.over !== undefined)
    if (!over.length) return
    const named = new Set(this.named), held = new Set(this.messages.map(message => message.id))
    for (const [id, { beside, over: since }] of over) {
      const run = this.shownRuns.get(id)
      const read = run && (ended(run) || askedAfter(run, since!))
      if (named.has(id) || this.shownRuns.refused(id) || read && !(ended(run) && held.has(beside!))) this.atWork.delete(id)
    }
  }
}

const runsNamed = (messages: readonly RoomMessage[]) => [...new Set(messages.flatMap(message => messageRunIds(message)).reverse())]
const discussionsNamed = (messages: readonly RoomMessage[]) => [...new Set(messages.flatMap(message => namedDiscussionId(message) ?? []))]

/** The window of the conversation on screen, which ends with it and with the access it is read with. */
export function useConversationWindow(roomId: string, conversationId: string | null, runs: ShownRuns, release: (runIds: readonly string[]) => void, missed: () => void): readonly [ConversationWindow, ShownWindow] {
  const [shown, show] = useState(NOTHING)
  const held = useMemo(() => new ConversationWindow(roomId, conversationId, runs, { show, release, missed }), [roomId, conversationId, runs, release, missed])
  useEffect(() => () => held.clear(), [held])
  return [held, shown]
}

/**
 * The full newest page is authoritative from its first overlap with the
 * loaded transcript. Keep the older prefix and take the page in server order.
 * A disjoint page starts a fresh window so paging cannot skip a gap.
 */
export function mergeMessages(current: readonly RoomMessage[], incoming: readonly RoomMessage[]): readonly RoomMessage[] {
  const freshIds = new Set(incoming.map(message => message.id))
  const overlap = current.findIndex(message => freshIds.has(message.id))
  return keepMessages(current, overlap > 0 ? [...current.slice(0, overlap), ...incoming] : incoming)
}

/** A message read again without a change stays the message it was, and a page that still stands the same page: nothing to draw again. */
function keepMessages(current: readonly RoomMessage[], next: readonly RoomMessage[]): readonly RoomMessage[] {
  const held = new Map(current.map(message => [message.id, message]))
  const kept = next.map(message => {
    const before = held.get(message.id)
    return before && (before === message || messageFingerprint(before) === messageFingerprint(message)) ? before : message
  })
  return kept.length === current.length && kept.every((message, index) => message === current[index]) ? current : kept
}

function uniqueMessages(messages: readonly RoomMessage[]): readonly RoomMessage[] {
  const seen = new Set<string>()
  return messages.filter(message => {
    if (seen.has(message.id)) return false
    seen.add(message.id)
    return true
  })
}
