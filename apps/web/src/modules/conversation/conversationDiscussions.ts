import { roomsApi, type RequestOptions } from '../../api/client'
import type { RoomDiscussion, RoomDiscussionDetail } from '../../types/api'
import { isConversationAccessRefusal } from '../../lib/conversationPageCache'
import { answerWithin } from '../../lib/deadline'
import { untilAborted } from '../../lib/mergeAbortSignals'
import { nextOrder } from '../agent_work/localActivity'

/** A read of a discussion that has not answered by then has failed, whoever asked, and is made again. */
export const DISCUSSION_READ_TIMEOUT_MS = 20_000

/** What is shown, by discussion. */
export interface HeldDiscussions {
  readonly discussions: Readonly<Record<string, RoomDiscussion>>
  /** Only beside the record it was read for: none while a newer record waits for its own. */
  readonly details: Readonly<Record<string, RoomDiscussionDetail>>
  /** The Runs of its waves, which are its own however its record moves on: until it is refused or no message on screen names it. */
  readonly waves: Readonly<Record<string, readonly string[]>>
}
/** What the window around gives: how those of these Runs are read that were not asked for `since`, and what a failed read is told to. */
interface Around { readonly readRuns: (since: number, scope: RequestOptions, runIds: readonly string[]) => Promise<void>; readonly missed: () => void }

/** One request for a detail. Every request leaves one, whoever made it, and it says what need not be asked again. */
interface DetailRead {
  readonly asked: number
  /** The version of the record it was asked for, or that of its own answer when that is later. */
  covers: string
  /** The newest message naming the discussion that was known by then: what a refusal has judged. */
  readonly said: string
  /** What it lasts as long as. When one of them ends it, it counts as never asked. */
  readonly lifetimes: readonly (AbortSignal | undefined)[]
  /** It was answered, or has failed. That says nothing of what is held: `detail` does. */
  over: boolean
}

/**
 * One stay of a discussion on screen, from when messages there name it until none does or it is refused, or off it, from
 * then until it is named again. Whatever is read for those messages belongs to the visit it was asked in and is over with
 * it (a command's own reread goes on), and so is what a list asked for by then says of it (`heeds`). The next visit goes
 * by what is asked in it: nothing left of an earlier one counts.
 */
interface Visit { readonly lifetime: AbortController; /** When it began. */ readonly since: number }
const visitFrom = (since: number): Visit => ({ lifetime: new AbortController(), since })
/** A discussion one `bring` is to read, in the visit it had then. */
interface Candidate { readonly id: string; readonly visit: Visit }
const over = ({ visit }: Candidate) => visit.lifetime.signal.aborted

/**
 * What is known of one discussion. It is either open, and read as its record moves, or refused: then nothing of it is
 * held, no answer about it is taken and no request made, whoever would ask, until a message newer than those the
 * refused request knew of names it. That opens it anew (`readable`), and nothing else does.
 */
interface Entry {
  /** When the newest message naming it was written, of all there have been. Never a time of the record. */
  said: string
  /** Refused, as far as the messages up to this one go. */
  readonly refused?: string
  /** Lasts until the discussion is refused or the conversation left, and ends every read made of it. */
  readonly access: AbortController
  visit: Visit
  /** When it was opened anew or a command changed it: no answer asked for before is taken, a refusal neither. */
  since: number
  record?: { readonly value: RoomDiscussion; readonly asked: number }
  /** The request made last, however it went. */
  read?: DetailRead
  /** The request made last of those that were answered. */
  answered: number
  /** The answer taken last. It is read again unless it `stands`. */
  detail?: { readonly value: RoomDiscussionDetail; readonly asked: number }
}
const begun = (said = '', since = 0, refused?: string): Entry => ({ said, refused, access: new AbortController(), visit: visitFrom(since), since, answered: 0 })
/** The version of the record. An answer that brings an earlier one is behind, whenever it was asked for. */
const versionOf = ({ record }: Entry) => record?.value.updated_at ?? ''
/** Whether the detail held is the one of the record held. */
const paired = (entry: Entry) => Boolean(entry.detail && entry.detail.value.discussion.updated_at >= versionOf(entry))
const runsOf = ({ detail }: Entry): readonly string[] => detail?.value.waves.flatMap(wave => wave.run_ids) ?? []
/** Whether what a list asked for then says of it counts: it is not refused, and no command, refusal or change of visit came since. */
const heeds = (entry: Entry, asked: number) => entry.refused === undefined && asked > entry.since && asked > entry.visit.since
/** Whether the detail need not be read again. */
const stands = (entry: Entry) => paired(entry) && entry.detail!.asked > entry.since
export const NO_DISCUSSIONS: HeldDiscussions = { discussions: {}, details: {}, waves: {} }
export const later = (one: string, other: string) => one > other ? one : other

/**
 * The discussions of one conversation, as its messages name them: each one's record (from the list or its own read),
 * its detail (cost lines, quota hold), and the Runs of its waves, which no message may name yet.
 *
 * Which ones the messages on screen name is the window's to say (`within`): what is still asked or waited for only for
 * messages that have left is over then. `round` reads what is not held at its present version and nothing else, so a
 * transcript whose discussions have ended and are read costs nothing on each poll. The Runs of a wave are the window's
 * to read, for as long as they are the conversation's; one a detail brings is read with it.
 */
export class ConversationDiscussions {
  private entries = new Map<string, Entry>()
  private held = NO_DISCUSSIONS
  private lifetime = new AbortController()
  /** The discussions named by the messages on screen. */
  private window: ReadonlySet<string> = new Set()
  /** The lists that are out, and what each was asked for. */
  private readonly lists = new Set<{ readonly wanted: readonly Candidate[]; readonly lifetime: AbortController }>()
  /** The conversation itself was refused, and with it every discussion, also one a command still answers about. */
  private closed = false
  private readonly listeners = new Set<() => void>()

  constructor(private readonly roomId: string, private readonly conversationId: string | null, private readonly around: Around) {}

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  readonly snapshot = () => this.held

  /** The conversation is opened anew, or left: nothing held or still out of it counts any more. */
  readonly clear = () => {
    this.closed = false
    this.lifetime.abort()
    this.lifetime = new AbortController()
    for (const { access, visit } of this.entries.values()) { access.abort(); visit.lifetime.abort() }
    this.entries = new Map()
    this.window = new Set()
    this.publish()
  }

  readonly refuse = () => {
    this.clear()
    this.closed = true
  }

  /** A command's own answer. */
  readonly keep = (record: RoomDiscussion) => {
    const entry = this.closed ? undefined : this.readable(record.id)
    if (!entry) return
    this.keepRecord(entry, record, nextOrder())
    this.publish()
  }

  /** A command changed this one, or every one that can still go on: what is held of it is shown until it is read again. */
  readonly changed = (discussionId?: string) => {
    const at = nextOrder()
    for (const [id, entry] of this.entries) {
      const status = entry.record?.value.status
      if (discussionId ? id === discussionId : status === 'active' || status === 'cap_reached') entry.since = at
    }
  }

  /** Reads one now, whatever is held or out, unless it is refused. Fails as its request does. */
  readonly read = (discussionId: string, scope: RequestOptions): Promise<void> => this.readDetail(discussionId, nextOrder(), scope)

  /** The messages on screen name these now, each last at the time given. */
  readonly within = (named: ReadonlyMap<string, string>) => {
    if (this.closed) return
    const before = this.window
    this.window = new Set(named.keys())
    for (const [id, said] of named) {
      const entry = this.entry(id)
      entry.said = later(entry.said, said)
      if (!before.has(id)) entry.visit = visitFrom(nextOrder())
    }
    const left = [...before].filter(id => !named.has(id))
    for (const id of left) {
      const entry = this.entry(id)
      entry.visit.lifetime.abort()
      entry.visit = visitFrom(nextOrder())
    }
    if (left.length) this.releaseLists()
    if (left.length || [...named.keys()].some(id => !before.has(id) && this.entry(id).detail)) this.publish()
  }

  /**
   * One round (`since` then): brings those the newest page names up to date, and of the others on screen goes on with
   * the ones whose detail does not stand yet. A failed read is reported to the conversation, not thrown, and made again
   * by the next round.
   */
  readonly round = async (newest: readonly string[], since: number, scope: RequestOptions): Promise<void> => {
    const unread = [...this.window].filter(id => !newest.includes(id) && !stands(this.entry(id)))
    await this.bring([...newest, ...unread], since, scope)
  }

  /** The record comes first where it may have moved, and each detail is asked for once in a round for each version of it. */
  readonly bring = async (ids: readonly string[], round: number, scope: RequestOptions): Promise<void> => {
    if (!this.conversationId || this.closed) return
    const settled: Candidate[] = [], moving: Candidate[] = []
    for (const id of ids) {
      const entry = this.window.has(id) && this.readable(id)
      if (entry) (this.recordStands(entry) ? settled : moving).push({ id, visit: entry.visit })
    }
    // Asked of each one as it is by then: while a list is waited for, other reads land and fail. But only in the visit
    // it was asked in: one that left or was refused meanwhile is not read for this, also when it is back.
    const readDue = (due: readonly Candidate[], leftOut: (candidate: Candidate) => boolean = () => false) => Promise.all(due
      .filter(candidate => !over(candidate) && this.detailDue(this.entry(candidate.id), round, leftOut(candidate)))
      .map(({ id, visit }) => this.readDetail(id, round, scope, visit.lifetime.signal).catch(cause => this.miss(cause, scope))))
    await Promise.all([
      readDue(settled),
      // The messages stay on screen also when what is said of a discussion cannot be read. One the list leaves out is read by its id.
      moving.length ? this.readList(moving, scope)
        .then(listed => readDue([...settled, ...moving], candidate => moving.includes(candidate) && !listed.has(candidate.id)))
        .catch(cause => this.miss(cause, scope)) : undefined,
    ])
  }

  /** The entry to read it with, or none while it is refused. The one way back from a refusal. */
  private readable(id: string): Entry | undefined {
    const entry = this.entry(id)
    if (entry.refused === undefined) return entry
    if (entry.said <= entry.refused) return undefined
    const anew = begun(entry.said, nextOrder())
    this.entries.set(id, anew)
    return anew
  }

  /** Whether the record is as the messages have it. One at work, or that a command changed, is asked about again. */
  private recordStands({ record, since, said }: Entry): boolean {
    return Boolean(record && record.value.status !== 'active' && record.asked > since && said <= record.value.updated_at)
  }

  /**
   * Whether this round is to read the detail: the one held does not stand, or only it can say what the record is now
   * (`leftOut` of the list). Not while a request for this version is waited for, nor when one made since the round
   * began is over: how that went, also when it failed or was behind, is for the next round to go by.
   */
  private detailDue(entry: Entry, round: number, leftOut: boolean): boolean {
    const { read, since } = entry
    if (read && read.covers >= versionOf(entry) && read.asked > since && (read.over ? read.asked > round : !read.lifetimes.some(signal => signal?.aborted))) return false
    return leftOut || !stands(entry)
  }

  /** Ends the lists none of whose candidates is on the visit it was asked for in any more. */
  private releaseLists() {
    for (const { wanted, lifetime } of this.lists) if (wanted.every(over)) lifetime.abort()
  }

  /** The discussions the list told about, on screen or not. It says nothing of one that does not heed it. */
  private async readList(wanted: readonly Candidate[], scope: RequestOptions): Promise<ReadonlySet<string>> {
    const asked = nextOrder(), told = new Set<string>(), list = { wanted, lifetime: new AbortController() }
    this.lists.add(list)
    await this.ask([scope.signal, list.lifetime.signal], scope, options => roomsApi.discussions(this.roomId, this.conversationId!, options), list => {
      for (const item of list.items) {
        if (item.session_id !== this.conversationId) continue
        const entry = this.entry(item.id)
        if (!heeds(entry, asked)) continue
        told.add(item.id)
        this.keepRecord(entry, item, asked)
      }
      this.publish()
    }).finally(() => this.lists.delete(list))
    return told
  }

  /** `reader`: what it is read for, beside the caller's own scope. */
  private async readDetail(id: string, round: number, scope: RequestOptions, reader?: AbortSignal): Promise<void> {
    if (!this.conversationId || this.closed) return
    const entry = this.readable(id)
    if (!entry) return
    const read: DetailRead = { asked: nextOrder(), covers: versionOf(entry), said: entry.said, lifetimes: [scope.signal, entry.access.signal, reader], over: false }
    entry.read = read
    await this.ask(read.lifetimes, scope, options => roomsApi.discussion(this.roomId, this.conversationId!, id, options), detail => {
      read.over = true
      if (read.asked < entry.since) return
      const version = detail.discussion.updated_at, held = entry.detail
      entry.answered = Math.max(entry.answered, read.asked)
      read.covers = later(read.covers, version)
      this.keepRecord(entry, detail.discussion, read.asked)
      if (version < versionOf(entry)) {
        // Behind the record: nothing of it is taken. The request made last is the one that has to be made again.
        if (entry.read === read) this.around.missed()
        return
      }
      if (!held || held.value.discussion.updated_at < version || held.asked < read.asked) entry.detail = { value: detail, asked: read.asked }
      this.publish()
    }, cause => {
      read.over = true
      // Refused, unless what was asked for later has been answered, or a command accepted since.
      if (isConversationAccessRefusal(cause) && read.asked > entry.since && read.asked > entry.answered) {
        this.entries.set(id, begun(entry.said, 0, read.said))
        entry.access.abort()
        entry.visit.lifetime.abort()
        this.releaseLists()
        this.publish()
        // Something newer was said while it was out: that is still to be asked about.
        if (entry.said > read.said) this.around.missed()
      }
      throw cause
    })
    // Later waves are dispatched by hidden internal messages, so their Runs are in no visible message until they reply:
    // the detail is the live index of them. The wait is over with that of the detail, whatever becomes of the requests.
    await untilAborted([this.lifetime.signal, ...read.lifetimes], () => this.around.readRuns(round, scope, runsOf(entry)), () => undefined)
      .catch(cause => this.miss(cause, scope))
  }

  /** One request, over at once with whoever asked or with what it is about, and after DISCUSSION_READ_TIMEOUT_MS. */
  private ask<Answer>(lifetimes: readonly (AbortSignal | undefined)[], scope: RequestOptions, request: (options: RequestOptions) => Promise<Answer>,
    take: (answer: Answer) => void, miss?: (cause: unknown) => void): Promise<void> {
    return untilAborted([this.lifetime.signal, ...lifetimes],
      signal => answerWithin(DISCUSSION_READ_TIMEOUT_MS, 'discussion not answered', signal, within => request({ ...scope, signal: within })), take, miss)
  }

  /** Read again soon, also when the round it belonged to was ended. Not when it was refused, or what it was about is over. */
  private miss(cause: unknown, scope: RequestOptions) {
    const over = cause instanceof DOMException && cause.name === 'AbortError' && !scope.signal?.aborted
    if (!over && !isConversationAccessRefusal(cause)) this.around.missed()
  }

  private entry(id: string): Entry {
    let entry = this.entries.get(id)
    if (!entry) this.entries.set(id, entry = begun())
    return entry
  }

  /** The later version counts, and of the same one the answer asked for later. */
  private keepRecord(entry: Entry, value: RoomDiscussion, asked: number) {
    const held = entry.record
    if (!held || held.value.updated_at < value.updated_at || held.value.updated_at === value.updated_at && held.asked < asked) entry.record = { value, asked }
  }

  private publish() {
    // Being named or refused shows nothing: only what has been read of one does, and beside its record only on screen.
    const entries = [...this.entries].filter(([, { record }]) => record), onScreen = entries.filter(([id]) => this.window.has(id))
    this.held = entries.length ? {
      discussions: Object.fromEntries(entries.map(([id, { record }]) => [id, record!.value])),
      details: Object.fromEntries(onScreen.flatMap(([id, entry]) => paired(entry) ? [[id, entry.detail!.value]] : [])),
      waves: Object.fromEntries(onScreen.map(([id, entry]) => [id, runsOf(entry)])),
    } : NO_DISCUSSIONS
    for (const listener of [...this.listeners]) listener()
  }
}
