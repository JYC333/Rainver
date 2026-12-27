import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentAttentionReadState, ConversationActivity, ConversationStatus, ConversationStatusPage } from '@rainver/protocol'
import { agentAttentionApi, ApiRequestError } from '../../api/client'
import { ConversationStatusStore, conversationKey, STATUS_READ_TIMEOUT_MS, STATUS_RETRY_BASE_MS, STATUSES_KEPT } from './conversationStatusStore'
import { deferred, work } from './fixtures.test-support'
import { nextOrder } from './localActivity'

vi.mock('../../api/client', async original => ({ ...await original<typeof import('../../api/client')>(), agentAttentionApi: { conversationStatuses: vi.fn() } }))
const read = vi.mocked(agentAttentionApi.conversationStatuses)
const answer = (second: number, sessions: Record<string, ConversationActivity | null> = {}): ConversationStatusPage => ({
  as_of: new Date(Date.UTC(2026, 11, 22, 0, 0, second)).toISOString(),
  items: Object.entries(sessions).map(([session_id, activity]) => ({ space_id: 'space', session_id, activity, needs_you: false, unread: !activity })),
})
const a = conversationKey('space', 'a')
const flush = () => vi.advanceTimersByTimeAsync(0)
beforeEach(() => { vi.useFakeTimers(); read.mockReset() })
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

it('reads every row that mounted together once, in batches of fifty, and never by itself afterwards', async () => {
  const store = new ConversationStatusStore()
  read.mockImplementation(async () => answer(1))
  for (let i = 0; i < 120; i++) store.watch(conversationKey('space', `s${i}`), () => {})
  await flush()
  expect(read.mock.calls.map(([keys]) => keys.length)).toEqual([50, 50, 20])
  await vi.advanceTimersByTimeAsync(600_000)
  expect(read).toHaveBeenCalledTimes(3)
})

it('keeps the later server answer, and reads again after a change announced during a read', async () => {
  const store = new ConversationStatusStore(), changed = vi.fn()
  read.mockResolvedValueOnce(answer(5, { a: 'executing' }))
  store.watch(a, changed)
  await flush()
  expect(store.get(a)?.status?.activity).toBe('executing')
  // Read by the server before the held one: ignored although it arrives now.
  read.mockResolvedValueOnce(answer(4))
  store.refresh()
  await flush()
  expect(store.get(a)?.status?.activity).toBe('executing')
  const slow = deferred<ConversationStatusPage>()
  read.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(answer(7))
  store.refresh(); await flush()
  store.refresh(); store.refresh(); await flush()
  expect(read).toHaveBeenCalledTimes(3)
  slow.resolve(answer(6, { a: 'waiting' }))
  await flush()
  expect(read).toHaveBeenCalledTimes(4)
  expect(store.get(a)?.status).toBeNull()
  // Once per visible change: executing, waiting, idle.
  expect(changed).toHaveBeenCalledTimes(3)
})

it('keeps what is known through failures and a hung read, and retries with backoff', async () => {
  const store = new ConversationStatusStore()
  read.mockResolvedValueOnce(answer(1, { a: 'executing' }))
  store.watch(a, () => {})
  await flush()
  read.mockRejectedValueOnce(new ApiRequestError('down', 503)).mockReturnValueOnce(new Promise(() => {})).mockResolvedValueOnce(answer(9))
  store.refresh(); await flush()
  expect(store.get(a)?.status?.activity).toBe('executing')
  await vi.advanceTimersByTimeAsync(STATUS_RETRY_BASE_MS)
  expect(read).toHaveBeenCalledTimes(3)
  await vi.advanceTimersByTimeAsync(STATUS_READ_TIMEOUT_MS)
  expect(store.get(a)?.status?.activity).toBe('executing')
  await vi.advanceTimersByTimeAsync(STATUS_RETRY_BASE_MS * 2)
  expect(store.get(a)?.status).toBeNull()
})

it('leaves a failed read to its return in a hidden tab, and goes on retrying in a visible one', async () => {
  const store = new ConversationStatusStore(), visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  read.mockRejectedValue(new ApiRequestError('down', 503))
  store.watch(a, () => {})
  await flush(); await vi.advanceTimersByTimeAsync(STATUS_RETRY_BASE_MS)
  expect(read).toHaveBeenCalledTimes(2)
  visibility.mockReturnValue('hidden')
  await vi.advanceTimersByTimeAsync(600_000)
  expect(read).toHaveBeenCalledTimes(2)
  visibility.mockReturnValue('visible')
  read.mockReset().mockRejectedValueOnce(new ApiRequestError('down', 503)).mockResolvedValue(answer(1, { a: 'executing' }))
  store.refresh(); await flush()
  expect(read).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(600_000)
  expect(read).toHaveBeenCalledTimes(2)
  expect(store.get(a)?.status?.activity).toBe('executing')
})

it('forgets everything on a refusal and an account change, whatever was asked for before', async () => {
  const store = new ConversationStatusStore()
  read.mockResolvedValue(answer(1, { a: 'executing' }))
  store.watch(a, () => {})
  await flush()
  const began = nextOrder()
  read.mockRejectedValueOnce(new ApiRequestError('refused', 403))
  store.refresh(); await flush()
  // Known to show nothing, for a row that mounts now too, so no caller falls back to an older page.
  const b = conversationKey('space', 'b'), leaveB = store.watch(b, () => {})
  for (const key of [a, b, conversationKey('space', 'c')]) expect(store.get(key)).toMatchObject({ status: null })
  // A page allowed before the refusal arrives after it.
  store.take([a], answer(9, { a: 'executing' }).items, { asOf: Date.UTC(2026, 11, 22, 0, 0, 9), began, turn: store.turn })
  expect(store.isRefused(a)).toBe(true)
  store.refresh(); await flush()
  expect(store.get(a)?.status?.activity).toBe('executing')
  leaveB(); await flush()
  // Access is back, but only an answer of its own ends what the refusal said about a row.
  expect(store.isRefused(b)).toBe(false)
  expect(store.isRefused(conversationKey('space', 'c'))).toBe(true)
  const late = deferred<ConversationStatusPage>()
  read.mockReturnValueOnce(late.promise)
  store.refresh(); await flush()
  store.close()
  late.resolve(answer(8, { a: 'queued' })); await flush()
  expect(store.get(a)).toBeUndefined()
  store.open(); await flush()
  expect(store.get(a)?.status?.activity).toBe('executing')
})

it('keeps what it knows when every list that showed a conversation has gone, and checks it on return only after a change', async () => {
  const store = new ConversationStatusStore()
  read.mockResolvedValue(answer(1, { a: 'executing' }))
  const leave = store.watch(a, () => {})
  await flush()
  const known = store.get(a)
  leave(); await flush(); await vi.advanceTimersByTimeAsync(600_000)
  expect(store.get(a)).toBe(known)
  store.watch(a, () => {})(); store.watch(a, () => {})(); await flush()
  expect(read).toHaveBeenCalledTimes(1)
  // Announced while nobody looked: nothing is read for it before somebody does, once.
  read.mockResolvedValue(answer(2))
  store.refresh(); await flush()
  expect(read).toHaveBeenCalledTimes(1)
  store.watch(a, () => {}); store.watch(a, () => {}); await flush()
  expect(read).toHaveBeenCalledTimes(2)
  expect(store.get(a)?.status).toBeNull()
})

it('checks a returning conversation while no stream would announce a change, and leaves it alone while one would', async () => {
  let live = false
  const store = new ConversationStatusStore({ isLive: () => live }), show = () => store.watch(a, () => {})
  read.mockResolvedValue(answer(1))
  const first = show(); await flush()
  expect(read).toHaveBeenCalledTimes(1)
  // A second list of the same conversation is not a return.
  show()(); await flush()
  expect(read).toHaveBeenCalledTimes(1)
  first(); const again = show(); await flush()
  expect(read).toHaveBeenCalledTimes(2)
  again(); live = true; show(); await flush()
  expect(read).toHaveBeenCalledTimes(2)
})

it('asks after a confirmed command only for what is on screen or counted, and for anything else when it returns', async () => {
  const [b, c, never] = ['b', 'c', 'never'].map(id => conversationKey('space', id)) as [string, string, string]
  const store = new ConversationStatusStore({ isLive: () => true })
  read.mockResolvedValue(answer(1))
  const leave = store.watch(a, () => {}); store.watch(b, () => {}); await flush()
  leave(); store.keep([c]); read.mockClear()
  store.ask([a, b, c, never]); await flush()
  expect(read.mock.calls.map(([keys]) => keys)).toEqual([[b, c]])
  store.watch(a, () => {}); await flush()
  expect(read.mock.calls.map(([keys]) => keys)).toEqual([[b, c], [a]])
})

it('tries a failed read again for what the numbers are counted from, though no list shows it', async () => {
  const gone = conversationKey('space', 'gone'), store = new ConversationStatusStore()
  read.mockResolvedValueOnce(answer(1)).mockRejectedValueOnce(new ApiRequestError('down', 503)).mockResolvedValue(answer(2, { a: 'executing' }))
  store.keep([a])
  const leave = store.watch(gone, () => {}); await flush()
  store.ask([a, gone]); await flush()
  leave()
  await vi.advanceTimersByTimeAsync(STATUS_RETRY_BASE_MS)
  expect(read.mock.calls.map(([keys]) => keys)).toEqual([[gone], [a, gone], [a]])
  expect(store.get(a)?.status?.activity).toBe('executing')
})

it('remembers a bounded number of conversations, and never lets go of one on screen or behind the numbers', async () => {
  const store = new ConversationStatusStore()
  const keys = Array.from({ length: STATUSES_KEPT + 50 }, (_, i) => conversationKey('space', `s${i}`))
  read.mockResolvedValue(answer(1))
  store.watch(keys[0]!, () => {}); await flush()
  store.keep([keys[1]!])
  store.take(keys, [], { asOf: Date.UTC(2026, 11, 22, 0, 0, 2), began: nextOrder(), turn: store.turn })
  expect(keys.filter(key => store.get(key))).toHaveLength(STATUSES_KEPT)
  expect(store.get(keys[0]!)).toBeDefined()
  expect(store.get(keys[1]!)).toBeDefined()
  expect(store.get(keys[2]!)).toBeUndefined()
  expect(store.get(keys.at(-1)!)).toBeDefined()
})

it('lets go of a Space the viewer has left at once, and lets what is still on screen ask for itself', async () => {
  const store = new ConversationStatusStore(), other = conversationKey('other', 'a'), changed = vi.fn()
  read.mockImplementation(async asked => ({ as_of: answer(1).as_of, items: asked.map(key => ({ space_id: key.split(':')[0]!, session_id: 'a', activity: 'executing', needs_you: false, unread: false })) }))
  store.watch(a, () => {}); store.watch(other, changed); await flush()
  read.mockClear(); changed.mockClear()
  store.leave(space => space === 'other')
  expect(store.get(other)).toBeUndefined()
  expect(changed).toHaveBeenCalledTimes(1)
  expect(store.get(a)?.status?.activity).toBe('executing')
  await flush()
  expect(read.mock.calls.map(([keys]) => keys)).toEqual([[other]])
})

it.each(['nobody shows any more', 'is still on screen'])('takes nothing of a Space from an answer asked for before it was left, for a conversation that %s', async shown => {
  const store = new ConversationStatusStore(), slow = deferred<ConversationStatusPage>(), other = conversationKey('other', 'a')
  read.mockReturnValueOnce(slow.promise).mockResolvedValue(answer(3))
  const stop = store.watch(a, () => {}); store.watch(other, () => {})
  await flush()
  if (shown === 'nobody shows any more') stop()
  store.leave(space => space === 'space')
  slow.resolve({ as_of: answer(2).as_of, items: [...answer(2, { a: 'executing' }).items, { ...answer(2, { a: 'queued' }).items[0]!, space_id: 'other' }] })
  await flush()
  expect(store.get(a)?.status?.activity).toBeUndefined()
  // The same answer still stands for a Space nobody left.
  expect(store.get(other)?.status?.activity).toBe('queued')
  // A row on screen asks again for itself, and only for itself.
  expect(read.mock.calls.slice(1).map(([keys]) => keys)).toEqual(shown === 'is still on screen' ? [[a]] : [])
})

it('takes nothing of a Space from a page asked for before it was left, and everything from one asked for since', async () => {
  const store = new ConversationStatusStore(), page = answer(9, { a: 'executing' })
  read.mockResolvedValue(answer(1, { a: 'executing' }))
  store.watch(a, () => {})(); store.watch(a, () => {}); await flush()
  const began = nextOrder(), take = (order: number) => store.take([a], page.items, { asOf: Date.parse(page.as_of), began: order, turn: store.turn, pushed: true })
  read.mockReturnValue(new Promise(() => {}))
  store.leave(space => space === 'space')
  take(began)
  expect(store.get(a)).toBeUndefined()
  take(nextOrder())
  expect(store.get(a)?.status?.activity).toBe('executing')
})

it('asks nothing in a Space the person is out of, not even again after a failure', async () => {
  const store = new ConversationStatusStore(), failing = deferred<ConversationStatusPage>(), other = conversationKey('other', 'a')
  read.mockReturnValueOnce(failing.promise).mockResolvedValue(answer(3))
  store.watch(a, () => {}); store.watch(other, () => {}); await flush()
  store.access.leave('space'); store.leave(space => space === 'space')
  store.watch(conversationKey('space', 'b'), () => {}); store.ask([a])
  failing.reject(new ApiRequestError('down', 503)); await flush()
  await vi.advanceTimersByTimeAsync(STATUS_RETRY_BASE_MS)
  expect(read.mock.calls.slice(1).map(([keys]) => keys)).toEqual([[other]])
})

it('announces a later answer that says the same, so nothing older or local outlasts it', async () => {
  const store = new ConversationStatusStore(), changed = vi.fn()
  read.mockResolvedValueOnce(answer(1, { a: 'executing' })).mockResolvedValueOnce(answer(2, { a: 'executing' }))
  store.watch(a, changed)
  await flush()
  const first = store.get(a)!
  store.refresh(); await flush()
  expect(changed).toHaveBeenCalledTimes(2)
  expect(store.get(a)!.asOf).toBeGreaterThan(first.asOf)
  expect(store.get(a)!.order).toBeGreaterThan(first.order)
})

const reply = (id: string, change: Partial<AgentAttentionReadState> = {}): AgentAttentionReadState => ({ subject: { kind: 'message', schema_version: 1, message_id: id, revision: 'r' }, unread: true, manual_unread: false, read_at: null, state_version: 0, conversation_session_id: 'a', ...change })
const readNow = (id: string) => reply(id, { unread: false, state_version: 1 })
/** An answer that names what is unread; without `named` one of a server released before it could. */
const unread = (second: number, states: AgentAttentionReadState[] | null): ConversationStatusPage => ({ as_of: answer(second).as_of,
  items: [{ space_id: 'space', session_id: 'a', activity: null, needs_you: false, unread: true, ...(states ? { unread_states: states } : {}) } satisfies ConversationStatus] })
/** What every list says of it. */
const isUnread = (store: ConversationStatusStore) => { const held = store.get(a)!; return store.receipts.isUnread(a, held.status, held.order) }

it('ends exactly the versions the server confirmed as read, before any later answer and in spite of an earlier one', async () => {
  const store = new ConversationStatusStore(), changed = vi.fn()
  read.mockResolvedValue(unread(1, [reply('one'), reply('two')]))
  store.watch(a, changed); await flush()
  const early = deferred<ConversationStatusPage>()
  read.mockReturnValueOnce(early.promise)
  store.refresh(); await flush()
  changed.mockClear()
  store.settle('space', [readNow('one')])
  expect(isUnread(store)).toBe(true)
  store.settle('space', [readNow('two')])
  expect(isUnread(store)).toBe(false)
  // Each receipt is a change its rows are told of.
  expect(changed).toHaveBeenCalledTimes(2)
  // Read by the server between the two receipts.
  early.resolve(unread(2, [reply('two')])); await flush()
  expect(isUnread(store)).toBe(false)
  // The same reply edited, and marked unread again elsewhere: neither is what was confirmed.
  store.take([a], unread(3, [reply('one', { subject: { ...reply('one').subject, revision: 'edited' } as never })]).items, { asOf: Date.UTC(2026, 11, 22, 0, 0, 3), began: nextOrder(), turn: store.turn })
  expect(isUnread(store)).toBe(true)
  store.take([a], unread(4, [reply('two', { state_version: 2, manual_unread: true })]).items, { asOf: Date.UTC(2026, 11, 22, 0, 0, 4), began: nextOrder(), turn: store.turn })
  expect(isUnread(store)).toBe(true)
})

it('keeps saying what was read here of a conversation off screen, however much is read after it', async () => {
  const store = new ConversationStatusStore(), b = conversationKey('space', 'b')
  read.mockResolvedValueOnce({ ...answer(1), items: [...unread(1, [reply('one')]).items, ...answer(1, { b: 'queued' }).items] })
  const leave = [a, b].map(key => store.watch(key, () => {}))
  await flush()
  for (const stop of leave) stop()
  const isUnread = (key: string) => { const held = store.get(key)!; return store.receipts.isUnread(key, held.status, held.order) }
  store.settle('space', [readNow('one')])
  store.settle('space', [reply('later', { state_version: 2, manual_unread: true, conversation_session_id: 'b' })])
  // One view report confirms up to two hundred versions of a long conversation.
  for (let opened = 0; opened < 8; opened++) store.settle('space', Array.from({ length: 200 }, (_, index) => ({ ...readNow(`${opened}-${index}`), conversation_session_id: `long-${opened}` })))
  expect([a, b].map(isUnread)).toEqual([false, true])
  // Their next reading says so by itself, so the receipts go like any other.
  const listed = work({ space_id: 'space', identity: { kind: 'session', source_id: 'a' }, read_states: [reply('one')] })
  expect(store.receipts.settle(listed)).not.toBe(listed)
  store.take([a, b], [], { asOf: Date.UTC(2026, 11, 22, 0, 0, 2), began: nextOrder(), turn: store.turn })
  store.settle('space', [{ ...readNow('last'), conversation_session_id: 'long-0' }])
  expect(store.receipts.settle(listed)).toBe(listed)
})

it('lights a conversation again when the person marks a version unread, until a later answer', async () => {
  const store = new ConversationStatusStore()
  read.mockResolvedValue(answer(1))
  store.watch(a, () => {}); await flush()
  store.settle('space', [reply('one', { state_version: 2, manual_unread: true })])
  expect(isUnread(store)).toBe(true)
  read.mockResolvedValue(answer(2))
  store.refresh(); await flush()
  expect(isUnread(store)).toBe(false)
})

it('asks at once when an answer cannot name what is unread, instead of guessing that a reading ended it', async () => {
  const store = new ConversationStatusStore(), later = deferred<ConversationStatusPage>()
  read.mockResolvedValueOnce(unread(1, null)).mockReturnValueOnce(later.promise)
  store.watch(a, () => {}); await flush()
  store.settle('space', [readNow('one')])
  expect(isUnread(store)).toBe(true)
  await flush()
  expect(read).toHaveBeenCalledTimes(2)
  later.resolve(answer(2)); await flush()
  expect(isUnread(store)).toBe(false)
})

it('believes the later of two answers whichever way they came, and of the same instant what the stream says', async () => {
  const store = new ConversationStatusStore()
  const at = (second: number) => Date.UTC(2026, 11, 22, 0, 0, second), items = (activity: ConversationActivity) => answer(0, { a: activity }).items
  read.mockResolvedValue(answer(5, { a: 'executing' }))
  store.watch(a, () => {}); await flush()
  store.take([a], items('queued'), { asOf: at(4), began: nextOrder(), turn: store.turn })
  expect(store.get(a)?.status?.activity).toBe('executing')
  store.take([a], items('waiting'), { asOf: at(6), began: nextOrder(), turn: store.turn })
  expect(store.get(a)?.status?.activity).toBe('waiting')
  // Asked for before the held one arrived, and read at the same instant: nothing says it is later.
  const began = nextOrder()
  store.take([a], items('merging'), { asOf: at(7), began: nextOrder(), turn: store.turn })
  store.take([a], items('queued'), { asOf: at(7), began, turn: store.turn })
  expect(store.get(a)?.status?.activity).toBe('merging')
  store.take([a], items('queued'), { asOf: at(7), began, turn: store.turn, pushed: true })
  expect(store.get(a)?.status?.activity).toBe('queued')
  // One conversation the answer names without a status has nothing to show.
  store.take([a], [], { asOf: at(8), began: nextOrder(), turn: store.turn })
  expect(store.get(a)?.status).toBeNull()
})

it('asks once more when a page that says only part of it overtook the answer', async () => {
  const store = new ConversationStatusStore(), slow = deferred<ConversationStatusPage>()
  const partial = (second: number) => store.take([a], [], { asOf: Date.UTC(2026, 11, 22, 0, 0, second), began: nextOrder(), turn: null })
  read.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(unread(4, null))
  store.watch(a, () => {}); await flush()
  partial(3)
  // It was read before the page, and holds a reply whose work the page does not list.
  slow.resolve(unread(2, null)); await flush()
  expect(read).toHaveBeenCalledTimes(2)
  expect(isUnread(store)).toBe(true)
  await vi.advanceTimersByTimeAsync(600_000)
  expect(read).toHaveBeenCalledTimes(2)
  // Asked after the page arrived and still older by the server's clock: that is an answer, not a reason to go on asking.
  partial(9); read.mockResolvedValue(unread(5, null))
  store.refresh(); await flush(); await vi.advanceTimersByTimeAsync(600_000)
  expect(read).toHaveBeenCalledTimes(3)
})

it.each([
  ['unread', { unread: true }], ['waiting for the viewer', { needs_you: true }],
])('says when a conversation nobody had read before is %s, and not again when a later answer repeats it', async (_, facts) => {
  const ahead = vi.fn(), store = new ConversationStatusStore({ ahead })
  const says = (second: number, change: object): ConversationStatusPage => ({ as_of: answer(second).as_of, items: [{ space_id: 'space', session_id: 'a', activity: null, needs_you: false, unread: false, ...change }] })
  read.mockResolvedValueOnce(says(1, facts)).mockResolvedValueOnce(says(2, facts)).mockResolvedValueOnce(answer(3)).mockResolvedValueOnce(says(4, facts))
  store.watch(a, () => {}); await flush()
  expect(ahead.mock.calls.map(([keys]) => keys)).toEqual([[a]])
  store.refresh(); await flush()
  expect(ahead).toHaveBeenCalledTimes(1)
  store.refresh(); await flush(); store.refresh(); await flush()
  expect(ahead).toHaveBeenCalledTimes(2)
})

it('says nothing of a first answer that is idle, at work or held back by its own activity', async () => {
  const ahead = vi.fn(), store = new ConversationStatusStore({ ahead })
  read.mockResolvedValue({ as_of: answer(1).as_of, items: [{ space_id: 'space', session_id: 'a', activity: 'executing', needs_you: false, unread: true }] })
  store.watch(a, () => {}); store.watch(conversationKey('space', 'idle'), () => {}); await flush()
  expect(ahead).not.toHaveBeenCalled()
})

it('reads nothing for what a page has just brought, and only that is spared when a change is announced', async () => {
  const store = new ConversationStatusStore(), b = conversationKey('space', 'b')
  read.mockResolvedValue(answer(1))
  store.watch(a, () => {}); store.watch(b, () => {}); await flush()
  read.mockClear()
  store.outdate()
  store.take([a], answer(2, { a: 'executing' }).items, { asOf: Date.UTC(2026, 11, 22, 0, 0, 2), began: nextOrder(), turn: store.turn, pushed: true })
  store.update(); await flush()
  expect(read.mock.calls.map(([keys]) => keys)).toEqual([[b]])
})

it.each(['a row that mounts', 'a confirmed command'])('reads every refused row again, once each, after %s was answered', async cause => {
  const store = new ConversationStatusStore()
  const keys = Array.from({ length: 120 }, (_, i) => conversationKey('space', `s${i}`))
  read.mockResolvedValue(answer(1))
  for (const key of keys) store.watch(key, () => {})
  await flush()
  store.deny()
  read.mockClear()
  await vi.advanceTimersByTimeAsync(600_000)
  // Refused is not retried by itself.
  expect(read).not.toHaveBeenCalled()
  read.mockImplementation(async asked => answer(2, Object.fromEntries(asked.map(key => [key.split(':')[1]!, 'executing']))))
  if (cause === 'a row that mounts') store.watch(a, () => {})
  else store.ask([keys[7]!])
  await flush()
  const batches = read.mock.calls.map(([asked]) => asked)
  expect(batches[0]).toHaveLength(1)
  expect(batches.every(batch => batch.length <= 50)).toBe(true)
  expect(batches.flat()).toHaveLength(new Set(batches.flat()).size)
  for (const key of keys) expect(store.get(key)?.status?.activity, key).toBe('executing')
  await vi.advanceTimersByTimeAsync(600_000)
  expect(read).toHaveBeenCalledTimes(batches.length)
})

it('ends the round at the next refusal, retries a failure with backoff, and shows nothing for a row not answered yet', async () => {
  const store = new ConversationStatusStore()
  const keys = Array.from({ length: 60 }, (_, i) => conversationKey('space', `s${i}`))
  read.mockResolvedValue(answer(1))
  for (const key of keys) store.watch(key, () => {})
  await flush()
  store.deny()
  read.mockReset().mockResolvedValueOnce(answer(2)).mockRejectedValueOnce(new ApiRequestError('refused', 403))
  store.watch(a, () => {})
  await flush(); await vi.advanceTimersByTimeAsync(600_000)
  expect(read).toHaveBeenCalledTimes(2)
  expect([a, ...keys].every(key => store.isRefused(key))).toBe(true)
  read.mockResolvedValueOnce(answer(3)).mockRejectedValueOnce(new ApiRequestError('down', 503)).mockImplementation(async () => answer(4))
  store.ask([a]); await flush()
  expect(read).toHaveBeenCalledTimes(4)
  expect(store.isRefused(a)).toBe(false)
  expect(keys.every(key => store.isRefused(key))).toBe(true)
  await vi.advanceTimersByTimeAsync(STATUS_RETRY_BASE_MS)
  expect(keys.some(key => store.isRefused(key))).toBe(false)
  expect(read).toHaveBeenCalledTimes(6)
})
