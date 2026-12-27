import type { AgentAttentionPage, AgentAttentionReadState, AgentAttentionStreamFrame, AgentWorkItem } from '@rainver/protocol'
import { AgentAttentionQuerySchema, AgentAttentionStreamFrameSchema, namedConversations, promptsUnread, workPromptsUnread } from '@rainver/protocol'
import { agentAttentionApi } from '../../api/client'
import { isTabShown } from '../../lib/tabReturn'
import { failureKind, type AttentionError } from './attentionError'
import { broughtUpToDate, countingListed, isListedBefore, laidOver, newestWorks, sameCounts, withoutSpaces, type NewestWorks, type WindowQuery } from './attentionWindows'
import { conversationKey, ConversationStatusStore, type HeldStatus } from './conversationStatusStore'
import { latestOf, overSince, readingOf, settledFrom, shownGroup, shownMarks, shownPage, shownUnread, wasRead, type WorkReading } from './conversationFacts'
import { LocalActivityStore, nextOrder } from './localActivity'
import { pageConversations, said } from './pageConversations'
import { readingSubjectKey } from './readingSubjectKey'
export { failureKind, type AttentionError }
export const queryKey = ({ outline, ...query }: WindowQuery) => JSON.stringify({ ...AgentAttentionQuerySchema.parse(query), ...(outline ? { outline } : {}) })
export const PERSONAL_QUERY = queryKey({})
type ListState = { page: AgentAttentionPage | null; error: AttentionError | null; loading: boolean }
/**
 * `deep`: the read under way (or the last one) reaches past the first page.
 * `asOf`, `turn`: how new the oldest page held is, by the server's clock and by
 * the announced change it was asked for after. `news`: conversations whose
 * status ran ahead of the works while the read under way was on its way.
 */
export type AttentionEntry = { key: string; query: WindowQuery; state: ListState; pages: number; deep: boolean; asOf: number; turn: number; news: Set<string>; listeners: Set<() => void>; request?: AbortController; token: number; dirty: boolean; lastRefresh: number; failures: number; timer?: ReturnType<typeof setTimeout> }
export const FILTER_REFRESH_MS = 5000
/** A list whose read failed is read again after 5 s, then ever later up to a minute, until one succeeds. */
export const LIST_RETRY_MAX_MS = 60_000
export const listRetryDelay = (failures: number) => Math.min(LIST_RETRY_MAX_MS, FILTER_REFRESH_MS * 2 ** failures)

const unreadCount = (items: readonly AgentWorkItem[]) => items.reduce((count, item) => count + Number(workPromptsUnread(item)), 0)
const subjectsOf = (items: readonly AgentWorkItem[]) => new Set(items.flatMap(item => item.read_states.map(({ subject }) => readingSubjectKey(subject))))
const conversationsOf = (page: AgentAttentionPage | null) => namedConversations(page?.items ?? []).map(({ space_id, session_id }) => conversationKey(space_id, session_id))
/** Rows wait for the end of a read of several pages, and for the page being loaded onto their end. */
const isReadingOn = (entry: AttentionEntry) => entry.state.loading && entry.deep
const reachesPast = (entry: AttentionEntry) => entry.pages > 1 || isReadingOn(entry)
/**
 * Unread works on every page (`total`), as the server counted them in the state
 * the stream calls `version`. Known to be in that count, each as it was then:
 * `works`, all of its first page, and `beyond`, others read in the very same state.
 */
type Count = { total: number; works: readonly AgentWorkItem[]; beyond: readonly AgentWorkItem[]; version: string | null }
type Counted = Count & { page: AgentAttentionPage | null; asOf: number; at: number; beats: number; shown: boolean }
const NOTHING: Counted = { total: 0, works: [], beyond: [], version: null, page: null, asOf: 0, at: 0, beats: 0, shown: true }

/**
 * One account lifetime: a personal stream window and only mounted filtered
 * windows. Rows, headings, numbers and dots are all derived from the same
 * evidence: these windows, `statuses` with its receipts, and this tab's
 * commands. An answer that arrives is taken in as a whole (`together`) before
 * anything is derived from it.
 *
 * A hidden tab reads nothing by itself, whatever it hears or is told: each part
 * keeps that it is due, and is read once when the tab is back (`returned`).
 */
export class AttentionStore {
  /** What every conversation list shows; every page and frame here is one more reading of it. */
  readonly statuses = new ConversationStatusStore({ ahead: keys => this.catchUp(keys), isLive: () => this.state.freshness === 'live' || this.state.freshness === 'connecting', answered: () => this.answered() })
  /** This tab's in-flight and accepted commands. */
  readonly activity = new LocalActivityStore(({ spaceId, sessionId, runId }) => {
    // An accepted send only starts work in its own conversation.
    if (!runId) { if (sessionId) this.statuses.ask([conversationKey(spaceId, sessionId)]); return }
    // A decision or stop also changes what is owed, wherever that work is shown.
    this.statuses.refresh(); void this.readCount(); this.invalidateShown()
  })
  /**
   * The newest personal answer, whichever way it came: a frame, the read
   * between two frames, or the first page of the list's own read. The rows,
   * their headings and both numbers all show this one, and only a later one
   * (`as_of`, the server's clock) replaces it.
   *
   * Its `total` moves only by what this tab learns of the works known to be in
   * it (`unreadIn`), never by the difference between two pages: a work that is
   * new on the first one may have been counted on a later page all along. An
   * answer that does not say its total moves the rows and headings; the number
   * stands, and `version` is null, until the server has counted again
   * (`calibrate`). `at` is when the answer was taken in (`nextOrder`), `beats`
   * how many frames since said nothing new but differed from it, and `shown`
   * whether the rows are of it, or still wait for the end of a longer read.
   */
  private counted = { ...NOTHING }
  /** How the page was read whose counts the personal list's headings show. */
  private headed: Pick<WorkReading, 'asOf' | 'version'> = { asOf: null }
  /** When the stream last moved the numbers alone. Such a frame has no page and so no time of its own. */
  private told = 0
  /** When the current connection was opened, and when the stream last had news: another state, or that connection (`nextOrder`). */
  private connected = 0
  private news = 0
  /** The server reads a frame after it sent the one before, so the next one includes whatever was confirmed before this. */
  private heard = 0
  /** The personal list was refused. Nothing fills it, or the numbers, but what is asked for since, or a new connection. */
  private refused = false
  private countRead: AbortController | undefined
  private countAgain = false
  /** The numbers were to be asked for while the tab was hidden. */
  private countDue = false
  /** Conversations whose status runs ahead of the works, until the next look at them, and those that did while the numbers were being read. */
  private readonly ahead = new Set<string>()
  private readonly countNews = new Set<string>()
  /** The Spaces the person is in as far as this tab was told. What may still be said of any other is `statuses.access`. */
  private spaces: readonly string[] = []
  /** Something was answered although the stream had been refused: access is back, and the provider opens it again. */
  readmitted: () => void = () => {}
  entries = new Map<string, AttentionEntry>()
  listeners = new Set<() => void>()
  state = { unread: 0, needsYou: 0, freshness: 'connecting', version: '', seq: 0 }
  closed = false
  /** Moves whenever anything rows, headings or numbers are derived from does. */
  revision = 0
  private readonly observers = new Set<() => void>()
  private newest: NewestWorks | null = null
  private depth = 0
  private moving = false
  /** `viewer`: whose account this is. Only what they owe an answer to waits for them. */
  constructor(private readonly viewer?: string) { this.statuses.observe(this.moved); this.activity.subscribe(this.moved) }

  observe = (listener: () => void) => { this.observers.add(listener); return () => { this.observers.delete(listener) } }
  private moved = () => {
    this.newest = null
    if (this.depth) { this.moving = true; return }
    this.revision++; this.recount()
    for (const listener of [...this.observers]) listener()
  }
  /** One answer is one change: nothing is derived, not even for a moment, from half of it. */
  private together(change: () => void) {
    this.depth++
    try { change() } finally { if (!--this.depth && this.moving) { this.moving = false; this.moved() } }
  }
  private works() {
    return this.newest ??= newestWorks([this.counted.page?.items ?? [], ...[...this.entries.values()].map(entry => entry.state.page?.items ?? [])])
  }
  /** A window's page with everything later that this tab knows of its works, before their shown groups. */
  private upToDate(page: AgentAttentionPage, query: WindowQuery, apart?: ReadonlySet<string>) {
    return broughtUpToDate(page, query, this.works(), queryKey(query) === PERSONAL_QUERY ? null : this.counted.page, apart)
  }
  /**
   * A window's page as its rows, headings and numbers show it. Its counts came
   * with the rows read last. The personal list's are the counted page's, and
   * its rows past that page may be of another state (`apart`): where the server
   * does not name it, of an earlier one by its clock.
   */
  shown(page: AgentAttentionPage, query: WindowQuery) {
    const local = this.activity.getSnapshot(), { version, asOf } = this.headed
    if (queryKey(query) !== PERSONAL_QUERY) return shownPage(this.upToDate(page, query), query, this.statuses, local, page.items.reduce((latest, item) => Math.max(latest, readingOf(item).order), 0))
    const isApart = (read: WorkReading) => version && read.version ? read.version !== version : (read.asOf ?? 0) < (asOf ?? 0)
    const apart = new Set(page.items.filter(item => isApart(readingOf(item))).map(item => item.work_key))
    return shownPage(this.upToDate(page, query, apart), query, this.statuses, local, 0, apart)
  }
  /** One work as every list shows it, whichever reading of it is at hand: the latest any window holds, under its shown group. */
  work(item: AgentWorkItem): AgentWorkItem {
    const latest = this.settledWork(latestOf(item, this.works().whole.get(item.work_key)))
    const group = shownGroup(latest, this.statuses, this.activity.getSnapshot())
    return group === latest.group ? latest : settledFrom(latest, { ...latest, group })
  }
  /**
   * The works of a window that is read to its end, as its numbers count them.
   * Until that end is reached, the viewer's own works it has not come to are
   * part of it as well: this tab knows them already.
   */
  everyWork(page: AgentAttentionPage | null, query: WindowQuery): readonly AgentWorkItem[] {
    const items = page ? this.shown(page, query).items : []
    if (page && !page.next_cursor || !this.counted.page) return items
    const held = new Set(items.map(item => item.work_key))
    return [...items, ...this.shown(this.counted.page, {}).items.filter(item => !held.has(item.work_key))]
  }
  /** Whether a work is one of the viewer's unread now, in its own conversation (`own`) or beyond it (`other`). */
  prompts(item: AgentWorkItem) { return shownUnread(item, this.statuses, this.activity.getSnapshot()) }
  /** What a work of a shown window is counted for, and for which of its conversations. */
  marks(item: AgentWorkItem) { return shownMarks(item, this.statuses, this.activity.getSnapshot(), this.viewer) }

  private recount() {
    const { page } = this.counted
    const known = page && this.upToDate(page, {})
    // Until the stream has said how many there are on every page, none is claimed.
    const unread = known && this.state.version ? this.unreadIn(this.counted) : 0
    const needsYou = known ? shownPage(known, {}, this.statuses, this.activity.getSnapshot()).counts.needs_you : 0
    if (unread === this.state.unread && needsYou === this.state.needsYou) return
    this.state = { ...this.state, unread, needsYou }; this.emit()
  }
  /** What a count of this state has in it past its first page's `works`, as far as known: rows read in that state, also those a closed list has let go of since. */
  private knownBeyond(version: string | null, works: readonly AgentWorkItem[], rows: readonly AgentWorkItem[] = this.entries.get(PERSONAL_QUERY)?.state.page?.items ?? []) {
    if (version === null) return []
    const known = new Set(works.map(item => item.work_key)), before = version === this.counted.version ? this.counted.beyond : []
    return [...before, ...rows.filter(item => readingOf(item).version === version)].filter(item => !known.has(item.work_key) && known.add(item.work_key))
  }
  /** What a count comes to by now: moved by what this tab has learned since of each work that is known to be in it, and of no other. */
  private unreadIn({ total, works, beyond }: Count) {
    const latest = this.works().whole, moved = (now: boolean, then: AgentWorkItem) => Number(now) - Number(workPromptsUnread(then))
    const first = works.reduce((sum, item) => { const { own, other } = this.prompts(this.settledWork(latestOf(item, latest.get(item.work_key)))); return sum + moved(own || other, item) }, 0)
    // Past them the stream is silent about what goes on, so only a confirmed reading is sure to be missing from its count.
    return Math.max(0, total + first + beyond.reduce((sum, item) => sum + moved(workPromptsUnread(this.settledWork(item)), readingOf(item).sent), 0))
  }
  /**
   * Whether an answer asked for at `began` may be from before a reading the
   * server has confirmed to this tab since: it names no such version, and does
   * not come to the number that is shown. Only one asked for after the reading
   * says whether it was counted.
   */
  private mayPrecede(count: Count, began: number) {
    const read = this.statuses.receipts.since(began)
    if (!read.length || this.unreadIn(count) === this.state.unread) return false
    const named = subjectsOf([...count.works, ...count.beyond])
    return read.some(({ subject }) => !named.has(readingSubjectKey(subject)))
  }
  /**
   * Conversations that are unread, or wait for the viewer, as this tab did not
   * know: ahead of the works, or only never read before. A status does not say
   * which work replied or asks, nor whether that is counted already or the
   * viewer's, so nothing is added for it. The numbers and the mounted windows
   * that lack such a work (`lacks`) are read again now, once for all of them;
   * one already being read is looked at when it arrives.
   */
  private catchUp(keys: readonly string[]) {
    if (!this.ahead.size) queueMicrotask(() => {
      const news = [...this.ahead]
      this.ahead.clear()
      if (this.closed) return
      if (this.countRead) for (const key of news) this.countNews.add(key)
      else if (this.lacksInCount(news)) void this.readCount()
      for (const entry of this.entries.values()) {
        if (entry.key === PERSONAL_QUERY || !entry.listeners.size) continue
        if (entry.state.loading) for (const key of news) entry.news.add(key)
        else if (this.lacksInWindow(entry, news)) {
          // Now instead of at the end of the coalescing pause.
          clearTimeout(entry.timer); entry.timer = undefined; entry.lastRefresh = 0
          this.invalidate(entry)
        }
      }
    })
    for (const key of keys) this.ahead.add(key)
  }
  private lacksInCount(news: Iterable<string>) {
    const { page, asOf, version } = this.counted
    return Boolean(page) && this.lacks(news, page!, {}, held => held.asOf > asOf && held.version !== version)
  }
  /** Asked for since the stream named this state, a window shows it, or a later one. */
  private lacksInWindow({ state, query, asOf, turn }: AttentionEntry, news: Iterable<string>) {
    return Boolean(state.page) && this.lacks(news, state.page!, query, held => held.asOf > asOf && !(turn === this.statuses.turn && held.version === this.state.version))
  }
  /**
   * Whether a window is older (`isOlder`) than what one of these conversations
   * says, and without a work that says it too. If another window has such a
   * work, that decides whether it belongs here: not another person's in the
   * viewer's own, nor one past the rows that are loaded. If none has, nobody
   * but the server can tell. A work says nothing of what was over since it was
   * read (`overSince`).
   */
  private lacks(news: Iterable<string>, page: AgentAttentionPage, query: WindowQuery, isOlder: (held: HeldStatus) => boolean) {
    const later = [...news].flatMap(key => {
      const held = this.statuses.get(key)
      if (!held?.status || query.space_id && held.status.space_id !== query.space_id || !isOlder(held)) return []
      const unread = promptsUnread({ activity: held.status.activity, unread: this.statuses.receipts.isUnread(key, held.status, held.order) })
      return [...unread ? [{ key, held, mark: 'unread' as const }] : [], ...held.status.needs_you ? [{ key, held, mark: 'needs' as const }] : []]
    })
    if (!later.length) return false
    const saying = (works: Iterable<AgentWorkItem>) => {
      const words = said(works, this.viewer)
      return ({ key, held, mark }: typeof later[number]) => (words.get(key)?.[mark] ?? []).filter(item => !overSince(held, mark, readingOf(item)))
    }
    const here = saying(this.upToDate(page, query).items), lacking = later.filter(news => !here(news).length)
    if (!lacking.length) return false
    const anywhere = saying(this.works().any.values()), last = page.next_cursor ? page.items[page.items.length - 1] : undefined
    const belongs = (item: AgentWorkItem) => (query.scope === 'all_visible' || item.mine) && (!query.project_id || item.project_id === query.project_id)
      && (!query.group || item.group === query.group) && (!last || isListedBefore(item, last))
    return lacking.some(news => { const works = anywhere(news); return !works.length || works.some(belongs) })
  }
  /**
   * A page has arrived: each work, and each conversation its works name, was
   * read at that one moment (`as_of`). Every page passes here once, whichever
   * window asked for it and whether or not that window still shows it, and
   * leaves behind what it has of a Space the person was out of since it was
   * read. `asked`: when. `before`: the works this window held in the stretch
   * the page covers.
   */
  private read(sent: AgentAttentionPage, asked: { began: number; turn: number; pushed?: boolean; version?: string }, before: readonly AgentWorkItem[], outline = false): AgentAttentionPage {
    const asOf = Date.parse(sent.as_of), order = this.statuses.orderOf(asOf, asked.began)
    const page = withoutSpaces(sent, id => !this.statuses.access.admits(id, order))
    const told = pageConversations(page, before, key => { const held = this.statuses.get(key); return held && held.asOf <= asOf ? held.status : undefined }, this.viewer)
    const statuses = new Map(told.statuses.map(status => [conversationKey(status.space_id, status.session_id), status]))
    const items = page.items.map(sent => {
      const item = { ...sent }
      wasRead(item, { asOf, order: asked.began, version: asked.version, outline, own: item.identity.kind === 'session' ? statuses.get(conversationKey(item.space_id, item.identity.source_id)) ?? null : null })
      return item
    })
    const works = new Map(items.flatMap(item => item.identity.kind === 'session' ? [[conversationKey(item.space_id, item.identity.source_id), item] as const] : []))
    this.statuses.take(told.keys, told.statuses, { ...asked, asOf, turn: told.complete ? asked.turn : null, works })
    return { ...page, items }
  }
  /** The server counts again, once for everything that waits for it: a count under way tells whether it was late enough. */
  private calibrate() { if (!this.countRead) void this.readCount() }
  /** The server's answer between two frames, for what this tab knows and the stream has not said yet. */
  private async readCount() {
    if (this.closed || !this.state.version) return
    if (this.countRead) { this.countAgain = true; return }
    if (!isTabShown()) { this.countDue = true; return }
    this.countDue = false
    const request = this.countRead = new AbortController()
    let began = 0
    try {
      do {
        this.countAgain = false; this.countNews.clear()
        began = nextOrder()
        const turn = this.statuses.turn
        const frame = AgentAttentionStreamFrameSchema.parse(await agentAttentionApi.snapshot({ signal: request.signal }))
        if (request.signal.aborted) return
        const { page } = frame
        if (page) this.together(() => {
          const first = this.read(page, { began, turn, version: frame.version }, this.counted.page?.items ?? [])
          const { page: shown, version, at } = this.counted, past = this.isPast(first, began), count = this.taken(frame, page, first)
          // Of an answer that came meanwhile and is later, only the total may still wait.
          if (past && (version !== null || at < began)) return
          // The stream moved the numbers meanwhile, something was read here, or a list shows more. Unless both are of one state, only another read can say which is later.
          if (this.told > began && frame.version !== this.state.version || this.mayPrecede(count, began) || past && !this.isAlike(first, shown!)) { this.countAgain = true; return }
          this.take(past ? shown! : first, count)
        })
        if (this.lacksInCount(this.countNews)) this.countAgain = true
        // Hidden meanwhile: it is asked for when the tab is back.
        if (this.countAgain && !isTabShown()) { this.countDue = true; return }
      } while (this.countAgain)
    } catch (cause) {
      // Any other failure leaves what is known: the stream goes on, and asks again while it differs.
      if (!request.signal.aborted && failureKind(cause) === 'denied') this.refuse(began)
    } finally { if (this.countRead === request) this.countRead = undefined }
  }
  /**
   * Read before the answer held. Of two of the same instant, the one that arrived while the other was being read stands,
   * unless it does not say its total.
   * What the current connection says, or was asked for since it opened, is later than an answer it found here, even if
   * the server's clock was set back meanwhile; a read asked for before it still goes by that clock.
   */
  private isPast(page: AgentAttentionPage, began = Infinity) {
    const { at, asOf: held, version } = this.counted, asOf = Date.parse(page.as_of)
    if (at < this.connected && began > this.connected) return false
    return asOf < held || asOf === held && at > began && version !== null
  }
  /**
   * Perhaps read while the person was still in a Space they have left since: whose the works on further pages are, only
   * an answer asked for after that tells. A count under way is one (`leave` ends any other).
   */
  private mayCountLeft(page: AgentAttentionPage, began: number) {
    return Boolean(page.next_cursor) && this.statuses.orderOf(Date.parse(page.as_of), began) < this.statuses.access.lastLeft
  }
  /** What an answer counts. Without the works of a Space it may not speak of it is neither the state it names nor counts as it says. */
  private taken({ version, unread_count: total }: { version: string; unread_count: number }, sent: AgentAttentionPage, { items: works }: AgentAttentionPage, rows?: readonly AgentWorkItem[]): Count {
    return works.length < sent.items.length ? { total: unreadCount(works), works, beyond: [], version: null } : { total, works, beyond: this.knownBeyond(version, works, rows), version }
  }
  private count(count: Count, page: AgentAttentionPage) {
    this.counted = { ...count, page: this.settled(page), asOf: Date.parse(page.as_of), at: nextOrder(),
      beats: count.version === this.counted.version ? this.counted.beats : 0, shown: false }
    this.refused = false
    this.statuses.keep(conversationsOf(page))
    this.moved()
  }
  /** A complete answer: rows, headings and both numbers move together. `wait`: the rows follow when the read under way ends, however it ends. */
  private take(page: AgentAttentionPage, count: Count, wait = false) {
    const personal = this.entry(PERSONAL_QUERY)
    this.count(count, page)
    if (!personal.listeners.size) {
      // Off-page pagination is disposable; keep the Shell window authoritative and
      // invalidate any older list response before replacing it with the newest page.
      clearTimeout(personal.timer); personal.timer = undefined; personal.request?.abort(); personal.token++
      personal.pages = 1; personal.dirty = false; personal.failures = 0
      this.acceptPage(personal, page, { loading: false, error: null })
    } else if (!wait) this.show(personal)
  }
  /** The newest answer in the personal list; a longer list keeps what it read past it until that is read again. */
  private show(personal: AttentionEntry) {
    const first = this.counted.page, list = personal.state.page
    if (!first) return
    if (list && reachesPast(personal)) { this.acceptPage(personal, laidOver(first, list)); return }
    if (personal.failures) { clearTimeout(personal.timer); personal.timer = undefined; personal.failures = 0 }
    this.acceptPage(personal, first, { error: null })
  }
  /**
   * What the personal list's own read brought. Its first page (`sent`, and as
   * it may be shown) is one more answer in order. It says its total, or lists
   * all there is; of a longer list from a server released before `unread_count`
   * the total stands, and is counted again if that page may have changed it.
   * A page loaded onto the end only adds rows.
   */
  private takeList(personal: AttentionEntry, list: AgentAttentionPage, began: number, sent?: AgentAttentionPage, first?: AgentAttentionPage) {
    const held = this.counted, past = first ? this.isPast(first, began) : held.at > began
    let unclear = false
    if (sent && first && !past) {
      const { version, unread_count } = sent
      const said = version !== undefined && unread_count !== undefined ? this.taken({ version, unread_count }, sent, first, list.items)
        : first.next_cursor ? null : { total: unreadCount(first.items), works: first.items, beyond: [], version: null }
      const headed = Boolean(held.page && sameCounts(first, held.page))
      const same = headed && (said ? this.unreadIn(said) === this.state.unread : this.isAlike(first, held.page!))
      // The stream moved the numbers alone since this read began: nothing says which of the two is later, unless they name one state.
      const later = this.told <= began || said?.version === this.state.version
      unclear = this.mayCountLeft(first, began) || !later && !headed
      const count = said && (later || same) && !this.mayPrecede(said, began) ? said : held
      if (!unclear) this.count({ ...count, version: count === said && later && said.version || (same ? held.version : null) }, first)
    }
    if (!first) this.counted = { ...held, beyond: this.knownBeyond(held.version, held.works, list.items) }
    const page = this.counted.page ?? list
    this.acceptPage(personal, !past && !unclear ? { ...list, counts: page.counts, as_of: page.as_of } : personal.pages > 1 ? laidOver(page, list) : page, { error: null })
    // A count settles what this one leaves open: that order or the total, or a change only a later page told of.
    if (unclear || this.counted.version === null) this.calibrate()
    else if (Date.parse(list.as_of) > this.counted.asOf && !sameCounts(list, page)) void this.readCount()
  }
  /** Whether two first pages count alike: the same groups, and the same works unread as far as this tab knows them by now. */
  private isAlike(one: AgentAttentionPage, other: AgentAttentionPage) {
    const unread = (page: AgentAttentionPage) => this.upToDate(page, {}).items.filter(item => { const { own, other } = this.prompts(this.settledWork(item)); return own || other }).map(item => item.work_key).sort().join()
    return sameCounts(one, other) && unread(one) === unread(other)
  }
  /**
   * Refused: nothing read under that access stays, and nothing asked for before comes back; neither the numbers, a
   * conversation's status nor another window's rows. Each other window on screen is then authorized once by itself.
   * News that came while this read (`began`) was being refused still has the list asked for once.
   */
  private refuse(began: number) {
    const personal = this.entry(PERSONAL_QUERY), again = personal.dirty || this.news > began
    this.together(() => {
      this.stopCount(); this.refused = true; this.counted = { ...NOTHING }; this.statuses.deny()
      this.emptied()
    })
    if (again) this.invalidate(personal)
    for (const entry of this.entries.values()) if (entry !== personal && entry.listeners.size) this.reread(entry)
  }
  private emptied() { for (const entry of this.entries.values()) this.empty(entry) }
  /** A window without its rows, and without the reads that could still bring them. */
  private empty(entry: AttentionEntry) {
    clearTimeout(entry.timer); entry.timer = undefined; entry.request?.abort(); entry.token++
    entry.pages = 1; entry.dirty = false; entry.failures = 0
    this.set(entry, { page: null, loading: false, error: 'denied' })
  }
  private stopCount() { this.countRead?.abort(); this.countRead = undefined; this.countAgain = this.countDue = false }
  entry(key: string) {
    let entry = this.entries.get(key)
    if (!entry) { entry = { key, query: JSON.parse(key) as WindowQuery, state: { page: null, error: null, loading: false }, pages: 1, deep: false, asOf: 0, turn: -1, news: new Set(), listeners: new Set(), token: 0, dirty: false, lastRefresh: 0, failures: 0 }; this.entries.set(key, entry) }
    return entry
  }
  /** Shown somewhere, or the only way back for the numbers of a refused account. */
  private isWanted(entry: AttentionEntry) { return entry.listeners.size > 0 || this.refused && entry.key === PERSONAL_QUERY }
  /** A list opened now has to read; the stream already keeps the first personal page. */
  isMissing(entry: AttentionEntry) { return entry.key === PERSONAL_QUERY ? entry.pages > 1 || this.refused : !entry.state.page }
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
  set(entry: AttentionEntry, next: Partial<ListState>) {
    entry.state = { ...entry.state, ...next }
    if (next.page !== undefined) this.moved()
    this.emit(entry)
  }
  private acceptPage(entry: AttentionEntry, page: AgentAttentionPage, next: Partial<ListState> = {}) {
    if (entry.key === PERSONAL_QUERY) {
      const [row] = this.counted.page?.items ?? []
      this.counted.shown = true; this.headed = row ? readingOf(row) : { asOf: null }
    }
    this.set(entry, { ...next, page: this.settled(page) })
  }
  /** A page may have been read before a reading the server has confirmed to this tab since: each exact version is as it was confirmed. */
  private settled(page: AgentAttentionPage): AgentAttentionPage {
    const items = page.items.map(item => this.settledWork(item))
    return items.some((item, index) => item !== page.items[index]) ? { ...page, items } : page
  }
  settledWork(item: AgentWorkItem) { return settledFrom(item, this.statuses.receipts.settle(item)) }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  /** A new connection starts from its own first answer, unless this tab has asked for a later one since. */
  begin() {
    this.refused = false; this.connected = this.news = this.heard = nextOrder()
    this.statuses.connected(this.connected)
    this.state = { ...this.state, seq: 0, freshness: 'connecting' }; this.emit()
  }
  status(freshness: string, error?: AttentionError) {
    this.heard = nextOrder()
    this.state = { ...this.state, freshness }; this.emit()
    if (error) for (const entry of this.entries.values()) this.set(entry, { error })
  }
  deny() {
    this.together(() => {
      this.stopCount(); this.refused = false; this.counted = { ...NOTHING }; this.statuses.deny()
      this.state = { unread: 0, needsYou: 0, freshness: 'denied', version: '', seq: 0 }; this.emit()
      this.emptied()
    })
  }
  /** `asked`: when this tab asked for it (`nextOrder`), for an answer it did ask for; none is said by the stream itself. */
  apply(frame: AgentAttentionStreamFrame, live = true, asked?: number): boolean {
    if (this.closed || live && frame.seq !== this.state.seq + 1) return false
    if (frame.type === 'attention.denied') { this.deny(); return true }
    const before = this.state.version, changed = frame.version !== before
    const whole = frame.type === 'attention.snapshot' || frame.type === 'attention.resync'
    const personal = this.entry(PERSONAL_QUERY), began = asked ?? this.heard
    this.together(() => {
      this.state = { ...this.state, freshness: live ? 'live' : 'snapshot', version: frame.version, seq: live ? frame.seq : 0 }
      if (changed) this.news = nextOrder()
      if (changed || whole) this.statuses.outdate()
      this.hear(personal, frame, before, began, asked === undefined)
      // Nothing has changed since the last frame, so a send accepted before that one is in what this tab holds.
      if (!changed) this.statuses.confirm(this.activity.getSnapshot().flatMap(({ runId, spaceId, sessionId }) => !runId && sessionId ? [conversationKey(spaceId, sessionId)] : []), began)
      this.heard = nextOrder()
    })
    this.emit()
    // The version covers every conversation status, so an unchanged one needs no read; nor does one a page has just brought.
    if (changed || whole) this.statuses.update()
    // No frame speaks for what was loaded past the first page.
    if ((changed || frame.page) && personal.listeners.size && reachesPast(personal)) this.invalidate(personal)
    if (changed || whole) for (const entry of this.entries.values()) if (entry.key !== PERSONAL_QUERY && entry.listeners.size) {
      if (whole) this.reread(entry)
      else this.invalidate(entry)
    }
    return true
  }
  /** The personal side of a frame. `before`: the version the stream named last. `began`: what was confirmed by then is in it. `pushed`: by the stream. */
  private hear(personal: AttentionEntry, frame: AgentAttentionStreamFrame, before: string, began: number, pushed: boolean) {
    const held = this.counted, changed = frame.version !== before
    if (this.refused) { if (changed || frame.page) this.invalidate(personal); return }
    const page = frame.page && this.read(frame.page, { began, turn: this.statuses.turn, pushed, version: frame.version }, held.page?.items ?? [])
    if (page && !this.isPast(page, pushed ? undefined : began)) {
      const count = this.taken(frame, frame.page!, page)
      if (this.mayCountLeft(page, began) || this.mayPrecede(count, began)) this.calibrate()
      else this.take(page, count, isReadingOn(personal))
      return
    }
    // The state shown already, whether the stream led to it or has now caught up with it.
    if (frame.version === held.version) return
    if (changed && !page && held.version === before) {
      // The stream is what is shown, and it moved the numbers alone: works past the first page changed, or conversations no work in it names.
      if (held.page?.conversations) this.statuses.stand(conversationsOf(held.page))
      const { counts, version } = frame, count = { total: frame.unread_count, works: held.works, beyond: this.knownBeyond(version, held.works), version }
      if (this.mayPrecede(count, began)) { this.calibrate(); return }
      this.told = nextOrder()
      this.counted = { ...held, ...count, page: held.page && counts ? { ...held.page, counts } : held.page }
      this.moved()
      if (!counts) return
      // Rows past the first page are not of this state yet: they and their headings follow together, with their own read.
      if (reachesPast(personal)) this.counted.shown = false
      else if (personal.state.page) this.set(personal, { page: { ...personal.state.page, counts } })
      return
    }
    // This tab has asked for something else since. A change announced without a time may be either older or newer: only asking tells.
    if (changed && !page) { void this.readCount(); return }
    if (changed && held.version === null) { this.calibrate(); return }
    // One such frame was on its way. If more follow the stream really differs, which is asked about ever later.
    const beats = ++held.beats
    if (beats > 1 && !(beats & (beats - 1))) void this.readCount()
  }
  /**
   * Everything this tab shows of Agent work, read again together: every
   * conversation's status, the personal numbers and each mounted window. For an
   * explicit refresh or an action the server just confirmed; a refused window is
   * authorized again by it. Each part keeps its own single request and order.
   */
  recalibrate() {
    if (this.closed) return
    this.statuses.refresh()
    void this.readCount()
    for (const entry of this.entries.values()) if (this.isWanted(entry)) this.reread(entry, true)
  }
  /** Back in front of the person: the same parts, without repeating a window read in the last seconds or one a live stream already keeps. */
  returned() {
    if (this.closed) return
    this.statuses.refresh()
    if (this.countDue) void this.readCount()
    this.invalidateShown()
  }
  /**
   * The Spaces the person is in now. Of one they left nothing read or asked for
   * before stays, or comes back with them. Either way everything shown is
   * authorized again, once. Whether they are in one more.
   */
  membership(spaces: readonly string[]): boolean {
    const gone = this.spaces.filter(id => !spaces.includes(id)), joined = spaces.filter(id => !this.spaces.includes(id))
    this.spaces = spaces
    if (this.closed) return joined.length > 0
    const back = joined.filter(id => this.statuses.access.isOut(id))
    this.together(() => {
      if (back.length) this.statuses.enter(back)
      if (gone.length) this.leave(gone)
    })
    // A refused stream is opened again for a Space the person is in now, and its first answer reads everything.
    if (gone.length || back.length && this.state.freshness !== 'denied') this.recalibrate()
    return joined.length > 0
  }
  /**
   * Whatever is held loses these Spaces at once. What a longer list counted
   * beyond its works may have been theirs: until the server has counted again,
   * only what is listed counts.
   */
  private leave(spaceIds: readonly string[]) {
    const { access } = this.statuses, isOut = (id: string) => access.isOut(id)
    for (const id of spaceIds) access.leave(id)
    this.stopCount(); this.statuses.leave(isOut); this.activity.leave(isOut)
    const kept = (page: AgentAttentionPage) => { const rest = withoutSpaces(page, isOut); return rest.next_cursor ? countingListed(rest) : rest }
    const page = this.counted.page && kept(this.counted.page)
    if (page !== this.counted.page) {
      const works = page!.items
      this.counted = { ...this.counted, page, total: unreadCount(works), works, beyond: [], version: null, beats: 0 }
      this.statuses.keep(conversationsOf(page))
      this.moved()
    }
    for (const entry of this.entries.values()) {
      if (isOut(entry.query.space_id ?? '')) this.empty(entry)
      else if (entry.state.page) this.set(entry, { page: kept(entry.state.page) })
    }
  }
  private answered() { if (this.state.freshness === 'denied') this.readmitted() }
  private invalidateShown() {
    for (const entry of this.entries.values()) {
      if (!this.isWanted(entry) || entry.key === PERSONAL_QUERY && entry.pages === 1 && !entry.state.error && !entry.dirty) continue
      // Do not sit out a long failure pause now that something happened.
      if (entry.failures) { clearTimeout(entry.timer); entry.timer = undefined }
      // The read that starts now covers what was left while the tab was hidden.
      if (!entry.state.loading) entry.dirty = false
      this.invalidate(entry)
    }
  }
  /** Coalesced invalidation, never a periodic reader; explicit/reconnect reads bypass it. A failed window keeps its own pause. */
  invalidate(entry: AttentionEntry) {
    if (this.closed || entry.timer) return
    if (entry.state.loading || !isTabShown()) { entry.dirty = true; return }
    const remaining = Math.max(0, FILTER_REFRESH_MS - (Date.now() - entry.lastRefresh))
    if (!remaining) { void this.refresh(entry); return }
    this.refreshAfter(entry, remaining)
  }
  private refreshAfter(entry: AttentionEntry, delay: number) {
    entry.timer = setTimeout(() => { entry.timer = undefined; if (!this.closed && this.isWanted(entry)) this.reread(entry) }, delay)
  }
  /** Reads a window without anyone looking at it having asked: now, or once the tab is back. */
  reread(entry: AttentionEntry, explicit = false) {
    if (isTabShown()) void this.refresh(entry, undefined, explicit)
    else entry.dirty = true
  }
  async refresh(entry: AttentionEntry, cursor?: string, explicit = false) {
    if (this.closed) return
    // Nothing is asked for in a Space the person is out of; back in it, every window is read again.
    if (this.statuses.access.isOut(entry.query.space_id)) { if (entry.state.error !== 'denied') this.empty(entry); return }
    if (entry.state.loading && !explicit) { entry.dirty = true; return }
    clearTimeout(entry.timer); entry.timer = undefined; entry.lastRefresh = Date.now()
    entry.request?.abort()
    const request = new AbortController(); entry.request = request
    const token = ++entry.token, began = nextOrder(), turn = this.statuses.turn, personal = entry.key === PERSONAL_QUERY
    entry.deep = Boolean(cursor) || entry.pages > 1; entry.news.clear()
    // A read nobody asked for keeps saying that the last one failed until it knows better.
    this.set(entry, { loading: true, ...(explicit || !entry.failures ? { error: null } : {}) })
    const current = () => !this.closed && !request.signal.aborted && token === entry.token
    const { outline, ...query } = entry.query
    try {
      const pages: AgentAttentionPage[] = []
      let next = cursor
      do {
        const page = await agentAttentionApi.list({ ...query, cursor: next }, { signal: request.signal, ...(outline ? { outline } : {}) })
        if (!current()) return
        pages.push(page); next = page.next_cursor ?? undefined
      } while (!cursor && pages.length < entry.pages && next)
      entry.pages = cursor ? entry.pages + 1 : pages.length; entry.failures = 0
      this.together(() => {
        const held = entry.state.page?.items ?? [], seen = new Set(cursor ? held.map(item => item.work_key) : [])
        const read = pages.map((page, index) => {
          // Only a first page says which of the works held here are gone; a later one says it of none.
          const listed = index || cursor ? new Set(page.items.map(item => item.work_key)) : null
          return this.read(page, { began, turn, version: page.version }, listed ? held.filter(item => listed.has(item.work_key)) : held, outline)
        })
        const items = read.flatMap(page => page.items.filter(item => !seen.has(item.work_key) && seen.add(item.work_key)))
        const list = { ...read[read.length - 1]!, items: cursor ? [...held, ...items] : items }
        if (!cursor) { entry.asOf = Date.parse(pages[0]!.as_of); entry.turn = turn }
        if (personal) this.takeList(entry, list, began, ...(cursor ? [] : [pages[0], read[0]]))
        else this.acceptPage(entry, list, { error: null })
      })
      // Older than what a conversation has said meanwhile: read once more, at once.
      if (this.lacksInWindow(entry, entry.news)) { entry.dirty = true; entry.lastRefresh = 0 }
      this.answered()
    } catch (cause) {
      if (!current()) return
      const error = failureKind(cause)
      if (error === 'denied' && personal) { this.refuse(began); return }
      // The rows waited for this read, or one it replaced; what came meanwhile does not wait for the next.
      if (personal && !this.counted.shown) this.show(entry)
      this.set(entry, { error, ...(error === 'denied' ? { page: null } : {}) })
      if (error === 'denied' && query.space_id) { this.statuses.access.lose(query.space_id); this.statuses.leave(spaceId => spaceId === query.space_id) }
      // A refusal is an answer: only a change, a return or the person asks again.
      if (error === 'denied') { entry.failures = 0; entry.pages = 1; return }
      const delay = listRetryDelay(entry.failures++)
      entry.dirty = false
      this.refreshAfter(entry, delay)
    } finally {
      if (current()) {
        this.set(entry, { loading: false })
        if (entry.dirty) { entry.dirty = false; this.invalidate(entry) }
      }
    }
  }
  /** The server confirmed this one reading of a work. */
  update(workKey: string, state: AgentAttentionReadState, spaceId = this.works().any.get(workKey)?.space_id) {
    if (!spaceId) return
    this.confirmViews(spaceId, [state])
    // Reading a reply also reads its transcript's older ones, which only the server can order: ask instead of guessing.
    if (state.unread || !state.conversation_session_id) return
    const unread = (page: AgentAttentionPage | null) => page?.items.some(item => item.work_key === workKey && item.unread)
    for (const entry of this.entries.values()) if (entry.listeners.size && unread(entry.state.page)) this.invalidate(entry)
    if (unread(this.counted.page)) void this.readCount()
  }
  /**
   * The server confirmed these exact readings; `sessionId` is the conversation that displayed them, `began` when they were
   * reported. Every window and number shows it at once.
   */
  confirmViews(spaceId: string, states: readonly AgentAttentionReadState[], sessionId?: string, began = nextOrder()) {
    if (this.closed || !states.length || !this.statuses.access.admits(spaceId, began)) return
    // Of a work not known to be in the total only the server can say whether this reading is one less: it counts again.
    const known = subjectsOf([...this.counted.works, ...this.counted.beyond])
    const unsure = Boolean(this.counted.page?.next_cursor) && states.some(({ subject }) => !known.has(readingSubjectKey(subject)))
    this.together(() => {
      this.statuses.settle(spaceId, states, sessionId)
      if (this.counted.page) this.counted.page = this.settled(this.counted.page)
      for (const entry of this.entries.values()) {
        const { page } = entry.state, next = page && this.settled(page)
        if (next && next !== page) this.set(entry, { page: next })
      }
    })
    if (unsure) void this.readCount()
  }
  open() { this.closed = false; this.statuses.open(); this.activity.open() }
  close() {
    this.closed = true
    this.together(() => {
      this.stopCount(); this.statuses.close(); this.activity.close()
      this.refused = false; this.counted = { ...NOTHING }; this.ahead.clear(); this.spaces = []
      for (const entry of this.entries.values()) {
        clearTimeout(entry.timer); entry.timer = undefined; entry.failures = 0; entry.request?.abort(); entry.token++
        entry.state = { page: null, error: null, loading: false }
      }
      this.listeners.clear()
      this.state = { unread: 0, needsYou: 0, freshness: 'connecting', version: '', seq: 0 }
    })
  }
}
