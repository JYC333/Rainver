import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest'
import type { AgentAttentionNotice, AgentAttentionStreamFrame } from '@rainver/protocol'
import { agentAttentionApi, ApiRequestError } from '../../api/client'
import { FEED_START_HIDDEN_MS, FEED_START_MS } from '../../lib/tabFeed'
import { FakeBroadcastChannel } from '../../test/broadcastChannel'
import { AttentionDelivery } from './attentionDelivery'
import { AttentionStore, FILTER_REFRESH_MS, LIST_RETRY_MAX_MS, PERSONAL_QUERY } from './attentionStore'
import { AttentionUpdates, RECONNECT_BASE_MS } from './attentionUpdates'
import { nextOrder } from './localActivity'
import { page, work } from './fixtures.test-support'

vi.mock('../../api/client', async original => ({ ...await original<typeof import('../../api/client')>(),
  agentAttentionApi: { stream: vi.fn(), snapshot: vi.fn(), list: vi.fn(), conversationStatuses: vi.fn() } }))

type Connection = { say: (frame: Partial<AgentAttentionStreamFrame>) => void; fail: (error: Error) => void; signal: AbortSignal }
let connections: Connection[]
/** What the server holds: every read and every new connection sees it. */
let server: { version: string; unread: number; title: string }
let visibility: DocumentVisibilityState
const open = () => connections.filter(connection => !connection.signal.aborted)
const current = (): AgentAttentionStreamFrame => ({ type: 'attention.snapshot', seq: 1, version: server.version, page: page([work({ title: server.title })]), unread_count: server.unread, notices: [] })
const settle = (ms = FEED_START_MS * 2) => vi.advanceTimersByTimeAsync(ms)
const show = (state: DocumentVisibilityState) => { visibility = state; document.dispatchEvent(new Event('visibilitychange')) }

interface Tab { store: AttentionStore; updates: AttentionUpdates; delivery: AttentionDelivery; toasts: string[]; alerts: string[]; views: { recover: Mock; changed: Mock }; readonly shows: string; close: () => void }
const tabs: Tab[] = []
/** One tab of an account. All of them share this document, so they are shown and hidden together unless `visibility` is set by hand. */
function tab(account: string | null = 'account'): Tab {
  const store = new AttentionStore(), toasts: string[] = [], alerts: string[] = []
  const delivery = new AttentionDelivery(`user of ${account}`, () => {})
  const views = { recover: vi.fn(), changed: vi.fn() }
  const updates = new AttentionUpdates(account, store, delivery, views, {
    toast: notice => { toasts.push(notice.key); delivery.toasted(notice.key) },
    alert: notice => { if (delivery.acceptExternal(notice)) alerts.push(notice.key) },
  })
  const self = { store, updates, delivery, toasts, alerts, views,
    get shows() { const { freshness, unread } = store.state; return `${freshness} ${unread} ${store.entry(PERSONAL_QUERY).state.page?.items[0]?.title}` },
    close() { updates.close(); delivery.close(); store.close() } }
  tabs.push(self)
  return self
}
/** The first holds the stream, the others follow it; nothing they do afterwards waits for the pause between two reads. */
async function start(...some: Tab[]) { for (const item of some) { item.updates.start(); await settle() }; await settle(FILTER_REFRESH_MS) }
let seq: number
/** The server's state moves, and the open stream says so with these notices. */
function change(version: string, notices: string[] = []) {
  server = { version, unread: server.unread + 1, title: `work at ${version}` }
  open()[0]!.say({ ...current(), type: 'attention.invalidation', seq: ++seq, notices: notices.map((key): AgentAttentionNotice => ({ key, kind: 'finished', work_key: 'opaque-b' })) })
}

beforeEach(() => {
  vi.useFakeTimers(); vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel); vi.spyOn(Math, 'random').mockReturnValue(0.5)
  visibility = 'visible'; vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
  let owner = false
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: async (_name: string, { signal }: { signal: AbortSignal }, callback: () => Promise<void>) => {
    if (!owner) { owner = true; return callback() }
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
  } } })
  connections = []; server = { version: 'v1', unread: 1, title: 'work at v1' }; seq = 1
  vi.mocked(agentAttentionApi.stream).mockReset().mockImplementation((sink, options) => new Promise((_, fail) => {
    connections.push({ say: frame => sink(frame as AgentAttentionStreamFrame), fail, signal: options!.signal! })
    seq = 1; sink(current())
  }))
  vi.mocked(agentAttentionApi.snapshot).mockReset().mockImplementation(async ({ knownVersion } = {}) => ({ ...current(), ...(knownVersion === server.version && { page: null }) }))
  vi.mocked(agentAttentionApi.list).mockReset().mockImplementation(async () => page([work({ title: server.title })]))
  vi.mocked(agentAttentionApi.conversationStatuses).mockReset().mockResolvedValue({ as_of: '2026-10-20T12:00:00Z', items: [] })
})
afterEach(() => {
  for (const item of tabs.splice(0)) item.close()
  FakeBroadcastChannel.reset(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks()
  Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined })
})

it('keeps every visible tab current through one stream, each reading its own window', async () => {
  const [first, second, third] = [tab(), tab(), tab()]
  await start(first, second, third)
  expect(agentAttentionApi.stream).toHaveBeenCalledOnce()
  expect([first.shows, second.shows, third.shows]).toEqual(Array(3).fill('live 1 work at v1'))
  // One read each to begin with; the holder's word that this is still the version asks for no other.
  await settle(2 * FILTER_REFRESH_MS)
  expect(agentAttentionApi.snapshot).toHaveBeenCalledTimes(2)

  change('v2'); await settle()
  expect([first.shows, second.shows, third.shows]).toEqual(Array(3).fill('live 2 work at v2'))
  expect(vi.mocked(agentAttentionApi.snapshot).mock.calls.slice(2).map(([options]) => options?.knownVersion)).toEqual(['v1', 'v1'])
  // Several changes in a row are one more read, and the last of them is not missed.
  change('v3'); change('v4'); await settle()
  expect(second.shows).toBe('live 2 work at v2')
  await settle(FILTER_REFRESH_MS)
  expect([first.shows, second.shows, third.shows]).toEqual(Array(3).fill('live 4 work at v4'))
  expect(agentAttentionApi.snapshot).toHaveBeenCalledTimes(6)
  // What crossed between the tabs names versions, not what they hold.
  expect(JSON.stringify(FakeBroadcastChannel.posted)).not.toMatch(/work at|space-b/)
})

it('reads the conversation statuses of a following tab without waiting for its window', async () => {
  const [first, second] = [tab(), tab()]
  second.store.statuses.watch('space-b:a', () => {})
  await start(first, second)
  change('v2'); await settle(); await settle(1000)
  vi.mocked(agentAttentionApi.conversationStatuses).mockClear(); vi.mocked(agentAttentionApi.snapshot).mockClear()
  change('v3'); await settle()
  expect(agentAttentionApi.conversationStatuses).toHaveBeenCalledOnce()
  expect(agentAttentionApi.snapshot).not.toHaveBeenCalled()
})

it('reads nothing in hidden tabs, still alerts, and shows what waited once when a tab returns', async () => {
  const [first, second, third] = [tab(), tab(), tab()]
  for (const { store } of [first, second]) { store.statuses.watch('space-b:a', () => {}); store.entry(JSON.stringify({ project_id: 'project-b' })).listeners.add(() => {}) }
  await start(first, second, third)
  show('hidden'); await settle(FILTER_REFRESH_MS)
  const reads = () => [agentAttentionApi.snapshot, agentAttentionApi.list, agentAttentionApi.conversationStatuses].reduce((sum, read) => sum + vi.mocked(read).mock.calls.length, 0)
  const before = reads()
  change('v2', ['result']); await settle(20_000)
  expect(reads()).toBe(before)
  expect(open()).toHaveLength(1)
  expect([first.alerts, second.alerts, third.alerts]).toEqual([['result'], [], []])
  expect([first.toasts, second.toasts, third.toasts]).toEqual([[], [], []])
  // The person returns to the tab that follows; the others stay hidden.
  second.updates.close(); first.updates.close()
  await settle(FEED_START_HIDDEN_MS * 2)
  expect(open()).toHaveLength(1)
  show('visible'); await settle(FILTER_REFRESH_MS)
  expect(third.toasts).toEqual(['result'])
  expect(third.shows).toBe('live 2 work at v2')
})

it('reads what the lists of a hidden holder missed when it returns, whichever event comes first', async () => {
  const first = tab(), filter = first.store.entry(JSON.stringify({ project_id: 'project-b' }))
  first.store.statuses.watch('space-b:a', () => {}); filter.listeners.add(() => {})
  await start(first)
  for (const events of [['visibilitychange', 'focus'], ['focus', 'visibilitychange']]) {
    show('hidden'); const version = `v-${events[0]}`; change(version, [version]); await settle(FILTER_REFRESH_MS)
    vi.mocked(agentAttentionApi.list).mockClear(); vi.mocked(agentAttentionApi.conversationStatuses).mockClear()
    visibility = 'visible'
    for (const type of events) (type === 'focus' ? window : document).dispatchEvent(new Event(type))
    await settle()
    expect(filter.state.page?.items[0]?.title).toBe(`work at ${version}`)
    expect(agentAttentionApi.list).toHaveBeenCalledOnce(); expect(agentAttentionApi.conversationStatuses).toHaveBeenCalledOnce()
    expect(first.toasts.at(-1)).toBe(version)
    await settle(2000)
  }
  expect(agentAttentionApi.stream).toHaveBeenCalledOnce()
})

it('shows a result in one tab: the visible one that follows a hidden holder', async () => {
  const [first, second, third] = [tab(), tab(), tab()]
  await start(first, second, third)
  // Heard by the holder while it is hidden, and by the others while they are visible.
  visibility = 'hidden'; change('v2', ['result']); visibility = 'visible'
  await settle(FILTER_REFRESH_MS)
  expect([first, second, third].flatMap(({ toasts }) => toasts)).toEqual(['result'])
  expect(first.toasts).toEqual([])
  change('v3', ['next']); await settle(FILTER_REFRESH_MS)
  expect(first.toasts).toEqual(['next'])
  expect([...second.toasts, ...third.toasts]).toEqual(['result'])
})

it('does not show on return a result that was read elsewhere meanwhile', async () => {
  const [first, second] = [tab(), tab()]
  await start(first, second)
  visibility = 'hidden'; change('v2', ['result']); await settle()
  vi.mocked(agentAttentionApi.snapshot).mockImplementation(async () => ({ ...current(), version: 'v3', page: page([work({ unread: false, read_states: [] })]) }))
  first.close()
  show('visible'); await settle()
  expect(second.toasts).toEqual([])
})

it('goes on in another tab when the holder leaves, keeping what waits to be shown', async () => {
  const [first, second] = [tab(), tab()]
  await start(first, second)
  visibility = 'hidden'; change('v2', ['result']); await settle()
  first.close(); visibility = 'visible'; await settle()
  expect(open()).toHaveLength(1)
  expect(second.toasts).toEqual(['result'])
  change('v3', ['next'])
  expect(second.shows).toBe('live 3 work at v3')
  expect(second.toasts).toEqual(['result', 'next'])
})

it('lets each tab be judged for itself when one is refused', async () => {
  const [first, second] = [tab(), tab()]
  await start(first, second)
  open()[0]!.say({ type: 'attention.denied', seq: 2, version: '', page: null, unread_count: 0, notices: [] })
  expect(first.shows).toBe('denied 0 undefined')
  await settle()
  expect(second.shows).toBe('live 1 work at v1')
  vi.mocked(agentAttentionApi.stream).mockRejectedValue(new ApiRequestError('gone', 403))
  open()[0]!.say({ type: 'attention.denied', seq: 2, version: '', page: null, unread_count: 0, notices: [] })
  await settle()
  expect(second.shows).toBe('denied 0 undefined')
  expect(open()).toHaveLength(0)
  // A following tab's own read is refused too.
  vi.mocked(agentAttentionApi.stream).mockClear()
  show('visible'); await settle()
  expect(agentAttentionApi.stream).toHaveBeenCalled()
})

it('tells every tab that the stream broke; each checks for itself until it is back', async () => {
  const [first, second] = [tab(), tab()]
  await start(first, second)
  server = { version: 'v2', unread: 2, title: 'work at v2' }
  open()[0]!.fail(new TypeError('network')); await settle()
  expect([first.shows, second.shows]).toEqual(['snapshot 2 work at v2', 'snapshot 2 work at v2'])
  await settle(RECONNECT_BASE_MS)
  expect([first.shows, second.shows]).toEqual(['live 2 work at v2', 'live 2 work at v2'])
  expect(agentAttentionApi.stream).toHaveBeenCalledTimes(2)
})

it('keeps trying when a following tab cannot read its window, and clears the failure', async () => {
  const [first, second] = [tab(), tab()]
  await start(first, second)
  vi.mocked(agentAttentionApi.snapshot).mockRejectedValueOnce(new ApiRequestError('busy', 503))
  change('v2'); await settle()
  expect(second.shows).toBe('stale 1 work at v1'); expect(second.store.entry(PERSONAL_QUERY).state.error).toBe('failed')
  await settle(RECONNECT_BASE_MS)
  expect(second.shows).toBe('live 2 work at v2'); expect(second.store.entry(PERSONAL_QUERY).state.error).toBeNull()
})

it('leaves what a hidden holder still owes to its return: the numbers it was to ask for, and a list that failed', async () => {
  const first = tab(), filter = first.store.entry(JSON.stringify({ project_id: 'project-b' }))
  filter.listeners.add(() => {})
  await start(first)
  vi.mocked(agentAttentionApi.list).mockRejectedValue(new ApiRequestError('busy', 503))
  change('v2'); await settle(FILTER_REFRESH_MS)
  expect(filter.state.error).toBe('failed')
  show('hidden')
  vi.mocked(agentAttentionApi.list).mockClear(); vi.mocked(agentAttentionApi.snapshot).mockClear()
  // The answer to a reading begun before it was hidden: the work still has another unread reply, which only the server can count.
  const spoken = (id: string) => ({ subject: { kind: 'message' as const, schema_version: 1 as const, message_id: id, revision: 'v1' }, unread: true, manual_unread: false, read_at: null, state_version: 0, conversation_session_id: 'session-b' })
  server = { version: 'v3', unread: 3, title: 'work at v3' }
  open()[0]!.say({ ...current(), type: 'attention.invalidation', seq: ++seq, page: page([work({ title: server.title, read_states: [spoken('m1'), spoken('m2')] })]) })
  first.store.update('opaque-b', { ...spoken('m1'), unread: false, state_version: 1 })
  for (const _ of [1, 2, 3]) { await settle(10_000); open()[0]!.say({ ...current(), type: 'attention.heartbeat', seq: ++seq, page: null }) }
  expect(agentAttentionApi.list).not.toHaveBeenCalled(); expect(agentAttentionApi.snapshot).not.toHaveBeenCalled()
  vi.mocked(agentAttentionApi.list).mockReset().mockImplementation(async () => page([work({ title: server.title })]))
  show('visible'); await settle(FILTER_REFRESH_MS)
  expect(agentAttentionApi.snapshot).toHaveBeenCalledOnce(); expect(agentAttentionApi.list).toHaveBeenCalledOnce()
  expect(filter.state).toMatchObject({ error: null, page: { items: [{ title: 'work at v3' }] } })
})

it('reads all a following tab shows when the person asks, through its own reads and without a second stream', async () => {
  const [first, second] = [tab(), tab()], filter = second.store.entry(JSON.stringify({ project_id: 'project-b' }))
  filter.listeners.add(() => {}); second.store.statuses.watch('space-b:a', () => {})
  await start(first, second)
  const refresh = () => { second.updates.reopen(); second.store.recalibrate() }
  // The stream has not said it yet.
  server = { version: 'v2', unread: 2, title: 'work at v2' }
  vi.mocked(agentAttentionApi.conversationStatuses).mockClear()
  refresh(); await settle(0)
  expect(second.shows).toBe('live 2 work at v2')
  expect(filter.state.page?.items[0]?.title).toBe('work at v2')
  expect(agentAttentionApi.conversationStatuses).toHaveBeenCalledOnce()
  // Its own read failed: asked again, it does not sit out the pause, and everything mounted comes back.
  vi.mocked(agentAttentionApi.snapshot).mockRejectedValueOnce(new ApiRequestError('busy', 503)); vi.mocked(agentAttentionApi.list).mockRejectedValue(new ApiRequestError('busy', 503))
  await settle(FILTER_REFRESH_MS)
  change('v3'); await settle()
  expect(second.shows).toBe('stale 2 work at v2'); expect(filter.state.error).toBe('failed')
  vi.mocked(agentAttentionApi.list).mockReset().mockImplementation(async () => page([work({ title: server.title })]))
  refresh(); await settle(0)
  expect(second.shows).toBe('live 3 work at v3')
  expect(filter.state).toMatchObject({ error: null, page: { items: [{ title: 'work at v3' }] } })
  expect(agentAttentionApi.stream).toHaveBeenCalledOnce()
})

it('takes a failure off every list of a following tab once its window can be read, even when nothing changed', async () => {
  const [first, second] = [tab(), tab()], filter = second.store.entry(JSON.stringify({ project_id: 'project-b' }))
  filter.listeners.add(() => {})
  await start(first, second)
  const answer = vi.mocked(agentAttentionApi.snapshot).getMockImplementation()!
  vi.mocked(agentAttentionApi.snapshot).mockRejectedValue(new ApiRequestError('busy', 503))
  open()[0]!.fail(new TypeError('network')); await settle()
  expect(second.shows).toBe('stale 1 work at v1'); expect(filter.state.error).toBe('failed')
  vi.mocked(agentAttentionApi.snapshot).mockReset().mockImplementation(answer)
  await settle(RECONNECT_BASE_MS)
  expect(second.shows).toBe('live 1 work at v1')
  expect(filter.state).toMatchObject({ error: null, page: { items: [{ title: 'work at v1' }] } })
})

it('shares nothing across accounts, or without a known account', async () => {
  const [first, other, unnamed] = [tab(), tab('other'), tab(null)]
  await start(first, other, unnamed)
  expect(open()).toHaveLength(3)
  expect(agentAttentionApi.snapshot).not.toHaveBeenCalled()
})

const beat = () => open()[0]!.say({ ...current(), type: 'attention.heartbeat', seq: ++seq, page: null })
/** What this browser asked for in the background, by route. */
const reads = () => ({ snapshot: vi.mocked(agentAttentionApi.snapshot).mock.calls.length, list: vi.mocked(agentAttentionApi.list).mock.calls.length, statuses: vi.mocked(agentAttentionApi.conversationStatuses).mock.calls.length })
const forget = () => { for (const read of [agentAttentionApi.snapshot, agentAttentionApi.list, agentAttentionApi.conversationStatuses]) vi.mocked(read).mockClear() }

it('keeps one stream through beats ten seconds apart, however often and whenever the person returns', async () => {
  const first = tab()
  await start(first); beat()
  for (let time = 0; time < 30; time++) {
    // Just before the next beat: the longest a stream that works is quiet.
    await settle(9_900); show('hidden'); show('visible')
    await settle(100); beat()
  }
  expect(agentAttentionApi.stream).toHaveBeenCalledOnce()
  expect(first.shows).toBe('live 1 work at v1')
  // One late beat is no silence; a stream that missed two of them is replaced, once.
  await settle(14_000); show('visible')
  expect(agentAttentionApi.stream).toHaveBeenCalledOnce()
  await settle(2_000); show('visible'); await settle(1_100); show('visible')
  expect(agentAttentionApi.stream).toHaveBeenCalledTimes(2)
  expect(open()).toHaveLength(1)
})

it.each(['holds the stream', 'follows another'])('asks for nothing in a hidden tab that %s, whatever it hears or is told, and once for everything on its return', async role => {
  const [first, second] = [tab(), tab()], { store, updates } = role === 'holds the stream' ? first : second
  const personal = store.entry(PERSONAL_QUERY), filter = store.entry(JSON.stringify({ project_id: 'project-b' }))
  await start(first, second)
  store.membership(['space-b', 'space-c'])
  personal.listeners.add(() => {}); filter.listeners.add(() => {}); store.statuses.watch('space-b:a', () => {})
  await store.refresh(filter); await settle(FILTER_REFRESH_MS)
  show('hidden'); forget()
  const quiet = async () => { for (let time = 0; time < LIST_RETRY_MAX_MS; time += 10_000) { await settle(10_000); beat() }; expect(reads()).toEqual({ snapshot: 0, list: 0, statuses: 0 }) }
  // Another version, with and without a window; the numbers alone; a whole window after a gap.
  change('v2'); await quiet()
  server = { version: 'v3', unread: 7, title: 'work at v3' }
  open()[0]!.say({ ...current(), type: 'attention.invalidation', seq: ++seq, page: null }); await quiet()
  server = { version: 'v4', unread: 8, title: 'work at v4' }
  open()[0]!.say({ ...current(), type: 'attention.resync', seq: ++seq }); await quiet()
  // A conversation runs ahead of the works, and one is read elsewhere.
  store.statuses.take(['space-b:a'], [{ space_id: 'space-b', session_id: 'a', activity: null, needs_you: true, unread: true, unread_states: [] }], { asOf: Date.now() + 1e10, began: nextOrder(), turn: 0 }); await quiet()
  store.confirmViews('space-b', [{ subject: { kind: 'message', schema_version: 1, message_id: 'm1', revision: 'v1' }, unread: false, manual_unread: false, read_at: null, state_version: 1, conversation_session_id: 'a' }], 'a'); await quiet()
  // What was begun before the tab was hidden is accepted now; the person is in other Spaces; the network is back.
  store.activity.begin({ spaceId: 'space-b', sessionId: 'a', runId: 'run', kind: 'approving' }).confirm(); store.activity.begin({ spaceId: 'space-b', sessionId: 'a', kind: 'sending' }).confirm(); await quiet()
  store.membership(['space-b']); await quiet()
  store.membership(['space-b', 'space-c']); await quiet()
  store.recalibrate(); updates.reopen(); await quiet()
  window.dispatchEvent(new Event('online')); await quiet()
  expect(open()).toHaveLength(1)

  visibility = 'visible'; document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus')); await settle(FILTER_REFRESH_MS)
  expect(filter.state).toMatchObject({ error: null, page: { items: [{ title: 'work at v4' }] } })
  expect(store.state).toMatchObject({ version: 'v4', unread: 8 })
  // Each part once; a following tab hears of the version from its own window, after its list began to be read, and makes sure of that list.
  expect(reads().list).toBe(role === 'holds the stream' ? 2 : 3); expect(reads().statuses).toBeLessThanOrEqual(2)
  expect(reads().snapshot).toBeLessThanOrEqual(3)
})

it('leaves a refused tab alone until something may have let it in again, then opens it once', async () => {
  const first = tab()
  await start(first)
  first.store.membership(['space-b'])
  first.store.entry(PERSONAL_QUERY).listeners.add(() => {})
  first.delivery.defer({ key: 'waiting', kind: 'finished', work_key: 'opaque-b' })
  vi.mocked(agentAttentionApi.stream).mockRejectedValueOnce(new ApiRequestError('gone', 403))
  open()[0]!.fail(new ApiRequestError('gone', 403)); await settle(600_000)
  expect(first.shows).toBe('denied 0 undefined')
  expect(agentAttentionApi.stream).toHaveBeenCalledOnce()
  // Nothing found under the refused access is shown later.
  expect(first.toasts).toEqual([])
  show('visible'); await settle(600_000)
  expect(agentAttentionApi.stream).toHaveBeenCalledTimes(2)
  show('visible'); await settle()
  expect(agentAttentionApi.stream).toHaveBeenCalledTimes(3)
  expect(first.shows).toBe('live 1 work at v1'); expect(first.toasts).toEqual([])
})

it('tells the reports of what was seen that the server answers, in the tab that holds the stream and in one that follows', async () => {
  const [first, second] = [tab(), tab()]
  await start(first, second)
  const told = () => [first, second].map(({ views }) => [views.recover, views.changed].map(call => call.mock.calls.splice(0).length))
  expect(told()).toEqual([[1, 0], [1, 0]])
  change('v2'); await settle(); beat(); await settle(FILTER_REFRESH_MS)
  expect(told()).toEqual([[0, 1], [0, 1]])
  open()[0]!.fail(new TypeError('network')); await settle()
  expect(told()[0]).toEqual([1, 0])
})
