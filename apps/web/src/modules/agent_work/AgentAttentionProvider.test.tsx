import { StrictMode } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentAttentionStreamFrame, AgentWorkItem } from '@rainver/protocol'
import { agentAttentionApi, ApiRequestError } from '../../api/client'
import { toast } from 'sonner'
import { AgentAttentionProvider, AttentionInSight, useAttention, useAttentionMembership, useAttentionState, useAttentionViewing } from './AgentAttentionProvider'
import { RECONNECT_BASE_MS, RECONNECT_MAX_MS, reconnectDelay, STREAM_OPEN_MS, STREAM_RETURN_MS, STREAM_SILENCE_MS } from './attentionUpdates'
import { AttentionControls, AttentionBadge } from './AttentionIndicators'
import { useAgentWorkList, useOptionalAgentWorkList, useShownPage } from './useAgentWorkList'
import { useConversationFacts } from './useConversationStatus'
import { AttentionStore, FILTER_REFRESH_MS, LIST_RETRY_MAX_MS, PERSONAL_QUERY, queryKey } from './attentionStore'
import { AttentionDelivery } from './attentionDelivery'
import { shownPage } from './conversationFacts'
import { deferred, page, work, workRun } from './fixtures.test-support'
vi.mock('sonner', () => ({ toast: vi.fn() }))
vi.mock('../../api/client', async original => ({ ...await original<typeof import('../../api/client')>(), agentAttentionApi: { conversationStatuses: vi.fn(async () => ({ as_of: '2026-10-20T12:00:00Z', items: [] })), stream: vi.fn(), snapshot: vi.fn(), list: vi.fn(), setReadState: vi.fn(), recordViews: vi.fn(async () => ({ read_count: 0, read_states: [] })) } }))
let sinks: Array<(frame: AgentAttentionStreamFrame) => void>
const frame = (seq = 1, type: AgentAttentionStreamFrame['type'] = 'attention.snapshot'): AgentAttentionStreamFrame => ({ seq, type, version: `v${seq}`, page: page(), unread_count: 103, notices: [] })
type Displayed = { ids: string[]; ready: boolean; bodies?: Record<string, string>; awaiting?: string[] }
function Probe({ filtered = false, viewing = false, displayed }: { filtered?: boolean; viewing?: boolean; displayed?: Displayed }) {
  useAttentionViewing('space-b', viewing ? 'session-b' : null, displayed && { ready: displayed.ready,
    messages: displayed.ids.map(id => ({ id, content: displayed.bodies?.[id] ?? `body of ${id}`, awaitingAnswer: displayed.awaiting?.includes(id) })) })
  const state = useAttentionState()
  const list = useAgentWorkList(filtered ? { project_id: 'project-b' } : {})
  return <><AttentionControls /><AttentionBadge /><p>{state.freshness}:{state.unread}:{state.needsYou}</p><p>{list.page?.items[0]?.title ?? list.error ?? 'pending'}</p><p data-testid="list-error">{list.error}</p></>
}
const show = (user = 'user', filtered = false) => <MemoryRouter><AgentAttentionProvider userId={user}><Probe filtered={filtered} /></AgentAttentionProvider></MemoryRouter>
const showViewing = () => <MemoryRouter><AgentAttentionProvider userId="user"><Probe viewing displayed={{ ids: ['m1'], ready: true }} /></AgentAttentionProvider></MemoryRouter>
function PaginatedProbe() {
  const list = useAgentWorkList({})
  return <>
    <ul>{list.page?.items.map(item => <li key={item.work_key}>{item.title}:{item.unread ? 'unread' : 'read'}</li>)}</ul>
    <button disabled={list.loading || !list.page?.next_cursor} onClick={() => void list.refresh(list.page!.next_cursor!)}>More works</button>
    <button disabled={list.loading} onClick={() => void list.refresh()}>Refresh works</button>
    <p>{list.loading ? 'Loading works' : 'Works ready'}</p>
  </>
}
const paginatedShow = (open = true) => <MemoryRouter><AgentAttentionProvider userId="user">{open && <PaginatedProbe />}</AgentAttentionProvider></MemoryRouter>
const readWork = () => work({ unread: false, read_states: work().read_states.map(state => ({ ...state, unread: false, state_version: 1, read_at: '2026-10-21T12:00:00Z' })) })
beforeEach(() => {
  vi.clearAllMocks(); sinks = []; localStorage.clear()
  vi.mocked(agentAttentionApi.stream).mockImplementation(async (sink, options) => { sinks.push(sink); await new Promise<void>(resolve => options?.signal?.addEventListener('abort', () => resolve(), { once: true })) })
  vi.mocked(agentAttentionApi.list).mockResolvedValue(page([work({ title: 'Filtered work' })]))
  vi.mocked(agentAttentionApi.snapshot).mockResolvedValue(frame())
  vi.mocked(agentAttentionApi.conversationStatuses).mockResolvedValue({ as_of: '2026-10-20T12:00:00Z', items: [] })
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); Object.defineProperty(navigator,'locks',{configurable:true,value:undefined}) })
describe('Shell AgentAttentionProvider', () => {
  it('updates the list from a confirmed conversation view without waiting for the stream', async () => {
    vi.useFakeTimers()
    const read = { ...work().read_states[0]!, subject: {
      kind: 'message' as const, schema_version: 1 as const, message_id: 'm1', revision: 'message-v1',
    } }
    const source = work({ read_states: [read] })
    const result = deferred<Awaited<ReturnType<typeof agentAttentionApi.recordViews>>>()
    vi.mocked(agentAttentionApi.recordViews).mockReturnValueOnce(result.promise)
    render(<MemoryRouter><AgentAttentionProvider userId="user">
      <Probe viewing displayed={{ ids: ['m1'], ready: true }} />
      <PaginatedProbe />
    </AgentAttentionProvider></MemoryRouter>)
    act(() => sinks[0]!({ ...frame(), page: page([source]) }))
    await act(async () => { await vi.advanceTimersByTimeAsync(300) })
    expect(screen.getByText('Build the report:unread')).toBeVisible()
    await act(async () => result.resolve({ read_count: 1, read_states: [{ ...read, unread: false, state_version: 1 }] }))
    expect(screen.getByText('Build the report:read')).toBeVisible()
    act(() => sinks[0]!({ ...frame(2), page: page([source]) }))
    expect(screen.getByText('Build the report:read')).toBeVisible()
    const newMessage = { ...read, subject: { ...read.subject, revision: 'message-v2' } }
    act(() => sinks[0]!({ ...frame(3), page: page([{ ...source, read_states: [newMessage] }]) }))
    expect(screen.getByText('Build the report:unread')).toBeVisible()
  })
  it('keeps unread badges for other spaces, remaining subjects and undisplayed pages', () => {
    const store = new AttentionStore()
    const read = work().read_states[0]!
    const other = { ...read, subject: { ...read.subject, revision: 'other-revision' } }
    const items = [
      work({ work_key: 'other-space', space_id: 'other-space' }),
      work({ work_key: 'other-subject', read_states: [other] }),
      work({ work_key: 'partial', runs_next_cursor: 'more' }),
      work({ work_key: 'complete' }),
    ]
    store.apply({ ...frame(), page: page(items) })
    store.confirmViews('space-b', [{ ...read, unread: false, state_version: 1 }])
    expect(store.entry(PERSONAL_QUERY).state.page!.items.map(item => item.unread)).toEqual([true, true, true, false])
  })
  it('updates conversation badges from the same receipt while keeping another conversation and pending action', () => {
    const store = new AttentionStore()
    const chat = { ...work().read_states[0]!, conversation_session_id: 'viewed' }
    const another = { ...chat, conversation_session_id: 'other', subject: {
      kind: 'message' as const, schema_version: 1 as const, message_id: 'another', revision: 'second',
    } }
    const proposal = { ...work().read_states[0]!, subject: {
      kind: 'proposal' as const, schema_version: 1 as const, proposal_id: 'proposal', revision: 'pending',
    } }
    const item = work({ read_states: [chat, another, proposal], unread_session_ids: ['other', 'viewed'] })
    const original = { ...frame(), page: page([item]) }
    store.apply(original)
    store.confirmViews(item.space_id, [{ ...chat, unread: false }])
    const current = () => store.entry(PERSONAL_QUERY).state.page!.items[0]!
    expect(current()).toMatchObject({ unread: true, unread_session_ids: ['other'], read_states: [
      expect.objectContaining({ unread: false }), another, proposal,
    ] })
    store.apply({ ...original, seq: 2 })
    expect(current().unread_session_ids).toEqual(['other'])
    const unresolved = work({ read_states: [another], unread_session_ids: ['other'] })
    store.apply({ ...frame(3), page: page([unresolved]), unread_count: 1 })
    store.confirmViews(unresolved.space_id, [{ ...another, unread: false, state_version: another.state_version + 1 }])
    expect(store.state.unread).toBe(0)
    store.apply({ ...frame(3, 'attention.heartbeat'), seq: 4, page: null, unread_count: 1 })
    expect(store.state.unread).toBe(0)
    store.close()
  })
  describe('the personal unread count', () => {
    const chat = (session: string, change: Partial<AgentWorkItem> = {}) => work({ identity: { kind: 'session', source_id: session }, work_key: session, activity: null,
      unread_session_ids: [session], active_session_ids: [], read_states: [{ subject: { kind: 'message', schema_version: 1, message_id: `message-${session}`, revision: 'r' },
        unread: true, manual_unread: false, read_at: null, state_version: 0, conversation_session_id: session }], ...change })
    const status = (session: string, facts: object, second = 1) => vi.mocked(agentAttentionApi.conversationStatuses).mockResolvedValue({ as_of: `2026-10-20T12:00:0${second}Z`,
      items: [{ space_id: 'space-b', session_id: session, activity: null, needs_you: false, unread: false, ...facts }] })

    const later = (items: AgentWorkItem[], second: number) => page(items, { as_of: `2026-10-20T12:00:0${second}Z` })

    it('follows the latest answer about a conversation, for a Task speaking in it too, and not whether a row still shows it', async () => {
      const store = new AttentionStore(), works = [chat('a'), chat('b'), chat('a', { identity: { kind: 'task', source_id: 'task' }, work_key: 'task' })]
      const counted: number[] = []
      store.subscribe(() => { if (store.state.unread !== counted.at(-1)) counted.push(store.state.unread) })
      status('a', { activity: 'executing', unread: true })
      store.apply({ ...frame(), page: page(works), unread_count: 3 })
      const leave = store.statuses.watch('space-b:a', () => {})
      await waitFor(() => expect(store.state.unread).toBe(1))
      status('a', { unread: true }, 2)
      store.statuses.refresh()
      await waitFor(() => expect(store.state.unread).toBe(3))
      status('a', {}, 3)
      store.statuses.refresh()
      await waitFor(() => expect(store.state.unread).toBe(1))
      // The last row goes, and one comes back: neither says anything about the conversation.
      leave()
      await new Promise(resolve => setTimeout(resolve, 20))
      store.statuses.watch('space-b:a', () => {})()
      expect(counted).toEqual([3, 1, 3, 1])
      // A page read before that answer changes nothing, one read after it does.
      store.apply({ ...frame(2, 'attention.invalidation'), page: later(works, 2), unread_count: 3 })
      expect(store.state.unread).toBe(1)
      store.apply({ ...frame(3, 'attention.invalidation'), page: later(works, 4), unread_count: 3 })
      expect(counted).toEqual([3, 1, 3, 1, 3])
      store.close()
    })

    it('takes an accepted send out at once, until an answer the server read after it', async () => {
      const store = new AttentionStore(), works = [chat('a'), chat('b')]
      vi.mocked(agentAttentionApi.conversationStatuses).mockReturnValueOnce(new Promise(() => {}))
      store.apply({ ...frame(), page: page(works), unread_count: 7 })
      store.activity.begin({ kind: 'sending', spaceId: 'space-b', sessionId: 'a' }).confirm({ runIds: ['run-new'] })
      expect(store.state.unread).toBe(6)
      await waitFor(() => expect(agentAttentionApi.conversationStatuses).toHaveBeenCalledWith(['space-b:a'], expect.anything()))
      // Its look at the server may have begun before the send was accepted.
      store.apply({ ...frame(2, 'attention.invalidation'), page: later(works, 1), unread_count: 7 })
      expect(store.state.unread).toBe(6)
      // The next one began after this one was sent: the reply it calls unread is new.
      store.apply({ ...frame(3, 'attention.invalidation'), page: later(works, 2), unread_count: 7 })
      expect(store.state.unread).toBe(7)
      store.close()
    })

    it('takes out a conversation nothing shows only when the server confirms its reading', () => {
      const store = new AttentionStore()
      store.apply({ ...frame(), page: page([chat('a'), chat('b')]), unread_count: 7 })
      const read = { ...chat('b').read_states[0]!, unread: false, state_version: 1 }
      store.confirmViews('space-b', [read])
      expect(store.state.unread).toBe(6)
      // The same reply in a page from before that reading stays read; another version of it is another reply.
      store.apply({ ...frame(2, 'attention.invalidation'), page: later([chat('a'), chat('b')], 1), unread_count: 7 })
      expect(store.state.unread).toBe(6)
      const again = chat('b', { read_states: [{ ...read, unread: true, state_version: 0, subject: { ...read.subject, revision: 'edited' } }] })
      store.apply({ ...frame(3, 'attention.invalidation'), page: later([chat('a'), again], 2), unread_count: 7 })
      expect(store.state.unread).toBe(7)
      store.close()
    })

    describe('when a status is ahead of it', () => {
      const all = JSON.stringify({ scope: 'all_visible' })
      const ahead = (items: AgentWorkItem[], unread_count: number, version = 'ahead') => ({ ...frame(), version, page: page(items), unread_count })
      /** Both rows known as ended and read, under a frame that says the same. */
      async function idle(items: AgentWorkItem[], unread_count: number) {
        const store = new AttentionStore(), entry = store.entry(all)
        vi.mocked(agentAttentionApi.list).mockReset().mockResolvedValue(page(items))
        vi.mocked(agentAttentionApi.snapshot).mockReset()
        store.apply({ ...frame(), page: page(items), unread_count })
        status('a', {})
        for (const id of ['a', 'b']) store.statuses.watch(`space-b:${id}`, () => {})
        entry.listeners.add(() => {})
        await store.refresh(entry)
        await vi.waitFor(() => expect(store.statuses.get('space-b:a')).toBeDefined())
        vi.mocked(agentAttentionApi.list).mockClear()
        return { store, entry }
      }
      const turn = (store: AttentionStore, second = 2) => { status('a', { unread: true }, second); store.statuses.refresh() }
      const read = (id: string) => chat(id, { unread: false, unread_session_ids: [], read_states: [] })
      const settled = () => new Promise(resolve => setTimeout(resolve, 20))

      it('does not count a Task twice whose next reply is in another conversation, nor a work that is not the viewer’s', async () => {
        const task = chat('c', { identity: { kind: 'task', source_id: 'task' }, work_key: 'task' })
        const { store, entry } = await idle([task], 1)
        const both = { ...task, unread_session_ids: ['a', 'c'] }
        vi.mocked(agentAttentionApi.snapshot).mockResolvedValue(ahead([both], 1))
        vi.mocked(agentAttentionApi.list).mockResolvedValue(page([both]))
        turn(store)
        await vi.waitFor(() => expect(entry.state.page?.items[0]?.unread_session_ids).toEqual(['a', 'c']))
        await settled()
        expect(store.state.unread).toBe(1)
        // A later answer that says the same reads nothing again.
        turn(store, 3)
        await settled()
        expect(agentAttentionApi.snapshot).toHaveBeenCalledTimes(1)
        expect(agentAttentionApi.list).toHaveBeenCalledTimes(1)
        store.close()
      })

      it('follows a directory read already under way with one more, at once', async () => {
        const { store, entry } = await idle([read('a')], 0)
        vi.mocked(agentAttentionApi.snapshot).mockResolvedValue(ahead([chat('a')], 1))
        const old = deferred<Awaited<ReturnType<typeof agentAttentionApi.list>>>()
        vi.mocked(agentAttentionApi.list).mockReturnValueOnce(old.promise).mockResolvedValue(page([chat('a')]))
        void store.refresh(entry)
        turn(store)
        await vi.waitFor(() => expect(store.state.unread).toBe(1))
        old.resolve(page([read('a')]))
        await vi.waitFor(() => expect(entry.state.page?.items[0]?.unread).toBe(true))
        expect(agentAttentionApi.list).toHaveBeenCalledTimes(2)
        store.close()
      })

      it('lets a frame that arrives during the read win over it', async () => {
        const { store } = await idle([read('a')], 0)
        const late = deferred<AgentAttentionStreamFrame>()
        vi.mocked(agentAttentionApi.snapshot).mockReturnValueOnce(late.promise)
        turn(store)
        await vi.waitFor(() => expect(agentAttentionApi.snapshot).toHaveBeenCalledTimes(1))
        store.apply({ ...frame(2, 'attention.invalidation'), page: later([chat('a'), chat('c')], 3), unread_count: 2 })
        late.resolve(ahead([chat('a')], 1))
        await settled()
        expect(store.state.unread).toBe(2)
        store.close()
      })

      it('is not undone by a heartbeat already on its way, and asks once more when the stream keeps differing', async () => {
        const { store } = await idle([read('a')], 0)
        vi.mocked(agentAttentionApi.snapshot).mockResolvedValueOnce(ahead([chat('a')], 1)).mockResolvedValue(ahead([read('a')], 0, 'v1'))
        const heartbeat = (seq: number) => store.apply({ ...frame(seq, 'attention.heartbeat'), version: 'v1', page: null, unread_count: 0 })
        turn(store)
        await vi.waitFor(() => expect(store.state.unread).toBe(1))
        heartbeat(2)
        expect(store.state.unread).toBe(1)
        heartbeat(3)
        await vi.waitFor(() => expect(store.state.unread).toBe(0))
        heartbeat(4); heartbeat(5); heartbeat(6)
        await settled()
        expect(agentAttentionApi.snapshot).toHaveBeenCalledTimes(2)
        store.close()
      })
    })

    it('counts a receipt once: in the counted window, past it, and with a frame that precedes it', async () => {
      const store = new AttentionStore(), read = (item: AgentWorkItem) => store.confirmViews('space-b', [{ ...item.read_states[0]!, unread: false, state_version: 1 }])
      store.apply({ ...frame(), page: page([chat('a')], { next_cursor: 'more' }), unread_count: 4 })
      read(chat('a'))
      expect(store.state.unread).toBe(3)
      // Only the total moved: the window, and the receipt in it, stand.
      store.apply({ ...frame(2, 'attention.invalidation'), page: null, unread_count: 9 })
      expect(store.state.unread).toBe(8)
      // Read in the very state that total is of.
      vi.mocked(agentAttentionApi.list).mockResolvedValue(page([chat('later'), chat('busy', { activity: 'executing', active_session_ids: ['busy'] })], { version: 'v2', unread_count: 9 }))
      await store.refresh(store.entry(PERSONAL_QUERY), 'more')
      read(chat('later'))
      expect(store.state.unread).toBe(7)
      // It was never counted, so reading it takes nothing away.
      read(chat('busy'))
      expect(store.state.unread).toBe(7)
      expect(agentAttentionApi.snapshot).not.toHaveBeenCalled()
      // Made before those readings: whether its total still has them only the server's next count tells.
      vi.mocked(agentAttentionApi.snapshot).mockResolvedValue({ ...frame(), version: 'v4', page: page([chat('a', { unread: false, unread_session_ids: [], read_states: [] })], { next_cursor: 'more' }), unread_count: 6 })
      store.apply({ ...frame(3, 'attention.invalidation'), page: page([chat('a')], { next_cursor: 'more' }), unread_count: 9 })
      expect(store.state.unread).toBe(7)
      await vi.waitFor(() => expect(store.state.unread).toBe(6))
      expect(agentAttentionApi.snapshot).toHaveBeenCalledTimes(1)
      store.close()
    })
  })
  it('applies a receipt to the first filtered page even if the page was already in flight', async () => {
    const store = new AttentionStore()
    const read = { ...work().read_states[0]!, conversation_session_id: 'chat' }
    const item = work({ read_states: [read], unread_session_ids: ['chat'] })
    const pending = deferred<Awaited<ReturnType<typeof agentAttentionApi.list>>>()
    vi.mocked(agentAttentionApi.list).mockReturnValueOnce(pending.promise)
    const entry = store.entry(JSON.stringify({ project_id: item.project_id }))
    const loading = store.refresh(entry)
    store.confirmViews(item.space_id, [{ ...read, unread: false, state_version: 1 }])
    pending.resolve(page([item]))
    await loading
    expect(entry.state.page?.items[0]).toMatchObject({ unread: false, unread_session_ids: [] })
    store.close()
  })
  it.each([false, true])('records an already displayed conversation across provider initialization (StrictMode=%s)', async strict => {
    vi.useFakeTimers()
    const content = showViewing()
    const view = render(strict ? <StrictMode>{content}</StrictMode> : content)
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(agentAttentionApi.recordViews).toHaveBeenCalledWith({ space_id: 'space-b', session_id: 'session-b', message_ids: ['m1'] }, expect.objectContaining({ signal: expect.any(AbortSignal) }))
    view.unmount()
  })
  it('reports the newest displayed messages beyond the request batch limit', async () => {
    vi.useFakeTimers()
    const ids = Array.from({ length: 205 }, (_, i) => `m${i}`)
    const view = render(<MemoryRouter><AgentAttentionProvider userId="user"><Probe viewing displayed={{ ids, ready: true }} /></AgentAttentionProvider></MemoryRouter>)
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(vi.mocked(agentAttentionApi.recordViews).mock.calls.flatMap(([body]) => body.message_ids)).toEqual(ids)
    expect(vi.mocked(agentAttentionApi.recordViews).mock.calls.every(([body]) => body.message_ids.length <= 200)).toBe(true)
    view.unmount()
  })
  it('reports the messages a visible conversation surface displayed, once per set and again when the tab returns', async () => {
    vi.useFakeTimers()
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    const view = (displayed?: Displayed) => <MemoryRouter><AgentAttentionProvider userId="user"><Probe viewing displayed={displayed} /></AgentAttentionProvider></MemoryRouter>
    const { rerender, unmount } = render(view({ ids: ['m1', 'm2'], ready: false }))
    rerender(view({ ids: ['m1', 'm2'], ready: true }))
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(agentAttentionApi.recordViews).not.toHaveBeenCalled()
    visibility.mockReturnValue('visible')
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(agentAttentionApi.recordViews).toHaveBeenCalledTimes(1)
    expect(agentAttentionApi.recordViews).toHaveBeenCalledWith({ space_id: 'space-b', session_id: 'session-b', message_ids: ['m1', 'm2'] }, expect.objectContaining({ signal: expect.any(AbortSignal) }))
    rerender(view({ ids: ['m1', 'm2'], ready: true }))
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(agentAttentionApi.recordViews).toHaveBeenCalledTimes(1)
    rerender(view({ ids: ['m1', 'm2', 'm3'], ready: true }))
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(agentAttentionApi.recordViews).toHaveBeenLastCalledWith({ space_id: 'space-b', session_id: 'session-b', message_ids: ['m3'] }, expect.objectContaining({ signal: expect.any(AbortSignal) }))
    visibility.mockReturnValue('hidden')
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    visibility.mockReturnValue('visible')
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(agentAttentionApi.recordViews).toHaveBeenCalledTimes(3)
    expect(agentAttentionApi.recordViews).toHaveBeenLastCalledWith({ space_id: 'space-b', session_id: 'session-b', message_ids: ['m1', 'm2', 'm3'] }, expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(agentAttentionApi.setReadState).not.toHaveBeenCalled()
    unmount()
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(agentAttentionApi.recordViews).toHaveBeenCalledTimes(3)
  })
  it('reports nothing for a conversation kept out of sight, and everything it shows once it is back', async () => {
    vi.useFakeTimers()
    const view = (inSight: boolean, ids: string[]) => <MemoryRouter><AgentAttentionProvider userId="user"><AttentionInSight value={inSight}><Probe viewing displayed={{ ids, ready: true }} /></AttentionInSight></AgentAttentionProvider></MemoryRouter>
    const { rerender } = render(view(true, ['m1'])), sent = () => vi.mocked(agentAttentionApi.recordViews).mock.calls.map(([body]) => body.message_ids)
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    rerender(view(false, ['m1']))
    rerender(view(false, ['m1', 'm2']))
    act(() => { window.dispatchEvent(new Event('blur')); window.dispatchEvent(new Event('focus')); sinks[0]!(frame()) })
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(sent()).toEqual([['m1']])
    rerender(view(true, ['m1', 'm2']))
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(sent()).toEqual([['m1'], ['m1', 'm2']])
  })
  it('waits for window focus while the tab stays visible, then reports without reopening', async () => {
    vi.useFakeTimers()
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    const focus = vi.spyOn(document, 'hasFocus')
    render(showViewing())
    focus.mockReturnValue(false)
    act(() => { window.dispatchEvent(new Event('blur')) })
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(agentAttentionApi.recordViews).not.toHaveBeenCalled()
    focus.mockReturnValue(true)
    act(() => { window.dispatchEvent(new Event('focus')) })
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(agentAttentionApi.recordViews).toHaveBeenCalledTimes(1)
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(agentAttentionApi.recordViews).toHaveBeenCalledTimes(1)
  })
  it('reports a reply updated in place again, and never re-reports an unchanged body', async () => {
    vi.useFakeTimers()
    const view = (displayed: Displayed) => <MemoryRouter><AgentAttentionProvider userId="user"><Probe viewing displayed={displayed} /></AgentAttentionProvider></MemoryRouter>
    const viewed = (id: string) => [{ space_id: 'space-b', session_id: 'session-b', message_ids: [id] }, expect.objectContaining({ signal: expect.any(AbortSignal) })]
    // A Room waiting for approval shows a placeholder reply under the final reply's id.
    const { rerender, unmount } = render(view({ ids: ['m1', 'reply'], ready: true, bodies: { reply: 'Waiting for approval' }, awaiting: ['reply'] }))
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(agentAttentionApi.recordViews).toHaveBeenCalledTimes(1)
    // Rerendering the same bodies is not a new view: a manual unread on them holds.
    rerender(view({ ids: ['m1', 'reply'], ready: true, bodies: { reply: 'Waiting for approval' }, awaiting: ['reply'] }))
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(agentAttentionApi.recordViews).toHaveBeenCalledTimes(1)
    // The question is closed in place: the server's revision changed, so this is a new view.
    rerender(view({ ids: ['m1', 'reply'], ready: true, bodies: { reply: 'Waiting for approval' } }))
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(agentAttentionApi.recordViews).toHaveBeenCalledTimes(2)
    expect(agentAttentionApi.recordViews).toHaveBeenLastCalledWith(...viewed('reply'))
    // The resumed turn writes the final body in place under the same id.
    rerender(view({ ids: ['m1', 'reply'], ready: true, bodies: { reply: 'Final answer' } }))
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(agentAttentionApi.recordViews).toHaveBeenCalledTimes(3)
    expect(agentAttentionApi.recordViews).toHaveBeenLastCalledWith(...viewed('reply'))
    rerender(view({ ids: ['m1', 'reply'], ready: true, bodies: { reply: 'Final answer' } }))
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(agentAttentionApi.recordViews).toHaveBeenCalledTimes(3)
    expect(agentAttentionApi.setReadState).not.toHaveBeenCalled()
    unmount()
  })
  it('shares the personal window and full badge counts without a second list reader', async () => {
    render(show())
    act(() => sinks[0]!(frame()))
    expect(await screen.findByText('Build the report')).toBeVisible()
    expect(screen.getByRole('status', { name: /103 unread/ })).toBeVisible()
    expect(agentAttentionApi.list).not.toHaveBeenCalled()
  })
  it('keeps filtered collection generations independent from the global personal alerts', async () => {
    render(show('user', true))
    expect(await screen.findByText('Filtered work')).toBeVisible()
    await act(async () => sinks[0]!(frame()))
    const next = { ...frame(2, 'attention.invalidation'), notices: [{ key: 'new-result', kind: 'finished' as const, work_key: 'another-project' }] }
    await act(async () => sinks[0]!(next))
    expect(toast).toHaveBeenCalledWith('An Agent has new results', expect.any(Object))
    expect(screen.getByText('Filtered work')).toBeVisible()
    expect(agentAttentionApi.list).toHaveBeenCalledWith(expect.objectContaining({ project_id: 'project-b' }), expect.any(Object))
  })
  it('silently baselines snapshots/resync and deduplicates new revision alerts', async () => {
    render(show())
    const notice = { key: 'result-revision', kind: 'failed' as const, work_key: 'other' }
    act(() => sinks[0]!({ ...frame(), notices: [notice] }))
    expect(toast).not.toHaveBeenCalled()
    act(() => sinks[0]!({ ...frame(2, 'attention.invalidation'), notices: [{ ...notice, key: 'viewed', work_key: 'opaque-b' }, notice] }))
    act(() => sinks[0]!({ ...frame(2, 'attention.invalidation'), notices: [notice] }))
    act(() => sinks[0]!({ ...frame(3, 'attention.invalidation'), notices: [notice] }))
    expect(toast).toHaveBeenCalledTimes(2)
    expect(agentAttentionApi.setReadState).not.toHaveBeenCalled()
  })
  it('alerts for a scoped conversation that is open outside the workbench', () => {
    render(<MemoryRouter><AgentAttentionProvider userId="user"><Probe viewing /></AgentAttentionProvider></MemoryRouter>)
    act(() => sinks[0]!(frame()))
    act(() => sinks[0]!({ ...frame(2, 'attention.invalidation'), notices: [{ key: 'visible-session', kind: 'answer', work_key: 'not-the-workbench-key' }] }))
    expect(toast).toHaveBeenCalledOnce()
  })
  it('clears content and counters after denied access', async () => {
    render(show()); act(() => sinks[0]!(frame()))
    act(() => sinks[0]!({ ...frame(2, 'attention.denied'), page: null, unread_count: 0 }))
    expect(screen.getByText('denied:0:0')).toBeVisible()
    expect(screen.queryByText('Build the report')).not.toBeInTheDocument()
  })
  it('ignores a prior account callback after logout or account replacement', async () => {
    const view = render(show()); const old = sinks[0]!
    act(() => old(frame()))
    view.rerender(show('other'))
    act(() => old({ ...frame(2), unread_count: 999 }))
    expect(screen.queryByText('Build the report')).not.toBeInTheDocument()
    act(() => sinks[1]!({ ...frame(), unread_count: 7 }))
    expect(screen.getByText('live:7:0')).toBeVisible()
  })
  it('falls back to a reauthorized silent snapshot after network failure and reports degraded freshness', async () => {
    vi.mocked(agentAttentionApi.stream).mockRejectedValueOnce(new TypeError('network'))
    const snapshot = deferred<AgentAttentionStreamFrame>()
    vi.mocked(agentAttentionApi.snapshot).mockReturnValueOnce(snapshot.promise)
    const view = render(show())
    expect(await screen.findByText('stale:0:0')).toBeVisible()
    expect(screen.getByTestId('list-error')).toBeEmptyDOMElement()
    await act(async () => snapshot.resolve(frame()))
    expect(await screen.findByText('snapshot:103:0')).toBeVisible()
    expect(screen.getByTestId('list-error')).toBeEmptyDOMElement()
    expect(screen.getByText('Build the report')).toBeVisible()
    expect(toast).not.toHaveBeenCalled()
    view.unmount()
  })
  it('reports a failed list read when the snapshot also fails', async () => {
    vi.mocked(agentAttentionApi.stream).mockRejectedValueOnce(new Error('stream failed'))
    vi.mocked(agentAttentionApi.snapshot).mockRejectedValueOnce(new Error('snapshot failed'))
    render(show())
    await waitFor(() => expect(screen.getByTestId('list-error')).toHaveTextContent('failed'))
  })
  it('rejects sequence gaps and ignores filtered late responses after account disposal', async () => {
    const store = new AttentionStore(); store.apply(frame())
    expect(store.apply(frame(3, 'attention.invalidation'))).toBe(false)
    expect(store.state.seq).toBe(1)
    const request = deferred<ReturnType<typeof page>>()
    vi.mocked(agentAttentionApi.list).mockReturnValue(request.promise)
    const entry = store.entry(JSON.stringify({ scope: 'all_visible' }))
    const read = store.refresh(entry); store.close(); request.resolve(page()); await read
    expect(entry.state.page).toBeNull()
  })
  it.each(['revision', 'attempt'] as const)('keeps a new source %s unread when an older read response arrives', change => {
    const store = new AttentionStore()
    const earlier = work().read_states[0]!
    const latest = { ...earlier, subject: { ...earlier.subject, ...(change === 'attempt' ? { attempt_id: 'attempt-next' } : { revision: 'rev-next' }) } }
    store.apply({ ...frame(), page: page([work({ read_states: [latest] })]) })
    store.update('opaque-b', { ...earlier, unread: false, state_version: 1 })
    const item = store.entry(PERSONAL_QUERY).state.page!.items[0]!
    expect(item.read_states).toEqual([latest])
    expect(item.unread).toBe(true)
    store.close()
  })
  it('keeps a newer manual-unread decision when an older response for the same revision arrives', () => {
    const store = new AttentionStore()
    const earlier = work().read_states[0]!
    const latest = { ...earlier, manual_unread: true, state_version: 2 }
    store.apply({ ...frame(), page: page([work({ read_states: [latest] })]) })
    store.update('opaque-b', { ...earlier, unread: false, state_version: 1 })
    const item = store.entry(PERSONAL_QUERY).state.page!.items[0]!
    expect(item.read_states).toEqual([latest])
    expect(item.unread).toBe(true)
    // A matching revision's newer decision still reconciles normally.
    store.update('opaque-b', { ...latest, unread: false, manual_unread: false, state_version: 3 })
    expect(store.entry(PERSONAL_QUERY).state.page!.items[0]!.unread).toBe(false)
    store.close()
  })
  it('keeps a stream-projected read cursor over a delayed manual unread at the same stored version', () => {
    const store = new AttentionStore()
    const latest = { ...work().read_states[0]!, unread: false, manual_unread: false, state_version: 2 }
    store.apply({ ...frame(), page: page([work({ read_states: [latest], unread: false })]) })
    store.update('opaque-b', { ...latest, unread: true, manual_unread: true })
    expect(store.entry(PERSONAL_QUERY).state.page!.items[0]).toMatchObject({ read_states: [latest], unread: false })
    store.close()
  })
  it('requires explicit gestures for sound and desktop delivery, and denial leaves the list usable', async () => {
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: vi.fn(async (_name, _options, callback) => callback()) } })
    class Channel { postMessage() {} close() {} onmessage = null }
    vi.stubGlobal('BroadcastChannel', Channel)
    const requested = vi.fn().mockResolvedValueOnce('denied').mockResolvedValueOnce('granted')
    const delivered = vi.fn()
    class DesktopNotification { static permission = 'granted'; static requestPermission = requested; constructor(title: string) { delivered(title) }; close() {} }
    const sounded = vi.fn(), resumed = vi.fn().mockResolvedValue(undefined)
    class Audio { state = 'running'; currentTime = 0; destination = {}; resume = resumed; close = vi.fn().mockResolvedValue(undefined)
      createOscillator = () => ({ connect: vi.fn(), disconnect: vi.fn(), start: sounded, stop: vi.fn(), onended: null }); createGain = () => ({ gain: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() }) }
    vi.stubGlobal('Notification', DesktopNotification); vi.stubGlobal('AudioContext', Audio)
    const view = render(show())
    await waitFor(() => expect(screen.getByLabelText('Enable sound')).toBeEnabled())
    expect(resumed).not.toHaveBeenCalled(); expect(requested).not.toHaveBeenCalled()
    act(() => sinks[0]!(frame()))
    fireEvent.click(screen.getByLabelText('Enable desktop alerts'))
    await waitFor(() => expect(requested).toHaveBeenCalledOnce())
    expect(screen.getByText('Build the report')).toBeVisible(); expect(screen.getByLabelText('Enable desktop alerts')).not.toBeChecked()
    expect(await screen.findByText('Alert delivery unavailable or permission refused')).toBeVisible()
    fireEvent.click(screen.getByLabelText('Enable desktop alerts')); fireEvent.click(screen.getByLabelText('Enable sound'))
    await waitFor(() => expect(screen.getByLabelText('Enable desktop alerts')).toBeChecked())
    expect(screen.queryByText('Alert delivery unavailable or permission refused')).not.toBeInTheDocument()
    act(() => sinks[0]!({ ...frame(2, 'attention.invalidation'), notices: [{ key: 'enabled', work_key: 'another-work', kind: 'finished' }] }))
    expect(delivered).toHaveBeenCalledOnce(); expect(sounded).toHaveBeenCalledOnce()
    view.unmount(); Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined })
  })
  it('hands the enabled sound and desktop choice to the next delivery tab', async () => {
    const queue: Array<{ signal?: AbortSignal; callback: () => Promise<void>; resolve: () => void }> = []
    const next = () => { const head = queue[0]; if (!head) return; if (head.signal?.aborted) { queue.shift(); head.resolve(); next(); return }
      void head.callback().then(() => { queue.shift(); head.resolve(); next() }) }
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: (_name: string, options: { signal?: AbortSignal }, callback: () => Promise<void>) =>
      new Promise<void>(resolve => { queue.push({ signal: options.signal, callback, resolve }); if (queue.length === 1) next() }) } })
    class Channel {
      static all = new Set<Channel>(); onmessage: ((event: { data: unknown }) => void) | null = null
      constructor(public name: string) { Channel.all.add(this) }
      postMessage(data: unknown) { for (const peer of Channel.all) if (peer !== this && peer.name === this.name) peer.onmessage?.({ data }) }
      close() { Channel.all.delete(this) }
    }
    vi.stubGlobal('BroadcastChannel', Channel)
    const delivered = vi.fn(), sounded = vi.fn()
    class DesktopNotification { static permission = 'granted'; static requestPermission = vi.fn().mockResolvedValue('granted'); constructor(title: string) { delivered(title) }; close() {} }
    class Audio { state = 'suspended'; currentTime = 0; destination = {}; resume = vi.fn(async () => { this.state = 'running' }); close = vi.fn().mockResolvedValue(undefined)
      createOscillator = () => ({ connect: vi.fn(), disconnect: vi.fn(), start: sounded, stop: vi.fn(), onended: null }); createGain = () => ({ gain: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() }) }
    vi.stubGlobal('Notification', DesktopNotification); vi.stubGlobal('AudioContext', Audio)
    const first = render(show()); const second = render(show())
    const sender = within(first.container), heir = within(second.container)
    await waitFor(() => expect(sender.getByLabelText('Enable sound')).toBeEnabled())
    expect(heir.getByLabelText('Enable sound')).toBeDisabled()
    fireEvent.click(sender.getByLabelText('Enable desktop alerts')); fireEvent.click(sender.getByLabelText('Enable sound'))
    // The choice is shared live with the other tab, which only displays it.
    await waitFor(() => expect(heir.getByLabelText('Enable sound')).toBeChecked())
    expect(heir.getByLabelText('Enable desktop alerts')).toBeChecked()
    first.unmount()
    await waitFor(() => expect(heir.getByLabelText('Enable sound')).toBeEnabled())
    expect(heir.getByLabelText('Enable desktop alerts')).toBeChecked()
    expect(heir.getByText('Sound resumes after your next click or key press in this tab.')).toBeVisible()
    act(() => sinks[1]!(frame()))
    act(() => sinks[1]!({ ...frame(2, 'attention.invalidation'), notices: [{ key: 'after-handoff', work_key: 'another-work', kind: 'finished' }] }))
    expect(delivered).toHaveBeenCalledOnce(); expect(sounded).not.toHaveBeenCalled()
    fireEvent.keyDown(document.body, { key: 'a' })
    await waitFor(() => expect(heir.queryByText(/next click or key press/)).not.toBeInTheDocument())
    act(() => sinks[1]!({ ...frame(3, 'attention.invalidation'), notices: [{ key: 'after-gesture', work_key: 'another-work', kind: 'finished' }] }))
    expect(delivered).toHaveBeenCalledTimes(2); expect(sounded).toHaveBeenCalledOnce()
    second.unmount()
  })
  it('keeps alert-delivery problems out of data freshness, so a live stream survives a return to the tab', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: vi.fn(async (_name, _options, callback) => callback()) } })
    class Channel { postMessage() {} close() {} onmessage = null }
    vi.stubGlobal('BroadcastChannel', Channel)
    vi.stubGlobal('Notification', class { static permission = 'default'; static requestPermission = vi.fn().mockResolvedValue('denied') })
    render(show())
    act(() => sinks[0]!(frame()))
    await waitFor(() => expect(screen.getByLabelText('Enable desktop alerts')).toBeEnabled())
    fireEvent.click(screen.getByLabelText('Enable desktop alerts'))
    expect(await screen.findByText('Alert delivery unavailable or permission refused')).toBeVisible()
    expect(screen.getByText('live:103:0')).toBeVisible()
    act(() => sinks[0]!({ ...frame(2, 'attention.invalidation'), page: null }))
    expect(screen.getByText('Alert delivery unavailable or permission refused')).toBeVisible()
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    expect(agentAttentionApi.stream).toHaveBeenCalledTimes(1)
  })
  it('backs off failed reconnects exponentially with jitter and resets after a live frame', async () => {
    expect(reconnectDelay(0, () => 0)).toBe(RECONNECT_BASE_MS / 2)
    expect(reconnectDelay(20, () => 1)).toBe(RECONNECT_MAX_MS)
    vi.useFakeTimers(); vi.spyOn(Math, 'random').mockReturnValue(1)
    const stream = vi.mocked(agentAttentionApi.stream)
    stream.mockRejectedValueOnce(new TypeError('network')).mockRejectedValueOnce(new TypeError('network'))
      .mockImplementationOnce(async sink => { sink(frame()); throw new TypeError('network') })
    render(show())
    const after = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }
    await after(0); expect(stream).toHaveBeenCalledTimes(1)
    await after(RECONNECT_BASE_MS - 1); expect(stream).toHaveBeenCalledTimes(1)
    await after(1); expect(stream).toHaveBeenCalledTimes(2)
    await after(RECONNECT_BASE_MS * 2 - 1); expect(stream).toHaveBeenCalledTimes(2)
    await after(1); expect(stream).toHaveBeenCalledTimes(3)
    // That connection delivered a live frame before failing: the delay starts over.
    await after(RECONNECT_BASE_MS); expect(stream).toHaveBeenCalledTimes(4)
  })
  it('replaces a stream that stays open but says nothing, and shows the recovered state at once', async () => {
    vi.useFakeTimers(); vi.spyOn(Math, 'random').mockReturnValue(1)
    const after = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
    render(show())
    act(() => sinks[0]!(frame()))
    // Heartbeats keep it, for as long as they come.
    for (let seq = 2; seq < 20; seq++) { await after(STREAM_SILENCE_MS - 1); act(() => sinks[0]!({ ...frame(seq, 'attention.heartbeat'), page: null })) }
    expect(agentAttentionApi.stream).toHaveBeenCalledOnce()
    expect(screen.getByText('live:103:0')).toBeVisible()
    vi.mocked(agentAttentionApi.snapshot).mockResolvedValue({ ...frame(), version: 'missed', unread_count: 7 })
    await after(STREAM_SILENCE_MS)
    expect(screen.getByText('snapshot:7:0')).toBeVisible()
    // The dead stream is closed and cannot speak again.
    expect(vi.mocked(agentAttentionApi.stream).mock.calls[0]![1]!.signal!.aborted).toBe(true)
    act(() => sinks[0]!({ ...frame(20), unread_count: 55 }))
    expect(screen.getByText('snapshot:7:0')).toBeVisible()
    await after(RECONNECT_BASE_MS)
    act(() => sinks[1]!({ ...frame(1), unread_count: 8 }))
    expect(screen.getByText('live:8:0')).toBeVisible()
  })
  it('gives a cold first frame longer, then recovers too', async () => {
    vi.useFakeTimers()
    render(show())
    await act(async () => { await vi.advanceTimersByTimeAsync(STREAM_OPEN_MS - 1) })
    expect(agentAttentionApi.snapshot).not.toHaveBeenCalled()
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(agentAttentionApi.snapshot).toHaveBeenCalledOnce()
  })
  it('on return to the tab replaces a stream that stopped meanwhile, and keeps one that did not', async () => {
    vi.useFakeTimers()
    render(show())
    act(() => sinks[0]!(frame()))
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    expect(agentAttentionApi.stream).toHaveBeenCalledOnce()
    await act(async () => { await vi.advanceTimersByTimeAsync(STREAM_RETURN_MS + 1) })
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    expect(agentAttentionApi.stream).toHaveBeenCalledTimes(2)
  })
  it('defaults optional delivery off and clearly disables it when coordination is unavailable', () => {
    render(show())
    expect(screen.getByLabelText('Enable sound')).not.toBeChecked()
    expect(screen.getByLabelText('Enable desktop alerts')).not.toBeChecked()
    expect(screen.getByLabelText('Enable sound')).toBeDisabled()
    expect(screen.getByText(/Tab coordination unavailable/)).toBeVisible()
  })
  it('shares a pending filter read without queuing another on subscription', async () => {
    vi.useFakeTimers()
    await act(async () => {
      render(<MemoryRouter><AgentAttentionProvider userId="user"><Probe filtered /><Probe filtered /></AgentAttentionProvider></MemoryRouter>)
    })
    expect(screen.getAllByText('Filtered work')).toHaveLength(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(6000) })
    expect(agentAttentionApi.list).toHaveBeenCalledOnce()
  })

  it('keeps filtered invalidation subscriptions alive after StrictMode effect replay', async () => {
    render(<StrictMode>{show('user', true)}</StrictMode>)
    expect(await screen.findByText('Filtered work')).toBeVisible()
    const before = vi.mocked(agentAttentionApi.list).mock.calls.length
    act(() => sinks[sinks.length - 1]!(frame()))
    await waitFor(() => expect(vi.mocked(agentAttentionApi.list).mock.calls.length).toBeGreaterThan(before))
    expect(screen.getByText('Filtered work')).toBeVisible()
  })

  it('reauthorizes mounted filters on a reconnect snapshot even when business revisions are unchanged', async () => {
    render(show('user', true))
    expect(await screen.findByText('Filtered work')).toBeVisible()
    await act(async () => sinks[0]!(frame()))
    act(() => window.dispatchEvent(new Event('offline')))
    expect(screen.getByTestId('list-error')).toHaveTextContent('offline')
    const before = vi.mocked(agentAttentionApi.list).mock.calls.filter(([query]) => query?.project_id === 'project-b').length
    act(() => window.dispatchEvent(new Event('online')))
    await act(async () => sinks[sinks.length - 1]!(frame()))
    await waitFor(() => expect(screen.getByTestId('list-error')).toBeEmptyDOMElement())
    expect(vi.mocked(agentAttentionApi.list).mock.calls.filter(([query]) => query?.project_id === 'project-b').length).toBeGreaterThan(before)
  })

  it('shows exactly one local toast in a visible follower while the lock holder is in the background', async () => {
    let lockCalls=0
    Object.defineProperty(navigator,'locks',{configurable:true,value:{request:vi.fn(async (_name,_options,callback)=>{
      if (++lockCalls===1) return callback()
      await new Promise(()=>{})
    })}})
    class Channel { postMessage() {} close() {} onmessage=null }
    vi.stubGlobal('BroadcastChannel',Channel)
    const visibility=vi.spyOn(document,'visibilityState','get').mockReturnValue('hidden')
    const background=new AttentionDelivery('user',vi.fn())
    const notice={key:'foreground-follower',kind:'finished' as const,work_key:'unopened-work'}
    expect(background.leader).toBe(true); expect(background.acceptToast(notice)).toBe(false)
    visibility.mockReturnValue('visible')
    const view=render(show())
    expect(await screen.findByText(/Another tab delivers/)).toBeVisible()
    act(()=>sinks[0]!(frame()))
    act(()=>sinks[0]!({...frame(2,'attention.invalidation'),notices:[notice]}))
    act(()=>sinks[0]!({...frame(3,'attention.invalidation'),notices:[notice]}))
    expect(toast).toHaveBeenCalledTimes(1)
    view.unmount(); background.close()
  })
  it('keeps a background arrival pending and displays it once on return without reconnecting a live stream', () => {
    const visibility=vi.spyOn(document,'visibilityState','get').mockReturnValue('hidden')
    render(show()); act(()=>sinks[0]!(frame()))
    act(()=>sinks[0]!({...frame(2,'attention.invalidation'),notices:[{key:'pending-local',kind:'answer',work_key:'unopened-work'}]}))
    expect(toast).not.toHaveBeenCalled()
    visibility.mockReturnValue('visible')
    act(()=>document.dispatchEvent(new Event('visibilitychange')))
    expect(toast).toHaveBeenCalledTimes(1); expect(agentAttentionApi.stream).toHaveBeenCalledTimes(1)
    act(()=>document.dispatchEvent(new Event('visibilitychange')))
    expect(toast).toHaveBeenCalledTimes(1)
  })
  it('disposes pending local notices on account replacement', () => {
    const visibility=vi.spyOn(document,'visibilityState','get').mockReturnValue('hidden')
    const view=render(show()); act(()=>sinks[0]!(frame()))
    act(()=>sinks[0]!({...frame(2,'attention.invalidation'),notices:[{key:'old-account',kind:'failed',work_key:'old-work'}]}))
    view.rerender(show('other')); act(()=>sinks[1]!(frame()))
    visibility.mockReturnValue('visible'); act(()=>document.dispatchEvent(new Event('visibilitychange')))
    expect(toast).not.toHaveBeenCalled()
  })
  it('coalesces filtered invalidations within five seconds and cancels deferred reads on disposal', async () => {
    vi.useFakeTimers()
    const store=new AttentionStore(); const entry=store.entry(JSON.stringify({project_id:'project-b'}))
    entry.listeners.add(vi.fn()); await store.refresh(entry)
    store.apply(frame()) // initial reconciliation can reread mounted filters immediately
    await Promise.resolve(); await Promise.resolve()
    vi.mocked(agentAttentionApi.list).mockClear()
    store.apply({...frame(2,'attention.invalidation'),page:null,counts:{...page().counts,needs_you:4}})
    store.apply({...frame(3,'attention.invalidation'),page:null})
    expect(store.state.needsYou).toBe(4); expect(agentAttentionApi.list).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(FILTER_REFRESH_MS)
    expect(agentAttentionApi.list).toHaveBeenCalledTimes(1)
    store.apply({...frame(4,'attention.invalidation'),page:null}); store.close()
    await vi.advanceTimersByTimeAsync(FILTER_REFRESH_MS)
    expect(agentAttentionApi.list).toHaveBeenCalledTimes(1)
  })

  it('moves rows, headings and number together once a decision is accepted, and an older frame on its way takes nothing back', async () => {
    const at = (second: number, items: AgentWorkItem[], change: object) => page(items, { as_of: `2026-10-20T12:00:0${second}Z`, counts: { needs_you: 0, recently_finished: 0, working: 0, waiting: 0, idle: 0, ...change } })
    const owes = work({ group: 'needs_you', unread: false, read_states: [] }), goes = work({ group: 'working', activity: 'executing', unread: false, read_states: [] })
    const store = new AttentionStore(), shown = () => [store.state.needsYou, store.state.unread, store.entry(PERSONAL_QUERY).state.page?.items[0]?.group, store.entry(PERSONAL_QUERY).state.page?.counts.needs_you]
    store.entry(PERSONAL_QUERY).listeners.add(vi.fn())
    store.apply({ ...frame(), page: at(1, [owes], { needs_you: 1 }), unread_count: 0 })
    expect(shown()).toEqual([1, 0, 'needs_you', 1])
    vi.mocked(agentAttentionApi.snapshot).mockResolvedValue({ ...frame(), version: 'decided', page: at(3, [goes], { working: 1 }), unread_count: 0 })
    store.activity.begin({ kind: 'approving', spaceId: 'space-b', runId: 'run-b' }).confirm()
    await waitFor(() => expect(shown()).toEqual([0, 0, 'working', 0]))
    store.apply({ ...frame(2, 'attention.invalidation'), page: at(2, [work({ group: 'needs_you' })], { needs_you: 1 }), unread_count: 1 })
    expect(shown()).toEqual([0, 0, 'working', 0])
    // The stream's next answer, and a new connection's first one, stand.
    store.apply({ ...frame(3, 'attention.invalidation'), page: at(4, [work()], { recently_finished: 1 }), unread_count: 1 })
    expect(shown()).toEqual([0, 1, 'recently_finished', 0])
    store.begin()
    store.apply({ ...frame(), version: 'again', page: at(2, [owes], { needs_you: 1 }), unread_count: 0 })
    expect(shown()).toEqual([1, 0, 'needs_you', 1])
    store.close()
  })

  it.each([['lasts', 'confirmed'], ['is over', undefined]])('reads what an accepted command changed once, everywhere it is shown, when its hint %s', async (how, phase) => {
    const store = new AttentionStore(), window = store.entry(JSON.stringify({ scope: 'all_visible' })), source = new AbortController()
    window.listeners.add(vi.fn())
    store.apply(frame())
    const { conversationStatuses, list, snapshot } = vi.mocked(agentAttentionApi)
    store.statuses.watch('space-b:session-b', () => {})
    await new Promise(resolve => setTimeout(resolve, 20))
    for (const read of [conversationStatuses, list, snapshot]) read.mockClear()
    window.lastRefresh = 0
    const command = store.activity.begin({ kind: 'stopping', spaceId: 'space-b', runId: 'run-b', lifetimes: [source.signal] })
    if (how === 'is over') source.abort()
    command.confirm(); command.confirm()
    expect(store.activity.getSnapshot()[0]?.phase).toBe(phase)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect([conversationStatuses, list, snapshot].map(read => read.mock.calls.length)).toEqual([1, 1, 1])
    store.close()
  })

  describe('the personal rows, headings and numbers', () => {
    const NONE = { needs_you: 0, recently_finished: 0, working: 0, waiting: 0, idle: 0 }
    const at = (second: number, items: AgentWorkItem[], change: object, more: string | null = null) =>
      page(items, { as_of: `2026-10-20T12:00:0${second}Z`, counts: { ...NONE, ...change }, next_cursor: more })
    const row = (work_key: string, group: AgentWorkItem['group'], change: Partial<AgentWorkItem> = {}) =>
      work({ work_key, group, activity: group === 'working' ? 'executing' : null, unread: false, read_states: [], ...change })
    const owes = row('decision', 'needs_you'), goes = row('decision', 'working')
    const before = at(1, [owes], { needs_you: 1 }), after = at(3, [goes], { working: 1 })
    const answer = (window: ReturnType<typeof page>, version = 'decided', unread_count = 0): AgentAttentionStreamFrame => ({ ...frame(), version, page: window, unread_count })
    /** A frame that has no page, so says nothing of when it was read; by default the first frame's state again. */
    const beat = (store: AttentionStore, seq: number, change: Partial<AgentAttentionStreamFrame> = {}) =>
      store.apply({ ...frame(seq, change.version ? 'attention.invalidation' : 'attention.heartbeat'), version: 'v1', page: null, counts: before.counts, unread_count: 0, ...change })
    const push = (store: AttentionStore, seq: number, window: ReturnType<typeof page>, unread_count = 0) =>
      store.apply({ ...frame(seq, 'attention.invalidation'), page: window, counts: window.counts, unread_count })
    const settled = () => new Promise(resolve => setTimeout(resolve, 20))
    const { list, snapshot } = vi.mocked(agentAttentionApi)
    function open(first = before) {
      const store = new AttentionStore(), personal = store.entry(PERSONAL_QUERY)
      personal.listeners.add(vi.fn())
      list.mockReset(); snapshot.mockReset()
      store.apply({ ...frame(), page: first, counts: first.counts, unread_count: 0 })
      /** Each row, the heading that counts what the person owes, and the navigation number for it. */
      const shown = () => ({ rows: personal.state.page?.items.map(item => `${item.work_key} ${item.group}`), heading: personal.state.page?.counts.needs_you, nav: store.state.needsYou })
      return { store, personal, shown }
    }
    const decided = { rows: ['decision working'], heading: 0, nav: 0 }
    /** The first page of a longer list, read `second`, and the page after it. */
    const top = (second: number, decision: AgentWorkItem, change: object) => at(second, [decision, row('top', 'working')], change, 'more')
    const tail = (second: number, change: object) => at(second, [row('tail', 'waiting')], change)
    const long = { rows: ['decision working', 'top working', 'tail waiting'], heading: 0, nav: 0 }
    const owed = { needs_you: 1, working: 1, waiting: 1 }, started = { working: 2, waiting: 1 }
    async function openLong() {
      const opened = open(top(1, owes, owed))
      list.mockResolvedValueOnce(tail(1, owed))
      await opened.store.refresh(opened.personal, 'more', true)
      expect(opened.shown()).toEqual({ rows: ['decision needs_you', 'top working', 'tail waiting'], heading: 1, nav: 1 })
      expect(snapshot).not.toHaveBeenCalled()
      return opened
    }

    it('keep an accepted decision when the stream only beats, or announces a change without saying when it was read', async () => {
      const { store, shown } = open()
      snapshot.mockResolvedValue(answer(after))
      store.activity.begin({ kind: 'approving', spaceId: 'space-b', runId: 'run-b' }).confirm()
      await waitFor(() => expect(shown()).toEqual(decided))
      beat(store, 2)
      expect(shown()).toEqual(decided)
      expect(snapshot).toHaveBeenCalledTimes(1)
      beat(store, 3, { version: 'v3' })
      expect(shown()).toEqual(decided)
      // Asked once, and the server says the same: that announcement was on its way.
      await settled()
      expect(shown()).toEqual(decided)
      expect(snapshot).toHaveBeenCalledTimes(2)
      store.close()
    })

    it('still follow a change of works past the first page at once, and settle one that could be older by asking', async () => {
      const { store, shown } = open()
      beat(store, 2, { version: 'v2', counts: { ...NONE, needs_you: 4 }, unread_count: 6 })
      expect(shown()).toEqual({ rows: ['decision needs_you'], heading: 4, nav: 4 })
      expect(store.state.unread).toBe(6)
      expect(snapshot).not.toHaveBeenCalled()
      snapshot.mockResolvedValueOnce(answer(at(3, [goes], { needs_you: 3, working: 1 })))
      store.recalibrate()
      await waitFor(() => expect(shown()).toEqual({ rows: ['decision working'], heading: 3, nav: 3 }))
      snapshot.mockResolvedValueOnce(answer(at(5, [goes], { needs_you: 5, working: 1 }), 'v3', 2))
      beat(store, 3, { version: 'v3', counts: { ...NONE, needs_you: 5, working: 1 }, unread_count: 2 })
      expect(shown()).toMatchObject({ heading: 3, nav: 3 })
      await waitFor(() => expect(shown()).toEqual({ rows: ['decision working'], heading: 5, nav: 5 }))
      expect(store.state.unread).toBe(2)
      // In step again, so the next one needs no asking.
      beat(store, 4, { version: 'v4', counts: { ...NONE, needs_you: 6, working: 1 }, unread_count: 2 })
      expect(shown()).toMatchObject({ heading: 6, nav: 6 })
      expect(snapshot).toHaveBeenCalledTimes(2)
      store.close()
    })

    it('ask ever later, not with every beat, while the stream keeps differing or the answer keeps failing', async () => {
      const { store } = open()
      snapshot.mockResolvedValueOnce(answer(after)).mockRejectedValue(new ApiRequestError('busy', 503))
      store.recalibrate()
      await waitFor(() => expect(store.state.needsYou).toBe(0))
      const asked: number[] = []
      for (let seq = 2; seq < 40; seq++) {
        const calls = snapshot.mock.calls.length
        beat(store, seq)
        if (snapshot.mock.calls.length > calls) asked.push(seq - 1)
        await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
      }
      expect(asked).toEqual([2, 4, 8, 16, 32])
      expect(store.state.needsYou).toBe(0)
      store.close()
    })

    it.each([['the count', 'the list'], ['the list', 'the count']])('all follow the newer of the two reads of one refresh when %s answers before %s', async first => {
      const { store, shown } = open()
      const listed = deferred<ReturnType<typeof page>>(), counted = deferred<AgentAttentionStreamFrame>()
      list.mockReturnValueOnce(listed.promise); snapshot.mockReturnValueOnce(counted.promise).mockResolvedValue(answer(at(4, [goes], { working: 1 })))
      store.recalibrate()
      const old = at(2, [owes], { needs_you: 1 })
      if (first === 'the count') { counted.resolve(answer(after)); await waitFor(() => expect(shown()).toEqual(decided)); listed.resolve(old) }
      else { listed.resolve(after); await waitFor(() => expect(shown()).toEqual(decided)); counted.resolve(answer(old, 'v1')) }
      await settled()
      expect(shown()).toEqual(decided)
      expect(store.entry(PERSONAL_QUERY).state).toMatchObject({ loading: false, error: null })
      expect(list).toHaveBeenCalledTimes(1)
      store.close()
    })

    it('take what the stream pushes during both reads by when it was read, not by when it arrived', async () => {
      for (const [second, expected] of [[2, decided], [5, { rows: ['decision recently_finished'], heading: 0, nav: 0 }]] as const) {
        const { store, shown } = open()
        const listed = deferred<ReturnType<typeof page>>(), counted = deferred<AgentAttentionStreamFrame>()
        list.mockReturnValueOnce(listed.promise); snapshot.mockReturnValueOnce(counted.promise)
        store.recalibrate()
        push(store, 2, second === 2 ? at(2, [owes], { needs_you: 1 }) : at(5, [row('decision', 'recently_finished')], { recently_finished: 1 }))
        counted.resolve(answer(after)); await settled()
        listed.resolve(at(4, [goes], { working: 1 })); await settled()
        expect(shown()).toEqual(expected)
        store.close()
      }
    })

    it('ask again when the stream moved the numbers alone during a read, since neither can be called the later', async () => {
      for (const reader of ['count', 'list'] as const) {
        const { store, personal, shown } = open()
        const listed = deferred<ReturnType<typeof page>>(), counted = deferred<AgentAttentionStreamFrame>()
        list.mockReturnValueOnce(listed.promise); snapshot.mockReturnValueOnce(counted.promise)
        if (reader === 'count') store.activity.begin({ kind: 'approving', spaceId: 'space-b', runId: 'run-b' }).confirm()
        else { void store.refresh(personal, undefined, true); snapshot.mockReset().mockReturnValueOnce(counted.promise) }
        beat(store, 2, { version: 'v2', counts: { ...NONE, needs_you: 3 }, unread_count: 4 })
        snapshot.mockResolvedValue(answer(at(6, [goes], { needs_you: 2, working: 1 }), 'v2', 4))
        if (reader === 'count') counted.resolve(answer(after)); else listed.resolve(after)
        if (reader === 'list') { await settled(); expect(shown()).toEqual({ rows: ['decision needs_you'], heading: 3, nav: 3 }); counted.resolve(answer(at(6, [goes], { needs_you: 2, working: 1 }), 'v2', 4)) }
        await waitFor(() => expect(shown()).toEqual({ rows: ['decision working'], heading: 2, nav: 2 }))
        expect(store.state.unread).toBe(4)
        store.close()
      }
    })

    it('ask for the total only when a list tells other numbers, and count its own page meanwhile', async () => {
      const unread = row('reply', 'recently_finished', { unread: true, unread_session_ids: ['chat'], active_session_ids: [], read_states: [{ ...work().read_states[0]!, conversation_session_id: 'chat' }] })
      const { store, personal, shown } = open()
      list.mockResolvedValueOnce(at(2, [owes], { needs_you: 1 }))
      await store.refresh(personal, undefined, true)
      expect(snapshot).not.toHaveBeenCalled()
      const counted = deferred<AgentAttentionStreamFrame>()
      snapshot.mockReturnValueOnce(counted.promise)
      list.mockResolvedValueOnce(at(3, [unread, goes], { recently_finished: 1, working: 1 }))
      await store.refresh(personal, undefined, true)
      expect(shown()).toEqual({ rows: ['reply recently_finished', 'decision working'], heading: 0, nav: 0 })
      expect(store.state.unread).toBe(1)
      counted.resolve(answer(at(4, [unread, goes], { recently_finished: 1, working: 1 }), 'v9', 8))
      await waitFor(() => expect(store.state.unread).toBe(8))
      store.close()
    })

    it('move the first page of a longer list at once and keep the rest, for a push and for a count', async () => {
      const { store, personal, shown } = await openLong()
      vi.useFakeTimers()
      list.mockResolvedValueOnce(top(5, goes, started)).mockResolvedValueOnce(tail(5, started))
      push(store, 2, top(2, goes, started))
      expect(shown()).toEqual(long)
      await vi.advanceTimersByTimeAsync(FILTER_REFRESH_MS)
      expect(shown()).toEqual(long)
      expect(personal.pages).toBe(2)
      snapshot.mockResolvedValueOnce(answer(at(7, [row('new', 'needs_you'), goes], { needs_you: 1, working: 2, waiting: 1 }, 'nearer')))
      store.activity.begin({ kind: 'approving', spaceId: 'space-b', runId: 'run-b' }).confirm()
      await vi.advanceTimersByTimeAsync(0)
      // The work it pushed off the first page is still listed.
      expect(shown()).toEqual({ rows: ['new needs_you', 'decision working', 'top working', 'tail waiting'], heading: 1, nav: 1 })
      store.close()
    })

    it.each(['the count', 'a push'])('lay what %s brings over a longer list whose own pages were read before it', async source => {
      const { store, personal, shown } = await openLong()
      const pages = [deferred<ReturnType<typeof page>>(), deferred<ReturnType<typeof page>>()]
      list.mockReturnValueOnce(pages[0]!.promise).mockReturnValueOnce(pages[1]!.promise)
      if (source === 'the count') { snapshot.mockResolvedValueOnce(answer(top(3, goes, started))); store.recalibrate() }
      else void store.refresh(personal, undefined, true)
      pages[0]!.resolve(top(2, owes, owed))
      await settled()
      if (source === 'a push') push(store, 2, top(3, goes, started))
      expect(store.state.needsYou).toBe(0)
      pages[1]!.resolve(tail(2, owed))
      await waitFor(() => expect(personal.state.loading).toBe(false))
      expect(shown()).toEqual(long)
      store.close()
    })

    it('show what came during a longer read even when that read fails, and ask when only its last page knew of a change', async () => {
      const { store, personal, shown } = await openLong()
      const failing = deferred<ReturnType<typeof page>>()
      list.mockReturnValueOnce(failing.promise)
      void store.refresh(personal, undefined, true)
      push(store, 2, top(3, goes, started))
      failing.reject(new ApiRequestError('busy', 503))
      await waitFor(() => expect(personal.state.error).toBe('failed'))
      expect(shown()).toEqual(long)
      list.mockResolvedValueOnce(top(5, goes, started)).mockResolvedValueOnce(tail(6, { ...started, needs_you: 1 }))
      snapshot.mockResolvedValueOnce(answer(at(7, [row('new', 'needs_you'), goes, row('top', 'working')], { ...started, needs_you: 1 }, 'more')))
      await store.refresh(personal, undefined, true)
      await waitFor(() => expect(shown()).toEqual({ rows: ['new needs_you', ...long.rows], heading: 1, nav: 1 }))
      store.close()
    })

    it.each([['the next page', 1], ['every page', 2]])('show what came while %s was read when another read took its place and failed', async (_, pages) => {
      for (const [news, told] of [
        [(store: AttentionStore) => push(store, 2, top(3, goes, started)), long],
        [(store: AttentionStore) => beat(store, 2, { version: 'v2', counts: { ...NONE, ...owed, needs_you: 4 } }), { rows: ['decision needs_you', 'top working', 'tail waiting'], heading: 4, nav: 4 }],
      ] as const) {
        const { store, personal, shown } = pages === 1 ? open(top(1, owes, owed)) : await openLong()
        list.mockReturnValueOnce(new Promise(() => {})).mockRejectedValue(new ApiRequestError('busy', 503))
        void store.refresh(personal, pages === 1 ? 'more' : undefined, true)
        news(store)
        await store.refresh(personal, undefined, true)
        expect(personal.state).toMatchObject({ error: 'failed', loading: false })
        expect(shown()).toEqual({ ...told, rows: told.rows.slice(0, pages + 1) })
        store.close()
      }
    })

    it('are read again ever later, not with every beat, while that read keeps failing, and stay as they were', async () => {
      vi.useFakeTimers()
      const { store, personal, shown } = open()
      const asked: number[] = [], started = Date.now()
      list.mockImplementation(async () => { asked.push((Date.now() - started) / 1000); throw new ApiRequestError('busy', 503) })
      await store.refresh(personal, undefined, true)
      for (let seq = 2; seq < 62; seq++) { await vi.advanceTimersByTimeAsync(2000); beat(store, seq) }
      expect(asked).toEqual([0, 5, 15, 35, 75])
      expect(personal.state.error).toBe('failed')
      expect(shown()).toEqual({ rows: ['decision needs_you'], heading: 1, nav: 1 })
      expect(snapshot).not.toHaveBeenCalled()
      store.close()
    })

    it('stay together when a page is loaded onto the end, whatever that page or a push meanwhile tells', async () => {
      const { store, personal, shown } = open(top(1, owes, owed))
      list.mockResolvedValueOnce(tail(3, started))
      snapshot.mockResolvedValueOnce(answer(top(4, goes, started)))
      await store.refresh(personal, 'more', true)
      await waitFor(() => expect(shown()).toEqual(long))
      store.close()
      const pushed = open(at(1, [owes, row('top', 'working'), row('pushed', 'working', { last_activity_at: '2026-10-20T11:00:00Z' })], { ...owed, working: 2 }, 'more'))
      const more = deferred<ReturnType<typeof page>>()
      list.mockReturnValueOnce(more.promise)
      void pushed.store.refresh(pushed.personal, 'more', true)
      push(pushed.store, 2, at(3, [goes, row('new', 'working'), row('top', 'working')], { working: 4, waiting: 1 }, 'nearer'))
      more.resolve(tail(2, { ...owed, working: 2 }))
      await waitFor(() => expect(pushed.personal.pages).toBe(2))
      expect(pushed.shown()).toEqual({ rows: ['decision working', 'new working', 'top working', 'pushed working', 'tail waiting'], heading: 0, nav: 0 })
      pushed.store.close()
    })

    it('start over with a new connection, but not from a first frame read before what was asked for since', async () => {
      const { store, shown } = open(at(5, [owes], { needs_you: 1 }))
      store.begin()
      snapshot.mockResolvedValueOnce(answer(after))
      store.recalibrate()
      await waitFor(() => expect(shown()).toEqual(decided))
      store.apply({ ...frame(), version: 'cold', page: at(2, [owes], { needs_you: 1 }), unread_count: 0 })
      expect(shown()).toEqual(decided)
      store.begin()
      store.apply({ ...frame(), version: 'again', page: at(1, [owes], { needs_you: 1 }), unread_count: 0 })
      expect(shown()).toEqual({ rows: ['decision needs_you'], heading: 1, nav: 1 })
      store.close()
    })

    it.each([
      ['the list', (store: AttentionStore, late: Promise<ReturnType<typeof page>>) => { list.mockReturnValueOnce(late); void store.refresh(store.entry(PERSONAL_QUERY)) }],
      ['the count', (store: AttentionStore, late: Promise<ReturnType<typeof page>>) => {
        snapshot.mockReturnValueOnce(late.then(window => answer(window, 'late')))
        store.activity.begin({ kind: 'approving', spaceId: 'space-b', runId: 'run-b' }).confirm()
      }],
    ])('are not taken back by %s asked for before a new connection and answered before its first frame', async (_, ask) => {
      const { store, shown } = open()
      const late = deferred<ReturnType<typeof page>>()
      ask(store, late.promise)
      push(store, 2, after)
      expect(shown()).toEqual(decided)
      snapshot.mockReturnValue(new Promise(() => {}))
      store.begin()
      late.resolve(at(2, [owes], { needs_you: 1 })); await settled()
      expect(shown()).toEqual(decided)
      store.close()
    })

    describe('after a refusal', () => {
      const refusal = new ApiRequestError('no', 403)
      const cleared = { rows: undefined, heading: undefined, nav: 0 }
      async function refused(first = before) {
        vi.useFakeTimers()
        const opened = open(first)
        opened.store.apply({ ...frame(2, 'attention.invalidation'), version: 'v1', page: first, counts: first.counts, unread_count: 7 })
        expect(opened.store.state.unread).toBe(7)
        list.mockRejectedValue(refusal)
        await opened.store.refresh(opened.personal)
        expect(opened.personal.state).toEqual({ page: null, error: 'denied', loading: false })
        expect(opened.shown()).toEqual(cleared)
        expect(opened.store.state.unread).toBe(0)
        return opened
      }

      it('are cleared, and heartbeats of the same version never ask again', async () => {
        const { store, personal, shown } = await refused()
        for (let seq = 3; seq < 33; seq++) { await vi.advanceTimersByTimeAsync(2000); beat(store, seq, { unread_count: 7 }) }
        expect(list).toHaveBeenCalledTimes(1)
        expect(snapshot).not.toHaveBeenCalled()
        expect(personal.state.error).toBe('denied')
        expect(shown()).toEqual(cleared)
        expect(store.state.unread).toBe(0)
        store.close()
      })

      it.each([
        ['a version that did change', (store: AttentionStore) => beat(store, 3, { version: 'v3' })],
        ['the person’s refresh', (store: AttentionStore) => store.recalibrate()],
        ['a return to the tab', (store: AttentionStore) => store.returned()],
      ])('are authorized again once, with the total, by %s', async (_, ask) => {
        const { store, shown } = await refused()
        await vi.advanceTimersByTimeAsync(FILTER_REFRESH_MS)
        snapshot.mockRejectedValue(refusal)
        ask(store)
        await vi.advanceTimersByTimeAsync(LIST_RETRY_MAX_MS)
        expect(list).toHaveBeenCalledTimes(2)
        expect(shown()).toEqual(cleared)
        list.mockResolvedValue(after); snapshot.mockReset().mockResolvedValue(answer(after, 'v1', 4))
        store.recalibrate()
        await vi.advanceTimersByTimeAsync(0)
        expect(shown()).toEqual(decided)
        expect(store.state.unread).toBe(4)
        store.close()
      })

      it('never come back from a read asked for before it, from a frame, or page by page', async () => {
        vi.useFakeTimers()
        const { store, personal, shown } = open(top(1, owes, owed))
        const counted = deferred<AgentAttentionStreamFrame>()
        snapshot.mockReturnValueOnce(counted.promise)
        store.activity.begin({ kind: 'approving', spaceId: 'space-b', runId: 'run-b' }).confirm()
        list.mockResolvedValueOnce(tail(1, owed)).mockRejectedValue(refusal)
        await store.refresh(personal, 'more', true)
        expect(personal.pages).toBe(2)
        await store.refresh(personal, undefined, true)
        expect(shown()).toEqual(cleared)
        expect(personal.pages).toBe(1)
        counted.resolve(answer(after)); await vi.advanceTimersByTimeAsync(0)
        push(store, 2, after)
        expect(shown()).toEqual(cleared)
        // The page announced a change, so the list is asked about it; its refusal still stands.
        await vi.advanceTimersByTimeAsync(FILTER_REFRESH_MS)
        expect(list).toHaveBeenCalledTimes(3)
        expect(shown()).toEqual(cleared)
        // A new connection was authorized by itself.
        store.begin()
        store.apply({ ...frame(), version: 'v2', page: after, unread_count: 0 })
        expect(shown()).toEqual(decided)
        store.close()
      })

      it.each([
        ['the list', 'the stream announced a change', 1], ['the count', 'the stream announced a change', 1],
        ['the list', 'a new connection answered', 1], ['the count', 'a new connection answered', 1],
        ['the list', 'the person returned to a longer list', 1],
        ['the list', 'the stream only beat', 0], ['the count', 'the stream only beat', 0],
      ])('that %s met while %s, are asked for %i more time(s)', async (reader, news, times) => {
        vi.useFakeTimers()
        const { store, personal, shown } = news.endsWith('longer list') ? await openLong() : open()
        const late = deferred<never>()
        list.mockReturnValueOnce(late.promise); snapshot.mockReturnValueOnce(late.promise)
        if (reader === 'the list') void store.refresh(personal)
        else store.activity.begin({ kind: 'approving', spaceId: 'space-b', runId: 'run-b' }).confirm()
        if (news === 'the stream announced a change') push(store, 2, after)
        else if (news === 'the stream only beat') beat(store, 2)
        else if (news === 'a new connection answered') { store.begin(); store.apply({ ...frame(), version: 'v1', page: after, counts: after.counts, unread_count: 0 }) }
        else store.returned()
        list.mockReset().mockRejectedValue(refusal)
        late.reject(refusal); await vi.advanceTimersByTimeAsync(0)
        expect(shown()).toEqual(cleared)
        await vi.advanceTimersByTimeAsync(LIST_RETRY_MAX_MS * 3)
        expect(list).toHaveBeenCalledTimes(times)
        expect(shown()).toEqual(cleared)
        store.close()
      })

      it('also when the count is what was refused, with the list still on its way', async () => {
        const { store, personal, shown } = open()
        const listed = deferred<ReturnType<typeof page>>()
        list.mockReturnValueOnce(listed.promise); snapshot.mockRejectedValueOnce(refusal)
        store.recalibrate()
        await waitFor(() => expect(personal.state.error).toBe('denied'))
        listed.resolve(after); await settled()
        expect(shown()).toEqual(cleared)
        store.close()
      })

      it('leave no other window’s rows behind, each of which is authorized once by itself', async () => {
        vi.useFakeTimers()
        const { store, personal } = open(), kept = store.entry(JSON.stringify({ scope: 'all_visible' })), closed = store.entry(JSON.stringify({ project_id: 'project-b' }))
        kept.listeners.add(() => {})
        for (const entry of [kept, closed]) { list.mockResolvedValueOnce(at(1, [work({ title: 'Seen before' })], {})); await store.refresh(entry) }
        const again = deferred<ReturnType<typeof page>>()
        list.mockReset().mockRejectedValueOnce(refusal).mockReturnValueOnce(again.promise)
        await store.refresh(personal)
        expect([personal, kept, closed].map(entry => entry.state.page)).toEqual([null, null, null])
        expect(list.mock.calls.map(([query]) => query?.scope)).toEqual(['mine', 'all_visible'])
        list.mockRejectedValue(refusal)
        again.reject(refusal); await vi.advanceTimersByTimeAsync(LIST_RETRY_MAX_MS * 3)
        expect(kept.state).toEqual({ page: null, error: 'denied', loading: false })
        expect(list).toHaveBeenCalledTimes(2)
        store.close()
      })

      it('are read when the list is opened, not left refused from when nobody looked', async () => {
        snapshot.mockReset().mockRejectedValueOnce(refusal).mockResolvedValue(answer(after, 'v1', 0))
        list.mockReset().mockResolvedValue(at(3, [work({ title: 'Allowed again' })], { recently_finished: 1 }))
        let store!: AttentionStore
        const Keep = () => { store = useAttention().store; return null }
        const view = (listed: boolean) => <MemoryRouter><AgentAttentionProvider userId="user"><Keep />{listed && <Probe />}</AgentAttentionProvider></MemoryRouter>
        const { rerender } = render(view(false))
        act(() => sinks[0]!(frame()))
        await act(async () => { store.recalibrate(); await settled() })
        expect(store.state.unread).toBe(0)
        expect(store.entry(PERSONAL_QUERY).state.error).toBe('denied')
        rerender(view(true))
        expect(await screen.findByText('Allowed again')).toBeVisible()
      })
    })
  })

  describe('the Spaces the person is in', () => {
    const chat = (space: string, session: string) => work({ space_id: space, work_key: session, title: `Chat ${session}`, identity: { kind: 'session', source_id: session }, group: 'recently_finished', activity: null, runs: [],
      read_states: [{ ...work().read_states[0]!, subject: { kind: 'message', schema_version: 1, message_id: `m-${session}`, revision: 'v1' }, conversation_session_id: session }], unread_session_ids: [session] })
    const both = (at = 1) => page([chat('space-a', 'a'), chat('space-b', 'b')], { as_of: `2026-12-22T00:00:0${at}Z`, counts: { ...page().counts, recently_finished: 2 } })
    let store!: AttentionStore
    function Member({ spaces, known }: { spaces: string[]; known: boolean }) {
      store = useAttention().store
      useAttentionMembership(spaces.map(id => ({ id })), known)
      const { unread } = useAttentionState(), read = useOptionalAgentWorkList({ scope: 'all_visible' }), shown = useShownPage(read.page, { scope: 'all_visible' }), facts = useConversationFacts('space-b', 'b')
      return <output>{unread} | {shown?.items.map(item => item.work_key).join(' ')} | {facts?.unread ? 'b unread' : ''}</output>
    }
    const view = (spaces: string[], known = true) => <MemoryRouter><AgentAttentionProvider userId="user"><Member spaces={spaces} known={known} /></AgentAttentionProvider></MemoryRouter>
    async function opened() {
      vi.useFakeTimers()
      vi.mocked(agentAttentionApi.list).mockImplementation(async () => both())
      const rendered = render(view(['space-a', 'space-b']))
      await act(async () => { sinks[0]!({ ...frame(), page: both(), unread_count: 2 }); await vi.advanceTimersByTimeAsync(0) })
      expect(screen.getByRole('status')).toHaveTextContent('2 | a b | b unread')
      vi.mocked(agentAttentionApi.list).mockClear(); vi.mocked(agentAttentionApi.snapshot).mockClear()
      return rendered
    }

    it('take their works, numbers and statuses with them when one is left, whatever answers are still on their way', async () => {
      const { rerender } = await opened(), list = deferred<ReturnType<typeof page>>(), snapshot = deferred<AgentAttentionStreamFrame>()
      vi.mocked(agentAttentionApi.list).mockReturnValue(list.promise); vi.mocked(agentAttentionApi.snapshot).mockReturnValue(snapshot.promise)
      rerender(view(['space-a']))
      expect(screen.getByRole('status')).toHaveTextContent('1 | a |')
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      // Everything on screen is authorized again, once.
      expect(vi.mocked(agentAttentionApi.list)).toHaveBeenCalledTimes(1)
      expect(vi.mocked(agentAttentionApi.snapshot)).toHaveBeenCalledTimes(1)
      // Read by the server just before the person left.
      await act(async () => { list.resolve(both(2)); snapshot.resolve({ ...frame(), page: both(2), unread_count: 2 }); await vi.advanceTimersByTimeAsync(0) })
      act(() => sinks[0]!({ ...frame(2), page: both(3), unread_count: 2 }))
      expect(screen.getByRole('status')).toHaveTextContent('1 | a |')
      expect(store.entry(queryKey({ scope: 'all_visible' })).state.page?.items.map(item => item.work_key)).toEqual(['a'])
    })

    it('open a refused stream again when they are one more, and not when they are one less', async () => {
      const { rerender } = await opened(), streams = () => vi.mocked(agentAttentionApi.stream).mock.calls.length
      const refused = new ApiRequestError('no', 403)
      for (const route of ['list', 'snapshot', 'conversationStatuses'] as const) vi.mocked(agentAttentionApi[route]).mockRejectedValue(refused)
      act(() => sinks[0]!({ ...frame(2, 'attention.denied'), page: null, version: '', unread_count: 0 }))
      expect(screen.getByRole('status')).toHaveTextContent('0 | |')
      rerender(view(['space-a']))
      await act(async () => { await vi.advanceTimersByTimeAsync(600_000) })
      expect(streams()).toBe(1)
      vi.mocked(agentAttentionApi.list).mockResolvedValue(both(9)); vi.mocked(agentAttentionApi.conversationStatuses).mockResolvedValue({ as_of: '2026-12-22T00:00:01Z', items: [] })
      rerender(view(['space-a', 'space-b']))
      expect(streams()).toBe(2)
      await act(async () => { sinks[1]!({ ...frame(), page: both(9), unread_count: 2 }); await vi.advanceTimersByTimeAsync(0) })
      expect(screen.getByRole('status')).toHaveTextContent('2 |')
    })

    it('are not left because they are not known for a while, and come back with a new membership', async () => {
      const { rerender } = await opened()
      rerender(view([], false))
      expect(screen.getByRole('status')).toHaveTextContent('2 | a b | b unread')
      expect(agentAttentionApi.list).not.toHaveBeenCalled()
      rerender(view(['space-a']))
      expect(screen.getByRole('status')).toHaveTextContent('1 | a |')
      vi.mocked(agentAttentionApi.list).mockImplementation(async () => both(5))
      vi.mocked(agentAttentionApi.snapshot).mockImplementation(async () => ({ ...frame(2), page: both(5), unread_count: 2 }))
      rerender(view(['space-a', 'space-b']))
      await act(async () => { sinks[0]!({ ...frame(2), page: both(5), unread_count: 2 }); await vi.advanceTimersByTimeAsync(FILTER_REFRESH_MS) })
      expect(screen.getByRole('status')).toHaveTextContent('2 | a b | b unread')
    })
  })

  describe('a window whose read failed', () => {
    const filter = JSON.stringify({ project_id: 'project-b' })
    async function mounted() {
      vi.useFakeTimers()
      const store = new AttentionStore(), entry = store.entry(filter)
      entry.listeners.add(vi.fn())
      store.apply(frame()); await vi.advanceTimersByTimeAsync(0)
      await store.refresh(entry)
      vi.mocked(agentAttentionApi.list).mockClear()
      return { store, entry }
    }
    const heartbeat = (store: AttentionStore, seq: number) => store.apply({ ...frame(seq, 'attention.heartbeat'), version: 'v1', page: null })

    it('is read again by itself, ever later up to a minute, while the stream only beats, and keeps what it shows', async () => {
      const { store, entry } = await mounted()
      vi.mocked(agentAttentionApi.list).mockRejectedValue(new ApiRequestError('busy', 503))
      const at: number[] = [], started = Date.now()
      vi.mocked(agentAttentionApi.list).mockImplementation(async () => { at.push((Date.now() - started) / 1000); throw new ApiRequestError('busy', 503) })
      await store.refresh(entry)
      for (let seq = 2; seq < 122; seq++) { await vi.advanceTimersByTimeAsync(2000); heartbeat(store, seq) }
      expect(at).toEqual([0, 5, 15, 35, 75, 135, 195])
      expect(LIST_RETRY_MAX_MS).toBe(60_000)
      expect(entry.state).toMatchObject({ error: 'failed', page: { items: [{ title: 'Filtered work' }] } })
      vi.mocked(agentAttentionApi.list).mockReset().mockResolvedValue(page([work({ title: 'Recovered' })]))
      await vi.advanceTimersByTimeAsync(LIST_RETRY_MAX_MS)
      expect(entry.state).toMatchObject({ error: null, loading: false, page: { items: [{ title: 'Recovered' }] } })
      await vi.advanceTimersByTimeAsync(LIST_RETRY_MAX_MS * 5)
      expect(agentAttentionApi.list).toHaveBeenCalledTimes(1)
      store.close()
    })

    it('is cleared and not retried after a refusal, until the person or a return asks again', async () => {
      const { store, entry } = await mounted()
      vi.mocked(agentAttentionApi.list).mockRejectedValue(new ApiRequestError('no', 403))
      await store.refresh(entry)
      expect(entry.state).toMatchObject({ page: null, error: 'denied' })
      for (let seq = 2; seq < 62; seq++) { await vi.advanceTimersByTimeAsync(2000); heartbeat(store, seq) }
      expect(agentAttentionApi.list).toHaveBeenCalledTimes(1)
      vi.mocked(agentAttentionApi.list).mockResolvedValue(page([work({ title: 'Allowed again' })]))
      store.recalibrate()
      await vi.advanceTimersByTimeAsync(0)
      expect(entry.state).toMatchObject({ error: null, page: { items: [{ title: 'Allowed again' }] } })
      store.close()
    })

    it('does not wait out its pause when the person returns, and is left alone once closed', async () => {
      const { store, entry } = await mounted()
      vi.mocked(agentAttentionApi.list).mockRejectedValue(new ApiRequestError('busy', 503))
      await store.refresh(entry)
      await vi.advanceTimersByTimeAsync(5000 + 6000)
      expect(agentAttentionApi.list).toHaveBeenCalledTimes(2)
      store.returned()
      await vi.advanceTimersByTimeAsync(0)
      expect(agentAttentionApi.list).toHaveBeenCalledTimes(3)
      store.close()
      await vi.advanceTimersByTimeAsync(LIST_RETRY_MAX_MS * 2)
      expect(agentAttentionApi.list).toHaveBeenCalledTimes(3)
    })
  })

  describe('the group a reading leaves a work in', () => {
    const shown = (store: AttentionStore, key = PERSONAL_QUERY, query = {}) => {
      const { items, counts } = shownPage(store.entry(key).state.page!, query, store.statuses, store.activity.getSnapshot())
      return { rows: items.map(item => [item.work_key, item.group]), counts }
    }
    const message = (id: string, session = 'chat') => ({ subject: { kind: 'message' as const, schema_version: 1 as const, message_id: id, revision: 'r' },
      unread: true, manual_unread: false, read_at: null, state_version: 0, conversation_session_id: session })
    const task = (key: string, change: Partial<AgentWorkItem> = {}) => work({ work_key: key, identity: { kind: 'task', source_id: key }, activity: null, active_session_ids: [],
      unread_session_ids: ['chat'], read_states: [message(`m-${key}`)], ...change })
    const read = (id: string, session = 'chat') => ({ ...message(id, session), unread: false, state_version: 1 })
    const counts = (change: object) => ({ needs_you: 0, recently_finished: 0, working: 0, waiting: 0, idle: 0, ...change })
    const open = (items: AgentWorkItem[], change: object) => {
      const store = new AttentionStore()
      store.apply({ ...frame(), page: page(items, { counts: counts(change) }), unread_count: 9 })
      return store
    }

    it('moves only what the server confirmed, with its number, and leaves numbers for unloaded works alone', () => {
      const store = open([task('a'), task('b')], { recently_finished: 7, idle: 3 })
      store.confirmViews('space-b', [read('m-a')])
      expect(shown(store)).toEqual({ rows: [['a', 'idle'], ['b', 'recently_finished']], counts: counts({ recently_finished: 6, idle: 4 }) })
      // A page read before the reading cannot put it back; a new reply can.
      store.apply({ ...frame(2, 'attention.invalidation'), page: page([task('a'), task('b')], { counts: counts({ recently_finished: 7, idle: 3 }) }), unread_count: 9 })
      expect(shown(store).counts).toEqual(counts({ recently_finished: 6, idle: 4 }))
      store.apply({ ...frame(3, 'attention.invalidation'), page: page([task('a', { read_states: [message('m-new')] }), task('b')], { counts: counts({ recently_finished: 7, idle: 3 }) }), unread_count: 9 })
      expect(shown(store).rows).toEqual([['a', 'recently_finished'], ['b', 'recently_finished']])
      store.close()
    })

    it('keeps a work that still holds another reply, unseen pages, a decision, activity or a manual mark', () => {
      const reason = (id: string) => ({ kind: 'run_decision' as const, run_id: 'run-b', responsible: { kind: 'user' as const, id, display_name: null } })
      const items = [task('two', { read_states: [message('m'), message('elsewhere', 'other')], unread_session_ids: ['chat', 'other'] }), task('paged', { read_states: [message('m')], runs_next_cursor: 'more' }),
        task('mine', { group: 'needs_you', read_states: [message('m')], reasons: [reason('user')] }), task('theirs', { group: 'waiting', read_states: [message('m')], reasons: [reason('else')] }),
        task('busy', { group: 'working', activity: 'executing', read_states: [message('m')] })]
      const store = open(items, { needs_you: 1, recently_finished: 2, working: 1, waiting: 1 })
      store.confirmViews('space-b', [read('m')])
      expect(shown(store)).toEqual({ rows: items.map(item => [item.work_key, item.group]), counts: counts({ needs_you: 1, recently_finished: 2, working: 1, waiting: 1 }) })
      const manual = open([task('a', { read_states: [{ ...message('m-a'), manual_unread: true, state_version: 5 }] })], { recently_finished: 1 })
      manual.confirmViews('space-b', [read('m-a')])
      expect(shown(manual).rows).toEqual([['a', 'recently_finished']])
      store.close(); manual.close()
    })

    it('drops a work the current list no longer keeps, but not from history, and a filtered one from its filter', () => {
      const old = task('old', { last_activity_at: '2026-10-19T11:59:59Z' }), lone = work({ work_key: 'lone', activity: null, read_states: [message('m-lone')], unread_session_ids: ['chat'] })
      const store = open([old, lone, task('a')], { recently_finished: 3 })
      store.confirmViews('space-b', [read('m-old'), read('m-lone'), read('m-a')])
      expect(shown(store)).toEqual({ rows: [['a', 'idle']], counts: counts({ idle: 1 }) })
      expect(shown(store, PERSONAL_QUERY, { view: 'history' }).rows).toHaveLength(3)
      expect(shown(store, PERSONAL_QUERY, { group: 'recently_finished' })).toEqual({ rows: [], counts: counts({ idle: 1 }) })
      store.close()
    })

    it('leaves the server’s group alone while nothing was learned about the work, even where this tab would say otherwise', () => {
      const items = [work({ work_key: 'blocked', group: 'waiting', unread: false, read_states: [] }), task('done', { unread: false, unread_session_ids: [], read_states: [], last_activity_at: '2026-01-01T00:00:00Z' })]
      const store = open(items, { waiting: 1, recently_finished: 1 })
      store.confirmViews('space-b', [read('m-elsewhere')])
      expect(shown(store)).toEqual({ rows: [['blocked', 'waiting'], ['done', 'recently_finished']], counts: counts({ waiting: 1, recently_finished: 1 }) })
      store.close()
    })

    it('follows the conversation’s own status where one is shown, for its work and for a Task that replied there', async () => {
      const chat = task('chat', { identity: { kind: 'session', source_id: 'chat' }, activity: 'executing', group: 'working', active_session_ids: ['chat'], runs: [workRun({ status: 'running' })] })
      const store = open([chat, task('t', { group: 'idle', active_session_ids: ['chat'] })], { working: 1, idle: 1 })
      expect(shown(store).rows).toEqual([['chat', 'working'], ['t', 'idle']])
      vi.mocked(agentAttentionApi.conversationStatuses).mockResolvedValueOnce({ as_of: '2026-10-20T12:00:05Z', items: [{ space_id: 'space-b', session_id: 'chat', activity: null, needs_you: false, unread: true }] })
      store.statuses.watch('space-b:chat', () => {})
      await waitFor(() => expect(shown(store)).toEqual({ rows: [['chat', 'recently_finished'], ['t', 'recently_finished']], counts: counts({ recently_finished: 2 }) }))
      store.close()
    })
  })

  it.each([true,false])('shares shown toast identities between providers (hidden pending tab=%s)', pending => {
    let owner=false
    Object.defineProperty(navigator,'locks',{configurable:true,value:{request:vi.fn(async (_name,options,callback)=>{
      if (!owner) {owner=true;return callback()}
      await new Promise<void>(resolve=>options.signal.addEventListener('abort',()=>resolve(),{once:true}))
    })}})
    class Channel {
      static all=new Set<Channel>(); onmessage:((event:{data:unknown})=>void)|null=null
      constructor(public name:string) {Channel.all.add(this)}
      postMessage(data:unknown) {for(const peer of Channel.all) if(peer!==this && peer.name===this.name) peer.onmessage?.({data})}
      close() {Channel.all.delete(this)}
    }
    vi.stubGlobal('BroadcastChannel',Channel)
    const visibility=vi.spyOn(document,'visibilityState','get').mockReturnValue(pending?'hidden':'visible')
    render(<MemoryRouter><AgentAttentionProvider userId="user"><Probe /></AgentAttentionProvider><AgentAttentionProvider userId="user"><Probe /></AgentAttentionProvider></MemoryRouter>)
    act(()=>{sinks[0]!(frame());sinks[1]!(frame())})
    const notice={key:'one-toast-across-tabs',kind:'finished' as const,work_key:'unopened-work'}
    if(pending) act(()=>sinks[1]!({...frame(2,'attention.invalidation'),notices:[notice]}))
    expect(toast).not.toHaveBeenCalled()
    visibility.mockReturnValue('visible')
    act(()=>sinks[0]!({...frame(2,'attention.invalidation'),notices:[notice]}))
    expect(toast).toHaveBeenCalledTimes(1)
    act(()=>document.dispatchEvent(new Event('visibilitychange')))
    act(()=>sinks[1]!({...frame(pending?3:2,'attention.invalidation'),notices:[notice]}))
    expect(toast).toHaveBeenCalledTimes(1)
  })
  it('does not replay a background notice once an authorized frame marks that work read elsewhere', () => {
    const visibility=vi.spyOn(document,'visibilityState','get').mockReturnValue('hidden')
    render(show());act(()=>sinks[0]!(frame()))
    act(()=>sinks[0]!({...frame(2,'attention.invalidation'),notices:[{key:'now-read',kind:'finished',work_key:'opaque-b'}]}))
    const read=work({unread:false,read_states:work().read_states.map(state=>({...state,unread:false,state_version:1,read_at:'2026-10-21T12:00:00Z'}))})
    act(()=>sinks[0]!({...frame(3,'attention.invalidation'),page:page([read])}))
    visibility.mockReturnValue('visible');act(()=>document.dispatchEvent(new Event('visibilitychange')))
    expect(toast).not.toHaveBeenCalled();expect(agentAttentionApi.setReadState).not.toHaveBeenCalled()
    expect(agentAttentionApi.stream).toHaveBeenCalledTimes(1)
  })

  it('shows a new background result once after loading more and leaving, and returns to the current personal window', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    vi.mocked(agentAttentionApi.list).mockResolvedValue(page([work({ work_key: 'older-work', title: 'Older work' })]))
    const view = render(paginatedShow())
    act(() => sinks[0]!({ ...frame(), page: page([readWork()], { next_cursor: 'next-page' }) }))
    fireEvent.click(screen.getByRole('button', { name: 'More works' }))
    expect(await screen.findByText('Older work:unread')).toBeVisible()
    expect(screen.getByText('Build the report:read')).toBeVisible()
    view.rerender(paginatedShow(false))
    visibility.mockReturnValue('hidden')
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    act(() => sinks[0]!({ ...frame(2, 'attention.invalidation'), page: page([work({ title: 'New result' })]),
      notices: [{ key: 'after-leaving-paginated-list', kind: 'finished', work_key: 'opaque-b' }] }))
    expect(toast).not.toHaveBeenCalled()
    visibility.mockReturnValue('visible')
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    expect(toast).toHaveBeenCalledTimes(1)
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    expect(toast).toHaveBeenCalledTimes(1)
    view.rerender(paginatedShow())
    expect(screen.getByText('New result:unread')).toBeVisible()
    expect(screen.queryByText('Older work:unread')).not.toBeInTheDocument()
    expect(agentAttentionApi.list).toHaveBeenCalledTimes(1)
    expect(agentAttentionApi.stream).toHaveBeenCalledTimes(1)
    expect(agentAttentionApi.setReadState).not.toHaveBeenCalled()
  })

  it('keeps a background notice when a mounted multipage window still shows read data during refresh', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    vi.mocked(agentAttentionApi.list).mockResolvedValueOnce(page([work({ work_key: 'older-work', title: 'Older work' })]))
    render(paginatedShow())
    act(() => sinks[0]!({ ...frame(), page: page([readWork()], { next_cursor: 'next-page' }) }))
    fireEvent.click(screen.getByRole('button', { name: 'More works' }))
    expect(await screen.findByText('Older work:unread')).toBeVisible()
    const pending = deferred<ReturnType<typeof page>>()
    vi.mocked(agentAttentionApi.list).mockReturnValueOnce(pending.promise)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh works' }))
    expect(screen.getByText('Loading works')).toBeVisible()
    visibility.mockReturnValue('hidden')
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    act(() => sinks[0]!({ ...frame(2, 'attention.invalidation'), page: page([work({ title: 'New result' })]),
      notices: [{ key: 'during-paginated-refresh', kind: 'finished', work_key: 'opaque-b' }] }))
    expect(screen.getByText('Build the report:read')).toBeVisible()
    expect(toast).not.toHaveBeenCalled()
    visibility.mockReturnValue('visible')
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    expect(toast).toHaveBeenCalledTimes(1)
    await act(async () => pending.resolve(page([work({ title: 'New result' })])))
    expect(screen.getByText('New result:unread')).toBeVisible()
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    expect(toast).toHaveBeenCalledTimes(1)
    expect(agentAttentionApi.setReadState).not.toHaveBeenCalled()
  })

  it('reauthorizes a retained multipage personal window on return even without a replacement stream page', async () => {
    vi.mocked(agentAttentionApi.list).mockResolvedValueOnce(page([work({ work_key: 'older-work', title: 'Older work' })]))
    const view = render(paginatedShow())
    act(() => sinks[0]!({ ...frame(), page: page([readWork()], { next_cursor: 'next-page' }) }))
    fireEvent.click(screen.getByRole('button', { name: 'More works' }))
    expect(await screen.findByText('Older work:unread')).toBeVisible()
    view.rerender(paginatedShow(false))
    act(() => sinks[0]!({ ...frame(2, 'attention.invalidation'), page: null }))
    vi.mocked(agentAttentionApi.list).mockResolvedValueOnce(page([work({ title: 'Current window' })]))
    view.rerender(paginatedShow())
    expect(await screen.findByText('Current window:unread')).toBeVisible()
    expect(screen.queryByText('Older work:unread')).not.toBeInTheDocument()
    expect(agentAttentionApi.list).toHaveBeenCalledTimes(2)
  })

})
