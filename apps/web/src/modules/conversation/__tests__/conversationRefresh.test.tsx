import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { agentWorkspacesApi, ApiRequestError, projectsApi, roomsApi, runsApi } from '../../../api/client'
import type { RoomDetail, RoomDiscussion, RoomDiscussionDetail, RoomMessage, Run, RunTurn } from '../../../types/api'
import { fakeProjectStream } from '../../../test/projectStream'
import { formatConversationTimestamp } from '../../../i18n/format'
import { deferred, run, turn } from '../../agent_work/fixtures.test-support'
import { LocalActivityStore } from '../../agent_work/localActivity'
import { ConversationSurface } from '../ConversationSurface'

vi.mock('../../../i18n/format', { spy: true })
vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => ({ userId: 'user', activeSpaceId: 'space-a', spaces: [{ id: 'space-a', name: 'A', role: 'member' }] }) }))
/** What the Shell keeps of the commands given here, where a test looks at it. */
const shell = vi.hoisted(() => ({ attention: null as { activity: unknown } | null }))
vi.mock('../../agent_work/AgentAttentionProvider', async original => ({
  ...await original<typeof import('../../agent_work/AgentAttentionProvider')>(), useOptionalAttention: () => shell.attention,
}))
vi.mock('../../../api/client', async original => ({
  ...await original<typeof import('../../../api/client')>(),
  roomsApi: { messages: vi.fn(), sendMessage: vi.fn(), conversationQuota: vi.fn(async () => null), summary: vi.fn(async () => null), discussions: vi.fn(), discussion: vi.fn(), stopDiscussion: vi.fn(), extendDiscussion: vi.fn() },
  runsApi: { get: vi.fn(), turn: vi.fn(), streamTurn: vi.fn(), requestStop: vi.fn(async () => ({})), quotaRecovery: vi.fn(async () => ({})), artifacts: vi.fn(async () => ({ items: [] })) },
  projectsApi: { streamUpdates: vi.fn() },
  agentWorkspacesApi: { conversationChanges: vi.fn(async () => ({ items: [], next_cursor: null })) },
}))

const detail = { room: { id: 'room-a', project_id: 'project-a', project_folder_id: null }, viewer_can_write: true, agent_members: [] } as unknown as RoomDetail
const msg = (id: string, content: string, more: Partial<RoomMessage> = {}): RoomMessage => ({
  space_id: 'space-a', id, session_id: 'c1', user_id: 'user', role: 'user', content, metadata_json: {}, created_at: '2026-11-25T00:00:00Z', ...more,
})
/** The newest page the server has. It repeats no page the reader already holds. */
let newest: RoomMessage[]
let older: RoomMessage[]
let stream: ReturnType<typeof fakeProjectStream>
const pageReads = () => vi.mocked(roomsApi.messages).mock.calls
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
const announce = async (what: { project?: boolean; conversations?: string[] } = { project: false, conversations: ['c1'] }) => {
  act(() => stream.say('changed', what)); await pass(200)
}
const open = async () => {
  render(<MemoryRouter><ConversationSurface roomId="room-a" conversationId="c1" spaceId="space-a" variant="panel" detail={detail} /></MemoryRouter>)
  await pass(50)
}

// Loaded lazily, which takes real time that no fake clock passes.
beforeAll(async () => { await import('../../agent_groups/RoomMessageComposer') })
beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  newest = [msg('m1', 'First message')]; older = []
  stream = fakeProjectStream(projectsApi.streamUpdates, { ready: true })
  vi.mocked(roomsApi.discussions).mockReset().mockResolvedValue({ items: [] })
  vi.mocked(roomsApi.discussion).mockReset()
  vi.mocked(roomsApi.messages).mockImplementation(async (_room, _session, params) => {
    const shared = { task_group_ids: [], limit: 50, offset: params?.offset ?? 0 }
    if (params?.offset) return { ...shared, items: older }
    const revision = JSON.stringify(newest)
    return params?.knownRevision === revision
      ? { ...shared, items: [], revision, unchanged: true }
      : { ...shared, items: newest, conversation: { id: 'c1' } as never, revision }
  })
  vi.mocked(runsApi.streamTurn).mockImplementation(() => new Promise(() => {}))
  vi.mocked(runsApi.turn).mockImplementation(async id => turn({ run_id: id, state: 'done' }) as RunTurn)
})
afterEach(() => { cleanup(); vi.useRealTimers() })

describe('keeping an open conversation current', () => {
  it('reads what is announced at once, and otherwise only asks now and then whether the page still stands', async () => {
    await open()
    expect(pageReads().map(call => call[2])).toEqual([{ limit: 50, offset: 0, knownRevision: '' }])
    const held = JSON.stringify(newest)
    await pass(19_000)
    expect(pageReads()).toHaveLength(1)
    await pass(2_000)
    expect(pageReads().slice(1).map(call => call[2]?.knownRevision)).toEqual([held])
    expect(screen.getByText('First message')).toBeVisible()

    newest = [msg('m1', 'First message, edited'), msg('m2', 'Second message')]
    await announce()
    expect(pageReads()).toHaveLength(3)
    expect(screen.getByText('First message, edited')).toBeVisible()
    expect(screen.getByText('Second message')).toBeVisible()
    // One of them deleted.
    newest = [msg('m2', 'Second message')]
    await announce()
    expect(screen.queryByText('First message, edited')).toBeNull()

    await announce({ project: false, conversations: ['another'] })
    expect(pageReads()).toHaveLength(4)
  })

  it('reads often while nothing is heard and after a failed read, and rarely again once it has caught up', async () => {
    await open()
    vi.mocked(projectsApi.streamUpdates).mockRejectedValue(new Error('offline'))
    act(() => stream.fail(new Error('reset')))
    await pass(50)
    await pass(10_200)
    expect(pageReads()).toHaveLength(3)
    // Heard again: what the gap may have hidden is read at once.
    stream = fakeProjectStream(projectsApi.streamUpdates, { ready: true })
    newest = [...newest, msg('m2', 'Written during the gap')]
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await pass(200)
    expect(screen.getByText('Written during the gap')).toBeVisible()
    const caughtUp = pageReads().length
    await pass(19_000)
    expect(pageReads()).toHaveLength(caughtUp)

    newest = [...newest, msg('m3', 'Announced')]
    vi.mocked(roomsApi.messages).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await announce()
    expect(screen.queryByText('Announced')).toBeNull()
    await pass(5_000)
    expect(screen.getByText('Announced')).toBeVisible()
    const recovered = pageReads().length
    await pass(19_000)
    expect(pageReads()).toHaveLength(recovered)
  })

  it('reads what was announced during a send once the send has ended', async () => {
    const sent = deferred<Awaited<ReturnType<typeof roomsApi.sendMessage>>>()
    vi.mocked(roomsApi.sendMessage).mockReturnValueOnce(sent.promise as never)
    await open()
    const editor = screen.getByLabelText('Room message')
    editor.focus()
    await act(async () => { fireEvent.paste(editor, { clipboardData: { getData: (type: string) => type === 'text/plain' ? 'Mine' : '', types: ['text/plain'], items: [], files: [] } }) })
    await pass(500)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send' })) })
    expect(roomsApi.sendMessage).toHaveBeenCalledTimes(1)
    newest = [...newest, msg('mine', 'Mine'), msg('theirs', 'Theirs, meanwhile')]
    await announce(); await announce()
    expect(pageReads()).toHaveLength(1)
    await act(async () => sent.resolve({ message: msg('mine', 'Mine'), run_ids: [], task_group_ids: [] } as never))
    await pass(50)
    expect(pageReads()).toHaveLength(2)
    expect(screen.getByText('Theirs, meanwhile')).toBeVisible()
  })

  it('reads the lines beside the transcript once on opening and again only when something new happened', async () => {
    const quota = () => vi.mocked(roomsApi.conversationQuota).mock.calls.length
    const changes = () => vi.mocked(agentWorkspacesApi.conversationChanges).mock.calls.length
    newest = Array.from({ length: 50 }, (_, index) => msg(`m${index}`, `Message ${index}`,
      index === 10 ? { metadata_json: { run_ids: ['settled'] } } : index === 49 ? { metadata_json: { run_ids: ['live'] } } : {}))
    older = [msg('old', 'Oldest message', { metadata_json: { run_ids: ['older'] } })]
    let status = 'running'
    vi.mocked(runsApi.get).mockImplementation(async id => run({ id, status: id === 'live' ? status as never : 'succeeded' }))
    await open()
    expect([quota(), changes()]).toEqual([1, 1])
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Load older' })) })
    await pass(200)
    expect(screen.getByText('Oldest message')).toBeVisible()
    expect([quota(), changes()]).toEqual([1, 1])

    // The Run settles.
    status = 'succeeded'
    await announce({ project: true })
    expect(quota()).toBe(2)
    expect(changes()).toBeGreaterThan(1)
    const settled = quota()
    newest = [...newest.slice(1), msg('reply', 'A reply', { role: 'assistant', user_id: null, run_id: 'live' })]
    await announce()
    expect(quota()).toBe(settled + 1)
  })
})

describe('the periodic read and a return to the tab', () => {
  let visibility: { mockReturnValue: (state: DocumentVisibilityState) => unknown; mockRestore: () => void }
  const turnTo = (...states: DocumentVisibilityState[]) => act(async () => {
    for (const state of states) { visibility.mockReturnValue(state); document.dispatchEvent(new Event('visibilitychange')) }
  })
  /** Until the clock has read the page once more. */
  const nextRound = async () => { const before = pageReads().length; for (let wait = 0; wait < 25 && pageReads().length === before; wait++) await pass(1_000); expect(pageReads()).toHaveLength(before + 1) }
  const running = (id: string) => run({ id, status: 'running', ended_at: null })
  const asked = (id: string) => vi.mocked(runsApi.get).mock.calls.filter(call => call[0] === id)
  beforeEach(() => { visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible') })
  afterEach(() => { visibility.mockRestore() })

  it.each([['a new page', 'a Run'], ['an unchanged page', 'a Run'], ['a new page', 'the discussions'], ['an unchanged page', 'the discussions']])(
    'reads at once on return when the round before had %s and still waited for %s, which has no say then', async (answer, what) => {
      newest = [msg('ask', 'Write it', { metadata_json: { run_ids: ['live'] }, ...(what === 'the discussions' ? { discussion_id: 'd1' } as never : {}) })]
      vi.mocked(runsApi.get).mockImplementation(async id => running(id))
      await open()
      expect(pageReads()).toHaveLength(1)
      const hung = deferred<never>()
      if (what === 'a Run') vi.mocked(runsApi.get).mockReturnValueOnce(hung.promise)
      else vi.mocked(roomsApi.discussions).mockReturnValueOnce(hung.promise)
      const read = what === 'a Run' ? vi.mocked(runsApi.get).mock : vi.mocked(roomsApi.discussions).mock
      if (answer === 'a new page') newest = [...newest, msg('m2', 'Brought by the round')]
      await nextRound()
      expect(pageReads()).toHaveLength(2)
      const signal = (read.lastCall as unknown[]).at(-1) as { signal: AbortSignal }
      expect(signal.signal.aborted).toBe(false)

      newest = [...newest, msg('m3', 'Written while away')]
      await turnTo('hidden')
      expect(signal.signal.aborted).toBe(false)
      await turnTo('visible')
      expect(signal.signal.aborted).toBe(true)
      expect(pageReads()).toHaveLength(3)
      expect(screen.getByText('Written while away')).toBeVisible()
      const after = read.calls.length
      await act(async () => hung.resolve((what === 'a Run' ? run({ id: 'live', status: 'failed' }) : { items: [{ id: 'd1', session_id: 'c1', title: 'Out of date', updated_at: '2099-01-01T00:00:00Z', status: 'active' }] }) as never))
      expect(screen.getByRole('status', { name: 'Current activity' })).toBeVisible()
      expect(screen.queryByText('Out of date')).toBeNull()
      expect(read.calls).toHaveLength(after)
    })

  it('has one round out for however many returns, and spaces out those that found nothing unread', async () => {
    newest = [msg('ask', 'Write it', { metadata_json: { run_ids: ['live'] } })]
    vi.mocked(runsApi.get).mockImplementation(async id => running(id))
    await open()
    vi.mocked(runsApi.get).mockImplementation(() => new Promise(() => {}))
    await nextRound()
    const before = asked('live').length
    for (let index = 1; index <= 4; index++) {
      await turnTo('hidden', 'visible')
      expect(pageReads()).toHaveLength(2 + index)
      expect(asked('live').slice(before - 1).filter(([, options]) => !options?.signal?.aborted)).toHaveLength(1)
    }
    vi.mocked(runsApi.get).mockImplementation(async id => running(id))
    await turnTo('hidden', 'visible')
    const read = pageReads().length
    for (let index = 0; index < 4; index++) await turnTo('hidden', 'visible')
    expect(pageReads()).toHaveLength(read)
  })

  it('goes on with a round that brings a Run at work, which makes the next one come sooner', async () => {
    await open()
    vi.mocked(projectsApi.streamUpdates).mockRejectedValue(new Error('offline'))
    act(() => stream.fail(new Error('reset')))
    await pass(50)
    const slow = deferred<Run>()
    vi.mocked(runsApi.get).mockImplementation(id => id === 'slow' ? slow.promise : Promise.resolve(running(id)))
    newest = [...newest, msg('ask', 'Both of you', { metadata_json: { run_ids: ['slow', 'fast'] } })]
    await nextRound()
    expect(vi.mocked(runsApi.streamTurn).mock.calls.map(([id]) => id)).toEqual(['fast'])
    await pass(1_000)
    expect(asked('slow').map(([, options]) => options?.signal?.aborted)).toEqual([false])
    await act(async () => slow.resolve(running('slow')))
    expect(vi.mocked(runsApi.streamTurn).mock.calls.map(([id]) => id)).toEqual(['fast', 'slow'])
  })

  it('leaves a slow opening read alone on return', async () => {
    const first = deferred<Awaited<ReturnType<typeof roomsApi.messages>>>()
    vi.mocked(roomsApi.messages).mockReturnValueOnce(first.promise)
    await open()
    await turnTo('hidden', 'visible', 'hidden', 'visible')
    expect(pageReads()).toHaveLength(1)
    expect((pageReads()[0]![3] as { signal: AbortSignal }).signal.aborted).toBe(false)
    await act(async () => first.resolve({ items: newest, conversation: { id: 'c1' } as never, task_group_ids: [], limit: 50, offset: 0 }))
    expect(screen.getByText('First message')).toBeVisible()
  })

  it('makes up for the round a return ended during a send once, when the send is over', async () => {
    // Nothing is heard of the Project, so only the periodic read knows of the return.
    vi.mocked(projectsApi.streamUpdates).mockImplementation(() => new Promise(() => {}))
    newest = [msg('ask', 'Write it', { metadata_json: { run_ids: ['live'] } })]
    vi.mocked(runsApi.get).mockImplementation(async id => running(id))
    await open(); await pass(300)
    vi.mocked(runsApi.get).mockImplementation(() => new Promise(() => {}))
    await nextRound()
    const sent = deferred<Awaited<ReturnType<typeof roomsApi.sendMessage>>>()
    vi.mocked(roomsApi.sendMessage).mockReturnValueOnce(sent.promise as never)
    const editor = screen.getByLabelText('Room message')
    editor.focus()
    await act(async () => { fireEvent.paste(editor, { clipboardData: { getData: (type: string) => type === 'text/plain' ? 'Mine' : '', types: ['text/plain'], items: [], files: [] } }) })
    await pass(10)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send' })) })
    const before = pageReads().length
    await turnTo('hidden', 'visible')
    expect(asked('live').at(-1)![1]!.signal!.aborted).toBe(true)
    expect(pageReads()).toHaveLength(before)
    newest = [...newest, msg('mine', 'Mine'), msg('theirs', 'Theirs, meanwhile')]
    await act(async () => sent.resolve({ message: msg('mine', 'Mine'), run_ids: [], task_group_ids: [] } as never))
    await pass(10)
    expect(pageReads()).toHaveLength(before + 1)
    expect(screen.getByText('Theirs, meanwhile')).toBeVisible()
  })
})

describe('taking what each Run answers', () => {
  const working = (id: string) => run({ id, status: 'running', ended_at: null })
  const activity = () => screen.queryByRole('status', { name: 'Current activity' })
  const followed = () => vi.mocked(runsApi.streamTurn).mock.calls.map(([id]) => id)

  it('shows each Run as its answer lands, and keeps what is shown of one whose read failed', async () => {
    const slow = deferred<Run>()
    vi.mocked(runsApi.get).mockImplementation(id => id === 'slow' ? slow.promise : Promise.resolve(working(id)))
    newest = [msg('ask', 'Both of you', { metadata_json: { run_ids: ['slow', 'fast'] } })]
    await open()
    expect(followed()).toEqual(['fast'])
    await act(async () => slow.resolve(working('slow')))
    expect(followed()).toEqual(['fast', 'slow'])
    expect(within(activity()!).getAllByRole('listitem')).toHaveLength(2)

    vi.mocked(runsApi.get).mockImplementation(id => id === 'slow' ? Promise.reject(new ApiRequestError('Unavailable', 503)) : Promise.resolve(run({ id })))
    await announce()
    expect(within(activity()!).getAllByRole('listitem')).toHaveLength(1)
    // Asked for again soon, not only with the next announcement.
    const reads = () => vi.mocked(runsApi.get).mock.calls.filter(([id]) => id === 'slow').length
    const before = reads()
    await pass(3_000)
    expect(reads()).toBe(before + 1)
  })

  it('asks first for what is at work and what the newest messages name, and shows work no message names in the order it started', async () => {
    const started: Record<string, string> = { first: '2026-11-25T00:00:01Z', second: '2026-11-25T00:00:02Z' }
    const late = deferred<Run>()
    vi.mocked(runsApi.get).mockImplementation(id => id === 'first' ? late.promise : Promise.resolve(started[id] ? { ...working(id), created_at: started[id] } : run({ id })))
    vi.mocked(runsApi.streamTurn).mockImplementation((id, options) => { options.onTurn(turn({ run_id: id, state: 'working', parts: [{ type: 'text', index: 0, text: `Work of ${id}` }] })); return new Promise(() => {}) })
    newest = [msg('m1', 'Older question', { metadata_json: { run_ids: ['older'] } }), msg('m2', 'Newer question', { metadata_json: { run_ids: ['newer'] } })]
    vi.mocked(roomsApi.messages).mockImplementation(async () => ({ items: newest, conversation: { id: 'c1' } as never, active_run_ids: ['first', 'second'], task_group_ids: [], limit: 50, offset: 0 }))
    await open()
    expect(vi.mocked(runsApi.get).mock.calls.map(([id]) => id)).toEqual(['first', 'second', 'newer', 'older'])
    expect(screen.getByText('Work of second')).toBeVisible()
    await act(async () => late.resolve({ ...working('first'), created_at: started.first! }))
    expect(screen.getAllByText(/^Work of /).map(element => element.textContent)).toEqual(['Work of first', 'Work of second'])
  })

  it('does not let a read that a Stop overtook bring the Run back to work', async () => {
    // Its turn has not been read back, so only the Run says whether it still works.
    vi.mocked(runsApi.turn).mockImplementation(() => new Promise(() => {}))
    vi.mocked(runsApi.get).mockResolvedValueOnce(working('live'))
    newest = [msg('ask', 'Write it', { metadata_json: { run_ids: ['live'] } })]
    await open()
    const overtaken = deferred<Run>()
    vi.mocked(runsApi.get).mockReturnValueOnce(overtaken.promise).mockResolvedValueOnce(run({ id: 'live', status: 'cancelled' }))
    await announce()
    await act(async () => { fireEvent.click(within(activity()!).getByRole('button', { name: /^Stop / })) })
    await pass(0)
    expect(runsApi.requestStop).toHaveBeenCalledTimes(1)
    expect(activity()).toBeNull()

    await act(async () => overtaken.resolve(working('live')))
    expect(activity()).toBeNull()
    expect(runsApi.get).toHaveBeenCalledTimes(3)
  })

  /** One Run at work, with a command given on it whose reread is still out when the page is read again. */
  const commandThenPageRead = async (held: Run, give: () => HTMLElement, reread: Run, later: Run, first: 'the reread' | 'the page read') => {
    vi.mocked(runsApi.turn).mockImplementation(() => new Promise(() => {}))
    vi.mocked(runsApi.get).mockResolvedValueOnce(held)
    newest = [msg('ask', 'Write it', { metadata_json: { run_ids: ['live'] } })]
    await open()
    const answers = [deferred<Run>(), deferred<Run>()] as const
    vi.mocked(runsApi.get).mockReturnValueOnce(answers[0].promise).mockReturnValueOnce(answers[1].promise)
      // What follows a Run being cancelled from here on says nothing yet.
      .mockImplementation(() => new Promise(() => {}))
    await act(async () => { fireEvent.click(give()) })
    await pass(0)
    await announce()
    expect(runsApi.get).toHaveBeenCalledTimes(3)
    const land = [() => answers[0].resolve(reread), () => answers[1].resolve(later)]
    for (const answer of first === 'the reread' ? land : land.reverse()) await act(async () => answer())
  }
  const orders = ['the reread', 'the page read'] as const

  it.each(orders)('shows a Run stopped once a later read says so, when %s lands first', async first => {
    await commandThenPageRead(working('live'), () => within(activity()!).getByRole('button', { name: /^Stop / }),
      run({ id: 'live', status: 'cancelling', ended_at: null }), run({ id: 'live', status: 'cancelled' }), first)
    expect(activity()).toBeNull()
    expect(runsApi.requestStop).toHaveBeenCalledTimes(1)
  })

  const controls = () => within(screen.getByTestId('conversation-run-controls-live'))
  const cancelling = () => run({ id: 'live', status: 'cancelling', ended_at: null })
  const reads = () => vi.mocked(runsApi.get).mock.calls.length

  it.each(orders)('moves the activity strip with a Stop given beside the turn, when %s lands first', async first => {
    await commandThenPageRead(working('live'), () => controls().getByRole('button', { name: 'Stop' }), cancelling(), run({ id: 'live', status: 'cancelled' }), first)
    // The turn itself has said nothing yet: only the Run says that it ended.
    expect(activity()).toBeNull()
    expect(controls().getByText(/^Turn cancelled/)).toBeVisible()
    expect(controls().queryByRole('button', { name: 'Stop' })).toBeNull()
  })

  it.each(['the turn', 'the activity strip'])('follows a Run being cancelled with one timer, for the strip and the turn alike, after a Stop at %s', async place => {
    vi.mocked(runsApi.turn).mockImplementation(() => new Promise(() => {}))
    vi.mocked(runsApi.get).mockResolvedValueOnce(working('live'))
    newest = [msg('ask', 'Write it', { metadata_json: { run_ids: ['live'] } })]
    await open()
    vi.mocked(runsApi.get).mockImplementation(async () => cancelling())
    await act(async () => { fireEvent.click(place === 'the turn' ? controls().getByRole('button', { name: 'Stop' }) : within(activity()!).getByRole('button', { name: /^Stop / })) })
    await pass(10)
    expect(activity()).toHaveTextContent('Stopping')
    expect(controls().getByRole('button', { name: 'Stop' })).toBeDisabled()
    const before = reads()
    await pass(1_400)
    expect(reads()).toBe(before + 2)
    vi.mocked(runsApi.get).mockImplementation(async () => run({ id: 'live', status: 'cancelled' }))
    await pass(700)
    expect(activity()).toBeNull()
    expect(controls().getByText(/^Turn cancelled/)).toBeVisible()
    const ended = reads()
    await pass(5_000)
    expect(reads()).toBe(ended)
  })

  it('does not bring back a Run refused while its cancellation was being followed', async () => {
    vi.mocked(runsApi.turn).mockImplementation(() => new Promise(() => {}))
    let refuse!: (error: unknown) => void
    vi.mocked(runsApi.streamTurn).mockImplementation(() => new Promise((_, reject) => { refuse = reject }))
    vi.mocked(runsApi.get).mockResolvedValueOnce(working('live'))
    newest = [msg('ask', 'Write it', { metadata_json: { run_ids: ['live'] } })]
    await open()
    const late = deferred<Run>()
    vi.mocked(runsApi.get).mockResolvedValueOnce(cancelling()).mockReturnValueOnce(late.promise)
    await act(async () => { fireEvent.click(controls().getByRole('button', { name: 'Stop' })) })
    await pass(10)
    await act(async () => refuse(new ApiRequestError('Not found', 404)))
    await act(async () => late.resolve(working('live')))
    expect(activity()).toBeNull()
    expect(screen.queryByTestId('conversation-run-controls-live')).toBeNull()
    expect(screen.getByText('Write it')).toBeVisible()
  })

  it.each(orders)('shows the quota wait as the later read says it is, when %s lands first', async first => {
    const waiting = (auto_continue: boolean) => run({ id: 'live', status: 'queued', ended_at: null, started_at: null, output_json: { waiting_for_quota: {
      resets_at: '2026-11-26T00:00:00Z', recovery: { auto_continue, refused_at: '2026-11-25T00:00:00Z', intent_at: '2026-11-25T00:00:00Z',
        next_check_at: '2026-11-26T00:00:00Z', expires_at: '2026-12-01T00:00:00Z', pause_reason: auto_continue ? null : 'user' } } } })
    const quota = () => within(within(activity()!).getByTestId('quota-recovery-live'))
    await commandThenPageRead(waiting(true), () => quota().getByRole('button', { name: 'Cancel automatic continuation' }), waiting(false), waiting(true), first)
    // Turned on again elsewhere after this person turned it off.
    expect(quota().getByRole('button', { name: 'Cancel automatic continuation' })).toBeEnabled()
    expect(controls().getByRole('button', { name: 'Cancel automatic continuation' })).toBeEnabled()
    expect(runsApi.quotaRecovery).toHaveBeenCalledTimes(1)
  })

  it('keeps what a command beside a turn read back when an earlier page read lands after it', async () => {
    vi.mocked(runsApi.turn).mockImplementation(() => new Promise(() => {}))
    vi.mocked(runsApi.get).mockResolvedValueOnce(working('live'))
    newest = [msg('ask', 'Write it', { metadata_json: { run_ids: ['live'] } })]
    await open()
    const overtaken = deferred<Run>()
    vi.mocked(runsApi.get).mockReturnValueOnce(overtaken.promise).mockResolvedValue(run({ id: 'live', status: 'cancelled' }))
    await announce()
    await act(async () => { fireEvent.click(controls().getByRole('button', { name: 'Stop' })) })
    await pass(0)
    expect(controls().queryByRole('button', { name: 'Stop' })).toBeNull()
    await act(async () => overtaken.resolve(working('live')))
    expect(controls().queryByRole('button', { name: 'Stop' })).toBeNull()
    expect(controls().getByText(/^Turn cancelled/)).toBeVisible()
    expect(activity()).toBeNull()
  })
})

describe('redrawing an open conversation', () => {
  /** How many messages were drawn since last asked: each writes its time whenever it is. */
  const drawn = () => { const count = vi.mocked(formatConversationTimestamp).mock.calls.length; vi.mocked(formatConversationTimestamp).mockClear(); return count }
  const type = async (text: string) => {
    const editor = screen.getByLabelText('Room message')
    editor.focus()
    await act(async () => { fireEvent.paste(editor, { clipboardData: { getData: (kind: string) => kind === 'text/plain' ? text : '', types: ['text/plain'], items: [], files: [] } }) })
    await pass(50)
  }
  afterEach(() => { vi.unstubAllEnvs() })

  it('leaves every message as it is while a reply grows, while typing and when a page says nothing new', async () => {
    let grow!: (turn: RunTurn) => void
    vi.mocked(runsApi.streamTurn).mockImplementation((_run, options) => { grow = options.onTurn; return new Promise(() => {}) })
    vi.mocked(runsApi.get).mockImplementation(async id => run({ id, status: 'running', ended_at: null }))
    newest = [msg('m1', 'First message'), msg('m2', 'Second message'), msg('ask', 'Write it', { metadata_json: { run_ids: ['live'] } })]
    await open()
    expect(drawn()).toBeGreaterThanOrEqual(3)

    for (const text of ['Once', 'Once upon', 'Once upon a time']) {
      act(() => grow(turn({ run_id: 'live', state: 'working', parts: [{ type: 'text', index: 0, text }] })))
      expect(screen.getByText(text)).toBeVisible()
    }
    await type('A question')
    expect(screen.getByLabelText('Room message')).toHaveTextContent('A question')
    // The whole page is sent again under another revision, every message as it was.
    vi.mocked(roomsApi.messages).mockImplementationOnce(async () => ({
      items: structuredClone(newest), conversation: { id: 'c1' } as never, revision: 'another', task_group_ids: [], limit: 50, offset: 0,
    }))
    await announce()
    expect(drawn()).toBe(0)

    newest = newest.map(item => item.id === 'm1' ? { ...item, content: 'First message, edited' } : item)
    await announce()
    expect(screen.getByText('First message, edited')).toBeVisible()
    expect(drawn()).toBe(1)
  })

  it('names each clone alike in the card of what was handed over and the activity strip, and draws no message for it', async () => {
    const clone = (id: string, second: number, more: Partial<Run> = {}) => run({ id, agent_id: 'claude', instructed_by_agent_id: 'claude', delegation_id: `d-${id}`,
      parent_run_id: 'turn', created_at: `2026-11-25T00:00:0${second}Z`, ...more })
    const late = deferred<Run>()
    const runs: Record<string, Run> = {
      turn: run({ id: 'turn', agent_id: 'claude', status: 'running', ended_at: null, created_at: '2026-11-25T00:00:00Z' }),
      second: clone('second', 2), third: clone('third', 3, { status: 'running', ended_at: null }),
    }
    let grow!: (turn: RunTurn) => void
    vi.mocked(runsApi.streamTurn).mockImplementation((id, options) => { if (id === 'third') grow = options.onTurn; return new Promise(() => {}) })
    vi.mocked(runsApi.get).mockImplementation(id => id === 'first' ? late.promise : Promise.resolve(runs[id]!))
    newest = [msg('m1', 'First message'), msg('ask', 'Split it', { metadata_json: { run_ids: ['turn'], delegated_run_ids: ['first', 'second', 'third'] } }),
      msg('done', 'My part is done', { role: 'assistant', user_id: null, sender_agent_id: 'claude', run_id: 'second', metadata_json: { status: 'succeeded' } })]
    const members = { ...detail, agent_members: [{ agent_id: 'claude', agent_name: 'Claude', role: 'manager', status: 'active' }] } as unknown as RoomDetail
    render(<MemoryRouter><ConversationSurface roomId="room-a" conversationId="c1" spaceId="space-a" variant="panel" detail={members} /></MemoryRouter>)
    await pass(50)
    const named = (text: string | null) => text!.match(/Claude( · clone \d)?/)![0]
    const names = () => ({
      card: Object.fromEntries([...document.querySelectorAll('[data-delegated-run]')].map(row => [row.getAttribute('data-delegated-run'), named(row.textContent)])),
      strip: within(screen.getByRole('status', { name: 'Current activity' })).getAllByRole('listitem').map(item => named(item.textContent)).sort(),
    })
    expect(names()).toEqual({ card: { second: 'Claude · clone 1', third: 'Claude · clone 2' }, strip: ['Claude', 'Claude · clone 2'] })
    drawn()
    act(() => grow(turn({ run_id: 'third', state: 'working', parts: [{ type: 'text', index: 0, text: 'Working on it' }] })))
    expect(screen.getByText('Working on it')).toBeVisible()
    expect(drawn()).toBe(0)
    await act(async () => late.resolve(clone('first', 1)))
    await pass(50)
    expect(names()).toEqual({ card: { first: 'Claude · clone 1', second: 'Claude · clone 2', third: 'Claude · clone 3' }, strip: ['Claude', 'Claude · clone 3'] })
    // What they did is read in the card, so no message is drawn again.
    expect(drawn()).toBe(0)
  })

  it('dates its messages anew when the day ends and when the reader moves to another time zone', async () => {
    vi.stubEnv('TZ', 'UTC')
    vi.setSystemTime(new Date('2026-11-25T23:59:30Z'))
    newest = [msg('m1', 'First message', { created_at: '2026-11-25T20:00:00Z' })]
    await open()
    expect(screen.getByText('8:00 PM')).toBeVisible()
    await pass(31_000)
    expect(screen.getByText('yesterday · 8:00 PM')).toBeVisible()
    vi.stubEnv('TZ', 'Asia/Shanghai')
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(screen.getByText('4:00 AM')).toBeVisible()
  })
})

describe('what is read of a discussion', () => {
  let visibility: { mockReturnValue: (state: DocumentVisibilityState) => unknown; mockRestore: () => void }
  const comeBack = () => act(async () => {
    for (const state of ['hidden', 'visible'] as const) { visibility.mockReturnValue(state); document.dispatchEvent(new Event('visibilitychange')) }
  })
  const at = (minute: number) => `2026-11-25T00:${String(minute).padStart(2, '0')}:00Z`
  const record = (minute: number, more: Partial<RoomDiscussion> = {}): RoomDiscussion => ({
    id: 'd1', room_id: 'room-a', session_id: 'c1', kind: 'explicit', shape: 'open', status: 'closed', stop_reason: null, topic: 'Pick a database',
    opened_by_user_id: 'user', origin_message_id: 'm2', participant_agent_ids: [], round_cap: 3, rounds_used: 1, round_base: 0, turns_used: 0,
    spend_cap_usd: 9, spend_usd: 0, held_mentions: [], conclusion_message_id: null, quota_override_by_user_id: null, created_at: at(0), updated_at: at(minute), ...more,
  })
  const detailed = (discussion: RoomDiscussion, spent: number, runs: string[] = []): RoomDiscussionDetail => ({
    discussion, waves: runs.length ? [{ wave: 1, group_id: 'g', trigger_message_id: 'hidden', run_ids: runs, closing: false }] : [],
    usage: { priced_usd: spent, subscription: [] }, quota_hold: null,
  } as unknown as RoomDiscussionDetail)
  const listed = (...items: RoomDiscussion[]) => vi.mocked(roomsApi.discussions).mockResolvedValue({ items })
  const lists = () => vi.mocked(roomsApi.discussions).mock.calls.length
  const details = () => vi.mocked(roomsApi.discussion).mock.calls
  const spent = (usd: number) => screen.queryByText(new RegExp(`\\$${usd}\\.00 of`))
  /** The next read answers when told to, and takes no notice of being cancelled. */
  const held = () => { const reply = deferred<RoomDiscussionDetail>(); vi.mocked(roomsApi.discussion).mockReturnValueOnce(reply.promise); return reply }
  const rounds = async (count: number) => { for (let index = 0; index < count; index++) await pass(21_000) }
  const asking = { discussion_id: 'd1' } as Partial<RoomMessage>
  beforeEach(() => { visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible'); newest = [msg('m2', 'Question', asking)] })
  afterEach(() => { visibility.mockRestore() })

  /** Opens on a page without the discussion, which the next round brings. */
  const roundBringsIt = async () => { const page = newest; newest = [msg('m1', 'First message')]; await open(); newest = page; await pass(21_000) }

  it('reads the detail of an ended one again when the round reading it was ended, and once only when it is held', async () => {
    listed(record(5))
    const hung = held()
    await roundBringsIt()
    expect(details()).toHaveLength(1)
    const later = held()
    await comeBack()
    expect((details()[0]![3] as { signal: AbortSignal }).signal.aborted).toBe(true)
    expect(details()).toHaveLength(2)
    // The late answer of the round that was ended has no say, before and after the new one.
    await act(async () => hung.resolve(detailed(record(5), 1)))
    expect(spent(1)).toBeNull()
    await act(async () => later.resolve(detailed(record(5), 2)))
    expect(spent(2)).toBeInTheDocument()
    const before = lists()
    await rounds(3)
    expect([details().length, lists()]).toEqual([2, before])
  })

  it('reads the detail again after a failure, and after one that never answered, whoever asked', async () => {
    listed(record(5))
    vi.mocked(roomsApi.discussion).mockRejectedValueOnce(new ApiRequestError('Unavailable', 503))
    await open()
    expect(details()).toHaveLength(1)
    held()
    await pass(5_000)
    expect(details()).toHaveLength(2)
    vi.mocked(roomsApi.discussion).mockResolvedValue(detailed(record(5), 3))
    await pass(26_000)
    expect(details()).toHaveLength(3)
    expect(spent(3)).toBeInTheDocument()
    await rounds(2)
    expect(details()).toHaveLength(3)
  })

  it('does not ask twice while the detail it waits for is out, and lets an opening read land', async () => {
    listed(record(5))
    const slow = held()
    await open()
    await announce(); await comeBack(); await announce()
    expect(details()).toHaveLength(1)
    await act(async () => slow.resolve(detailed(record(5), 4)))
    expect(spent(4)).toBeInTheDocument()
  })

  it('asks for a later version beside a slow read of an earlier one, which then changes nothing', async () => {
    listed(record(5, { status: 'active' }))
    const slow = held()
    await open()
    listed(record(6))
    vi.mocked(roomsApi.discussion).mockResolvedValue(detailed(record(6), 6))
    await announce()
    expect(details()).toHaveLength(2)
    expect(spent(6)).toBeInTheDocument()
    await act(async () => slow.resolve(detailed(record(5, { status: 'active' }), 5)))
    expect(spent(6)).toBeInTheDocument()
    expect(screen.queryByText(/In progress/)).toBeNull()
    const before = lists()
    await rounds(2)
    expect([details().length, lists()]).toEqual([2, before])
  })

  it('brings nothing back through a command that answers after the conversation was refused', async () => {
    listed(record(5, { status: 'active' }))
    vi.mocked(roomsApi.discussion).mockResolvedValue(detailed(record(5, { status: 'active' }), 1))
    await open()
    const stopped = deferred<Awaited<ReturnType<typeof roomsApi.stopDiscussion>>>()
    vi.mocked(roomsApi.stopDiscussion).mockReturnValueOnce(stopped.promise)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Stop' })) })
    vi.mocked(roomsApi.messages).mockRejectedValue(new ApiRequestError('Not found', 404))
    await announce()
    expect(screen.queryByText(/In progress/)).toBeNull()
    await act(async () => stopped.resolve({ id: 'd1', room_id: 'room-a', session_id: 'c1', discussion_id: 'd1', space_id: 'space-a' } as never))
    expect(details()).toHaveLength(1)
    expect(spent(1)).toBeNull()
  })

  it.each(['was cancelled', 'failed'])('reads the Run of a hidden wave again when its read %s, and the discussion not', async how => {
    listed(record(5))
    vi.mocked(roomsApi.discussion).mockResolvedValue(detailed(record(5), 1, ['wave']))
    const asked = () => vi.mocked(runsApi.get).mock.calls.filter(([id]) => id === 'wave')
    vi.mocked(runsApi.get).mockImplementationOnce(() => how === 'failed' ? Promise.reject(new ApiRequestError('Unavailable', 503)) : new Promise(() => {}))
    vi.mocked(runsApi.get).mockImplementation(async id => run({ id, status: 'running', ended_at: null }))
    await roundBringsIt()
    expect(asked()).toHaveLength(1)
    expect(screen.queryByRole('status', { name: 'Current activity' })).toBeNull()
    if (how === 'failed') await pass(5_000); else await comeBack()
    expect(asked()).toHaveLength(2)
    expect(screen.getByRole('status', { name: 'Current activity' })).toBeVisible()
    expect(details()).toHaveLength(1)
  })

  it('reads one the list leaves out by its id, until its detail is held', async () => {
    vi.mocked(roomsApi.discussion).mockRejectedValueOnce(new ApiRequestError('Unavailable', 503)).mockResolvedValue(detailed(record(5), 2))
    await open()
    await pass(5_000)
    expect(spent(2)).toBeInTheDocument()
    const before = lists()
    await rounds(2)
    expect([details().length, lists()]).toEqual([2, before])
  })

  it('withdraws one that is refused and asks for it again only when something newer is known of it', async () => {
    const active = (minute: number) => record(minute, { status: 'active' })
    listed(active(5))
    vi.mocked(roomsApi.discussion).mockResolvedValueOnce(detailed(active(5), 1))
    await open()
    expect(spent(1)).toBeInTheDocument()
    expect(screen.getByText(/In progress/)).toBeInTheDocument()
    // Two rounds at once: the one asked for before the refusal goes with it, its list and its detail.
    listed(active(6))
    const earlier = held()
    await pass(21_000)
    const list = deferred<{ items: RoomDiscussion[] }>()
    vi.mocked(roomsApi.discussions).mockReturnValueOnce(list.promise)
    vi.mocked(roomsApi.stopDiscussion).mockResolvedValue({ id: 'd1', room_id: 'room-a', session_id: 'c1', discussion_id: 'd1', space_id: 'space-a' } as never)
    vi.mocked(roomsApi.discussion).mockRejectedValue(new ApiRequestError('Not found', 404))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Stop' })) })
    expect(details()).toHaveLength(3)
    await act(async () => { earlier.resolve(detailed(active(6), 2)); list.resolve({ items: [active(6)] }) })
    expect([spent(1), spent(2), screen.queryByText(/In progress/)]).toEqual([null, null, null])
    expect(screen.getAllByText('Question').length).toBeGreaterThan(0)
    const refused = lists()
    await rounds(3); await comeBack()
    expect([details().length, lists()]).toEqual([3, refused])

    listed(active(9))
    vi.mocked(roomsApi.discussion).mockResolvedValue(detailed(active(9), 5))
    newest = [...newest, msg('m3', 'Reply', { ...asking, created_at: at(8) })]
    await announce()
    expect(spent(5)).toBeInTheDocument()
  })

  describe('beside another one at work', () => {
    const refusal = new ApiRequestError('Not found', 404), outage = new ApiRequestError('Unavailable', 503)
    const other = (minute: number) => record(minute, { id: 'd2', status: 'active', topic: 'Other', origin_message_id: 'm3', spend_cap_usd: 7 })
    const otherSpent = (usd: number) => screen.queryByText(new RegExp(`\\$${usd}\\.00 of \\$7`))
    const of = (id: string) => details().filter(call => call[2] === id).length
    /** What each read of the ended one brings, the last of them from then on. */
    let answers: (RoomDiscussionDetail | Error)[]
    let otherNow: RoomDiscussionDetail
    const slowList = () => { const reply = deferred<{ items: RoomDiscussion[] }>(); vi.mocked(roomsApi.discussions).mockReturnValueOnce(reply.promise); return reply }
    const say = (id: string, minute: number, more: Partial<RoomMessage> = asking) => { newest = [...newest, msg(id, `Message ${id}`, { created_at: at(minute), ...more })] }
    const notice = (id: string, minute: number) => say(id, minute, { role: 'system', metadata_json: {
      room_display: 'system_notice', discussion_notice: { discussion_id: 'd1', kind: 'failed', reason: 'could not continue', agent_ids: [] } } as never })
    beforeEach(() => {
      newest = [...newest, msg('m3', 'Another', { discussion_id: 'd2' })]
      listed(record(5), other(5))
      answers = [detailed(record(5), 1)]; otherNow = detailed(other(5), 11)
      vi.mocked(roomsApi.discussion).mockImplementation(async (_room, _conversation, id) => {
        if (id === 'd2') return otherNow
        const answer = answers.length > 1 ? answers.shift()! : answers[0]!
        if (answer instanceof Error) throw answer
        return answer
      })
    })

    it.each(['stays refused', 'would be answered again'])('lets a refused one be, also when a list asked for before lands and it %s', async then => {
      answers = [outage, refusal, then === 'stays refused' ? refusal : detailed(record(5), 3)]
      await open()
      expect(of('d1')).toBe(1)
      const list = slowList()
      await announce()
      expect(of('d1')).toBe(2)
      await act(async () => list.resolve({ items: [record(5), other(5)] }))
      expect(of('d1')).toBe(2)
      // Neither the other one moving nor a later record in its list says that this one may be read again.
      listed(record(30), other(6)); otherNow = detailed(other(6), 12)
      await rounds(3); await comeBack()
      expect(of('d1')).toBe(2)
      expect(spent(3)).toBeNull()
      expect(otherSpent(12)).toBeInTheDocument()

      answers = [detailed(record(30), 4)]
      say('m4', 8)
      await announce()
      expect(of('d1')).toBe(3)
      expect(spent(4)).toBeInTheDocument()
      await rounds(2)
      expect(of('d1')).toBe(3)
    })

    it('goes by the messages alone, and is not asked for again by those a later refusal had already judged', async () => {
      // The record is dated long after what is said, before and after.
      listed(record(30), other(5)); answers = [refusal]
      await open()
      expect(of('d1')).toBe(1)
      for (const [id, minute] of [['m4', 8], ['m5', 9]] as const) {
        const before = of('d1')
        say(id, minute)
        await announce(); await rounds(2)
        expect(of('d1')).toBe(before + 1)
      }
      newest = newest.slice(0, -1)
      await announce(); await rounds(2)
      expect(of('d1')).toBe(3)
    })

    it('reads one that failed again in the next round, not when the list of the same or an earlier round lands', async () => {
      answers = [outage]
      await open()
      const earlier = slowList()
      await announce()
      expect(of('d1')).toBe(2)
      const same = slowList()
      await comeBack()
      expect(of('d1')).toBe(3)
      await act(async () => { earlier.resolve({ items: [record(5), other(5)] }); same.resolve({ items: [record(5), other(5)] }) })
      expect(of('d1')).toBe(3)
      answers = [detailed(record(5), 2)]
      await pass(5_000)
      expect(of('d1')).toBe(4)
      expect(spent(2)).toBeInTheDocument()
      await rounds(2)
      expect(of('d1')).toBe(4)
    })

    it('takes a later version of an ended one from the list the other one is read with', async () => {
      await open()
      expect(spent(1)).toBeInTheDocument()
      listed(record(6), other(6)); answers = [detailed(record(6), 2)]; otherNow = detailed(other(6), 13)
      await announce(); await rounds(2)
      expect([of('d1'), of('d2')]).toEqual([2, 2])
      expect(spent(2)).toBeInTheDocument()
      expect(otherSpent(13)).toBeInTheDocument()
    })

    it('asks once more when something was said while the refused request was out', async () => {
      const slow = held()
      newest = [msg('m2', 'Question', asking)]; listed(record(5))
      await open()
      expect(of('d1')).toBe(1)
      say('m4', 4)
      await announce()
      expect(of('d1')).toBe(1)
      await act(async () => slow.reject(refusal))
      answers = [refusal]
      await pass(5_000); await rounds(3)
      expect(of('d1')).toBe(2)
    })

    it('counts a notice that names it as said of it', async () => {
      newest = [msg('m3', 'Another', { discussion_id: 'd2' })]
      notice('n1', 1)
      answers = [refusal]
      await open(); await rounds(2)
      expect(of('d1')).toBe(1)
      listed(record(8)); answers = [detailed(record(8), 2)]
      newest = newest.slice(1); notice('n2', 8)
      await announce()
      expect(spent(2)).toBeInTheDocument()
      const before = lists()
      await rounds(2)
      expect(lists()).toBe(before)
      // Ended and read, it is asked about again when a later notice says that it moved.
      listed(record(9)); answers = [detailed(record(9), 3)]
      notice('n3', 9)
      await announce()
      expect(spent(3)).toBeInTheDocument()
      expect(of('d1')).toBe(3)
    })

    it('is not brought back by a command that was under way when it was refused', async () => {
      newest = [msg('m2', 'Question', asking)]
      const active = record(5, { status: 'active' })
      listed(active); answers = [detailed(active, 1)]
      await open()
      const stopped = deferred<Awaited<ReturnType<typeof roomsApi.stopDiscussion>>>()
      vi.mocked(roomsApi.stopDiscussion).mockReturnValueOnce(stopped.promise)
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Stop' })) })
      listed(record(6, { status: 'active' })); answers = [refusal, detailed(record(7), 2)]
      await announce()
      expect(of('d1')).toBe(2)
      await act(async () => stopped.resolve({ id: 'd1', room_id: 'room-a', session_id: 'c1', discussion_id: 'd1', space_id: 'space-a' } as never))
      await rounds(2)
      expect(of('d1')).toBe(2)
      expect(spent(2)).toBeNull()
    })
  })

  describe('as its record moves on', () => {
    const active = (minute: number) => record(minute, { status: 'active' })
    const refusal = new ApiRequestError('Not found', 404)
    const asked = (id: string) => vi.mocked(runsApi.get).mock.calls.filter(([run]) => run === id)
    const signalOf = (call: readonly unknown[]) => (call.at(-1) as { signal: AbortSignal }).signal
    const working = (id: string) => run({ id, status: 'running', ended_at: null })
    const strip = () => screen.queryByRole('status', { name: 'Current activity' })
    beforeEach(() => { vi.mocked(runsApi.get).mockReset().mockImplementation(async id => working(id)) })

    it('takes no detail that is behind the record, also before the present one has answered', async () => {
      listed(active(5))
      const delayed = held()
      await open()
      listed(record(6))
      const current = held()
      await announce()
      await act(async () => delayed.resolve(detailed(active(5), 5, ['obsolete-wave'])))
      expect(spent(5)).toBeNull()
      expect(asked('obsolete-wave')).toHaveLength(0)
      expect(screen.queryByText(/In progress/)).toBeNull()
      await act(async () => current.resolve(detailed(record(6), 6, ['wave'])))
      expect(spent(6)).toBeInTheDocument()
      expect(asked('wave')).toHaveLength(1)
      const before = lists()
      await rounds(2)
      expect([details().length, lists()]).toEqual([2, before])
    })

    it('reads again soon when the answer was behind the record, until one is not', async () => {
      listed(record(6))
      vi.mocked(roomsApi.discussion).mockResolvedValueOnce(detailed(record(5), 5)).mockResolvedValue(detailed(record(6), 6))
      await open()
      expect(details()).toHaveLength(1)
      expect(spent(5)).toBeNull()
      await pass(5_000)
      expect(details()).toHaveLength(2)
      expect(spent(6)).toBeInTheDocument()
      await rounds(2)
      expect(details()).toHaveLength(2)
    })

    it('shows what it cost only beside the record that was read for, and its Runs throughout', async () => {
      listed(active(5))
      vi.mocked(roomsApi.discussion).mockResolvedValueOnce(detailed(active(5), 1, ['wave']))
      await open()
      expect(spent(1)).toBeInTheDocument()
      listed(active(6))
      const next = held()
      await announce()
      expect(spent(1)).toBeNull()
      expect(strip()).toBeVisible()
      expect(vi.mocked(runsApi.streamTurn).mock.calls).toHaveLength(1)
      expect(signalOf(vi.mocked(runsApi.streamTurn).mock.calls[0]!.slice(0, 2)).aborted).toBe(false)
      await act(async () => next.resolve(detailed(active(6), 2, ['wave', 'next-wave'])))
      expect(spent(2)).toBeInTheDocument()
      // Once with the opening and once with the round, which asked for the new one alone when the detail named it.
      expect([asked('wave').length, asked('next-wave').length]).toEqual([2, 1])
    })

    it.each(['a later version', 'a refusal'])('takes %s from before a Stop for nothing, and what the Stop itself reads for the answer', async early => {
      listed(active(5))
      vi.mocked(roomsApi.discussion).mockResolvedValueOnce(detailed(active(5), 1))
      await open()
      listed(active(6))
      const before = held()
      await announce()
      vi.mocked(roomsApi.stopDiscussion).mockResolvedValue({ id: 'd1', room_id: 'room-a', session_id: 'c1', discussion_id: 'd1', space_id: 'space-a' } as never)
      const own = held()
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Stop' })) })
      expect(details()).toHaveLength(3)
      await act(async () => { if (early === 'a refusal') before.reject(refusal); else before.resolve(detailed(active(7), 7, ['early'])) })
      expect(spent(7)).toBeNull()
      expect(asked('early')).toHaveLength(0)
      const stopped = record(8, { status: 'stopped' })
      listed(stopped)
      await act(async () => own.resolve(detailed(stopped, 8)))
      await pass(50)
      expect(spent(8)).toBeInTheDocument()
      expect(screen.getByText(/Stopped/)).toBeInTheDocument()
      await rounds(2)
      expect(details()).toHaveLength(3)
    })

    it('ends every read of the Runs only a refused one named, and takes nothing of them any more', async () => {
      listed(active(5))
      vi.mocked(roomsApi.discussion).mockResolvedValueOnce(detailed(active(5), 1, ['wave'])).mockRejectedValue(refusal)
      // None of them takes notice of being cancelled.
      const late: ReturnType<typeof deferred<Run>>[] = []
      vi.mocked(runsApi.get).mockImplementation(() => { const reply = deferred<Run>(); late.push(reply); return reply.promise })
      await open()
      expect(asked('wave')).toHaveLength(1)
      listed(active(6))
      await announce()
      expect(spent(1)).toBeNull()
      expect(asked('wave')).toHaveLength(2)
      expect(asked('wave').map(call => signalOf(call).aborted)).toEqual([true, true])
      const pages = pageReads().length
      await act(async () => { for (const reply of late) reply.resolve(working('wave')) })
      expect(strip()).toBeNull()
      // Ended on purpose, they are no failed reads: the next check is not hurried.
      await pass(10_000)
      expect(pageReads()).toHaveLength(pages)
      await rounds(2); await comeBack()
      expect(asked('wave')).toHaveLength(2)
    })

    it('lets go of the Runs it showed, with their turns, when it is refused, and shows them again when it is opened anew', async () => {
      listed(active(5))
      vi.mocked(roomsApi.discussion).mockResolvedValueOnce(detailed(active(5), 1, ['live', 'over'])).mockRejectedValueOnce(refusal)
      vi.mocked(runsApi.get).mockImplementation(async id => id === 'live' ? working(id) : run({ id }))
      vi.mocked(runsApi.streamTurn).mockImplementation((id, options) => {
        options.onTurn(turn({ run_id: id, state: 'working', parts: [{ type: 'text', index: 0, text: 'Work going on' }] })); return new Promise(() => {}) })
      const lateTurn = deferred<RunTurn>()
      vi.mocked(runsApi.turn).mockReturnValueOnce(lateTurn.promise)
      await open()
      expect(screen.getByText('Work going on')).toBeVisible()
      const stream = vi.mocked(runsApi.streamTurn).mock.calls[0]!, reading = vi.mocked(runsApi.turn).mock.calls[0]!
      listed(active(6))
      await announce()
      expect([signalOf(stream.slice(0, 2)).aborted, signalOf(reading.slice(0, 2)).aborted]).toEqual([true, true])
      const before = [asked('live').length, asked('over').length]
      await act(async () => {
        stream[1].onTurn(turn({ run_id: 'live', state: 'working', parts: [{ type: 'text', index: 0, text: 'Work going on' }] }))
        lateTurn.resolve(turn({ run_id: 'over', state: 'done', parts: [{ type: 'text', index: 0, text: 'Work done' }] }))
      })
      await rounds(2)
      expect([screen.queryByText('Work going on'), screen.queryByText('Work done'), strip()]).toEqual([null, null, null])
      expect([asked('live').length, asked('over').length]).toEqual(before)

      listed(active(9))
      vi.mocked(roomsApi.discussion).mockResolvedValue(detailed(active(9), 2, ['live']))
      newest = [...newest, msg('m3', 'Reply', { ...asking, created_at: at(8) })]
      await announce()
      expect(strip()).toBeVisible()
      expect(screen.getByText('Work going on')).toBeVisible()
    })

    it.each(['a message', 'the page', 'a message later on'])('goes on with a Run that %s names too when the discussion is refused', async source => {
      listed(active(5))
      vi.mocked(roomsApi.discussion).mockResolvedValueOnce(detailed(active(5), 1, ['shared', 'wave'])).mockRejectedValue(refusal)
      const naming = msg('ask', 'Do it', { metadata_json: { run_ids: ['shared'] } })
      if (source === 'a message') newest = [naming, ...newest]
      if (source === 'the page') {
        const answer = vi.mocked(roomsApi.messages).getMockImplementation()!
        vi.mocked(roomsApi.messages).mockImplementation(async (...args) => ({ ...await answer(...args), active_run_ids: ['shared'] }))
      }
      await open()
      expect([asked('shared').length, asked('wave').length]).toEqual([1, 1])
      if (source === 'a message later on') newest = [naming, ...newest]
      listed(active(6))
      const reply = deferred<Run>()
      vi.mocked(runsApi.get).mockImplementation(id => id === 'shared' ? reply.promise : new Promise(() => {}))
      await announce()
      // One read each, whoever names it.
      expect([asked('shared').length, asked('wave').length]).toEqual([2, 2])
      expect([signalOf(asked('shared')[1]!).aborted, signalOf(asked('wave')[1]!).aborted]).toEqual([false, true])
      await act(async () => reply.resolve(working('shared')))
      expect(within(strip()!).getAllByRole('button', { name: /^Stop / })).toHaveLength(1)
      await rounds(1)
      expect(asked('shared').length).toBeGreaterThan(2)
      expect(asked('wave')).toHaveLength(2)
    })
  })

  describe('that only older messages name', () => {
    const full = (from: string) => Array.from({ length: 50 }, (_, index) => msg(`${from}${index}`, `${from} ${index}`))
    const loadOlder = async () => { await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Load older' })) }); await pass(50) }
    beforeEach(() => { newest = full('new'); older = [msg('m2', 'Question', asking)]; listed(record(5)) })

    it.each(['failed', 'never answered'])('reads its detail again when that %s, until it is held', async how => {
      await open()
      if (how === 'failed') vi.mocked(roomsApi.discussion).mockRejectedValueOnce(new ApiRequestError('Unavailable', 503))
      else held()
      await loadOlder()
      expect(details()).toHaveLength(1)
      vi.mocked(roomsApi.discussion).mockResolvedValue(detailed(record(5), 2))
      await pass(how === 'failed' ? 5_000 : 41_000)
      expect(details()).toHaveLength(2)
      expect(spent(2)).toBeInTheDocument()
      const before = lists()
      await rounds(3)
      expect([details().length, lists()]).toEqual([2, before])
    })

    it('lets it be once those messages have left the screen', async () => {
      await open()
      vi.mocked(roomsApi.discussion).mockRejectedValue(new ApiRequestError('Unavailable', 503))
      await loadOlder()
      expect(details()).toHaveLength(1)
      newest = full('later')
      await announce(); await rounds(2)
      expect(screen.queryByText('Question')).toBeNull()
      expect(details()).toHaveLength(1)
    })

    it.each(['left', 'is still there'])('goes by the messages on screen when a slow list lands and the one naming it %s', async then => {
      const other = msg('new0', 'new 0', { metadata_json: { run_ids: ['other'] } })
      newest = [other, ...full('new').slice(1)]
      listed(record(5, { status: 'active' }))
      vi.mocked(roomsApi.discussion).mockRejectedValueOnce(new ApiRequestError('Unavailable', 503)).mockResolvedValue(detailed(record(5), 2))
      let settle!: () => void
      vi.mocked(runsApi.get).mockReset().mockImplementation(async id => run({ id, status: 'running', ended_at: null }))
      vi.mocked(runsApi.streamTurn).mockImplementation((id, options) => { settle = () => options.onTurn(turn({ run_id: id, state: 'done' })); return new Promise(() => {}) })
      await open(); await loadOlder()
      expect(details()).toHaveLength(1)
      const slow = deferred<{ items: RoomDiscussion[] }>()
      vi.mocked(roomsApi.discussions).mockReturnValueOnce(slow.promise)
      await announce()
      expect(lists()).toBe(2)
      const request = vi.mocked(roomsApi.discussions).mock.calls[1]!.at(-1) as { signal: AbortSignal }
      if (then === 'left') newest = full('later')
      await act(async () => settle()); await pass(50)
      const left = then === 'left'
      expect(screen.queryAllByText('Question')).toHaveLength(left ? 0 : 1)
      expect(request.signal.aborted).toBe(left)
      await act(async () => slow.resolve({ items: [record(5, { status: 'active' })] }))
      expect(details()).toHaveLength(left ? 1 : 2)
      if (left) {
        await rounds(2)
        expect([details().length, lists()]).toEqual([1, 2])
        // Its messages back on screen, it is read like any other.
        await loadOlder()
        expect(details()).toHaveLength(2)
      }
      expect(spent(2)).toBeInTheDocument()
    })

    describe('and that come back while a list of before is still out', () => {
      const outage = new ApiRequestError('Unavailable', 503)
      const first = record(5, { status: 'active' }), other = record(5, { id: 'd2', status: 'active', topic: 'Other', origin_message_id: 'other', spend_cap_usd: 7 })
      const of = (id: string) => details().filter(call => call[2] === id).length
      const signalOfList = (index: number) => (vi.mocked(roomsApi.discussions).mock.calls[index]!.at(-1) as { signal: AbortSignal }).signal
      const slowList = () => { const reply = deferred<{ items: RoomDiscussion[] }>(); vi.mocked(roomsApi.discussions).mockReturnValueOnce(reply.promise); return reply }
      /** What the first one's detail brings from here on. */
      let answer: RoomDiscussionDetail | Error
      /** The page starts over with one that still names the other discussion, or not, though a round is still out. */
      let settle: () => void
      const startOver = async (from: string, more: Partial<RoomMessage> = { discussion_id: 'd2' }) => {
        newest = full(from).map((message, index) => index ? message : { ...message, ...more, metadata_json: { run_ids: ['other'] } })
        await act(async () => settle()); await pass(50)
      }
      beforeEach(() => {
        answer = outage
        vi.mocked(runsApi.get).mockReset().mockImplementation(async id => run({ id, status: 'running', ended_at: null }))
        vi.mocked(runsApi.streamTurn).mockImplementation((id, options) => { settle = () => options.onTurn(turn({ run_id: id, state: 'done' })); return new Promise(() => {}) })
        vi.mocked(roomsApi.discussion).mockImplementation(async (_room, _conversation, id) => {
          if (id === 'd2') return detailed(other, 1)
          if (answer instanceof Error) throw answer
          return answer
        })
        newest = full('new').map((message, index) => index ? message : { ...message, discussion_id: 'd2', metadata_json: { run_ids: ['other'] } })
        listed(first, other)
      })
      /** Opens it with both on screen, the first unread, and a list for the two of them out. The first then leaves. */
      const leaveMeanwhile = async () => {
        await open(); await loadOlder()
        expect([of('d1'), of('d2')]).toEqual([1, 1])
        const old = slowList(), asked = lists()
        await announce()
        expect(lists()).toBe(asked + 1)
        await startOver('later')
        expect(screen.queryByText('Question')).toBeNull()
        expect(signalOfList(asked).aborted).toBe(false)
        return { old, asked }
      }

      it.each(['a refusal', 'an earlier answer'])('is not read for that list, which would bring %s, but for the one it asks for itself', async early => {
        const { old } = await leaveMeanwhile()
        const own = slowList()
        await loadOlder()
        expect(screen.getByText('Question')).toBeVisible()
        answer = early === 'a refusal' ? new ApiRequestError('Not found', 404) : detailed(first, 1)
        await act(async () => old.resolve({ items: [record(6, { status: 'active' }), record(6, { ...other, updated_at: at(6) })] }))
        expect(of('d1')).toBe(1)
        // The other one never left: the later version this list has of it is read as ever.
        expect(of('d2')).toBe(2)

        answer = detailed(first, 2)
        await act(async () => own.resolve({ items: [first, other] }))
        expect(of('d1')).toBe(2)
        expect(spent(2)).toBeInTheDocument()
        await rounds(1)
        expect(spent(2)).toBeInTheDocument()
      })

      it('keeps what it has read for itself when that list brings a later version, which the next one does too', async () => {
        const ended = record(5), later = record(6), laterOther = record(6, { ...other, updated_at: at(6) })
        listed(ended, other)
        const { old } = await leaveMeanwhile()
        const before = of('d1')
        answer = detailed(ended, 2)
        await loadOlder()
        expect(of('d1')).toBe(before + 1)
        expect(spent(2)).toBeInTheDocument()
        await act(async () => old.resolve({ items: [later, laterOther] }))
        expect(of('d1')).toBe(before + 1)
        expect(spent(2)).toBeInTheDocument()
        listed(later, laterOther); answer = detailed(later, 3)
        await rounds(2)
        expect(of('d1')).toBe(before + 2)
        expect(spent(3)).toBeInTheDocument()
      })

      describe('says nothing of it to the composer either', () => {
        /** Whether the next message would join a discussion here. */
        const joins = () => screen.queryByRole('button', { name: 'Current discussion' }) !== null
        const closed = record(6, { ...other, status: 'closed', updated_at: at(6) })
        const atWork = record(7, { status: 'active' })
        /** The first left before anything was known of it, and the other one has ended. */
        const leaveUnknown = async () => {
          listed(other)
          await open(); await loadOlder()
          const old = slowList()
          await announce()
          listed(closed)
          await startOver('later')
          expect([screen.queryByText('Question'), joins()]).toEqual([null, false])
          return old
        }

        it('whether it lands while the first is off the screen or once it is back', async () => {
          const old = await leaveUnknown()
          await act(async () => old.resolve({ items: [atWork, closed] }))
          expect(joins()).toBe(false)
          const next = slowList()
          await loadOlder()
          expect(joins()).toBe(false)
          await act(async () => next.resolve({ items: [record(8), closed] }))
          expect(joins()).toBe(false)
        })

        it('while what it says of the other one counts, and what a list asked for since says of the first', async () => {
          const old = await leaveUnknown()
          // Off the screen the first may still be joined: a list asked for since it left, for yet another one, says so.
          const since = slowList()
          newest = newest.map((message, index) => index === 1 ? { ...message, discussion_id: 'd3' } : message)
          await announce()
          const before = of('d2')
          await act(async () => old.resolve({ items: [atWork, record(9, { ...other, status: 'closed', updated_at: at(9) })] }))
          expect(joins()).toBe(false)
          expect(of('d2')).toBeGreaterThan(before)
          await act(async () => since.resolve({ items: [atWork, closed] }))
          expect(joins()).toBe(true)
        })
      })

      it.each(['still off the screen', 'back'])('keeps the one that can be joined as it was read, when that list says less of it %s', async where => {
        // Known and at work when it left. What the list of before says of it does not count, later version or not.
        const { old } = await leaveMeanwhile()
        const current = screen.getByRole('button', { name: 'Current discussion' })
        const own = where === 'back' ? slowList() : undefined
        if (own) await loadOlder()
        await act(async () => old.resolve({ items: [record(7), record(6, { ...other, status: 'closed', updated_at: at(6) })] }))
        expect(current).toBeInTheDocument()
        if (own) {
          await act(async () => own.resolve({ items: [record(8), record(6, { ...other, status: 'closed', updated_at: at(6) })] }))
          expect(current).not.toBeInTheDocument()
        }
      })

      it('lets go of that list once the other one has left too, and not of its own', async () => {
        const { old, asked } = await leaveMeanwhile()
        const own = slowList(), its = lists()
        await loadOlder()
        expect(lists()).toBe(its + 1)
        // The page goes on from the one before, without the message that named the other.
        answer = detailed(first, 2)
        await startOver('later', {})
        expect(screen.getByText('Question')).toBeVisible()
        expect([signalOfList(asked).aborted, signalOfList(its).aborted]).toEqual([true, false])
        const before = of('d1')
        await act(async () => old.resolve({ items: [first, other] }))
        expect(of('d1')).toBe(before)
        await act(async () => own.resolve({ items: [first, other] })); await pass(50)
        expect(spent(2)).toBeInTheDocument()
      })
    })

    it('ends the detail that is out with the messages, and reads it anew when they are back', async () => {
      await open()
      const slow = held()
      await loadOlder()
      newest = full('later')
      await announce()
      expect((details()[0]!.at(-1) as { signal: AbortSignal }).signal.aborted).toBe(true)
      const pages = pageReads().length
      await pass(10_000)
      expect(pageReads()).toHaveLength(pages)
      vi.mocked(roomsApi.discussion).mockResolvedValue(detailed(record(5), 2))
      await loadOlder()
      await act(async () => slow.resolve(detailed(record(5), 1)))
      expect(details()).toHaveLength(2)
      expect(spent(2)).toBeInTheDocument()
    })
  })

  describe('and the Runs it shares with what else is on screen', () => {
    const refusal = new ApiRequestError('Not found', 404)
    const active = (minute: number) => record(minute, { status: 'active' })
    const full = (from: string, first: Partial<RoomMessage> = {}) => Array.from({ length: 50 }, (_, index) => msg(`${from}${index}`, `${from} ${index}`, index ? {} : first))
    const gets = (id: string) => vi.mocked(runsApi.get).mock.calls.filter(([run]) => run === id)
    const signalOf = (call: readonly unknown[]) => (call.at(-1) as { signal: AbortSignal }).signal
    const streams = (id: string) => vi.mocked(runsApi.streamTurn).mock.calls.filter(([run]) => run === id).map(call => call[1] as { signal: AbortSignal })
    const working = (id: string) => run({ id, status: 'running', ended_at: null })
    const strip = () => screen.queryByRole('status', { name: 'Current activity' })
    const loadOlder = async () => { await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Load older' })) }); await pass(50) }
    /** What the page says is at work. */
    let atWork: string[]
    /** What each Run reads as. */
    let status: Record<string, Run['status']>
    const refused = async () => { listed(active(6)); vi.mocked(roomsApi.discussion).mockRejectedValue(refusal); await announce() }
    beforeEach(() => {
      atWork = []; status = {}
      const answer = vi.mocked(roomsApi.messages).getMockImplementation()!
      vi.mocked(roomsApi.messages).mockImplementation(async (...args) => {
        if (args[2]?.offset) return answer(...args)
        const page = await answer(args[0], args[1], { ...args[2], knownRevision: '' } as never)
        return { ...page, active_run_ids: [...atWork] }
      })
      vi.mocked(runsApi.get).mockReset().mockImplementation(async id => status[id] ? run({ id, status: status[id]! }) : working(id))
      listed(active(5))
      vi.mocked(roomsApi.discussion).mockResolvedValueOnce(detailed(active(5), 1, ['shared']))
      newest = full('new', asking)
      older = [msg('older', 'Read me', { metadata_json: { run_ids: ['shared'] } })]
    })

    it('goes on with one an older message names too, asks for it no more often, and lets it go with that message', async () => {
      await open()
      expect([gets('shared').length, streams('shared').length]).toEqual([1, 1])
      await loadOlder()
      expect([gets('shared').length, streams('shared').length]).toEqual([1, 1])
      await refused()
      expect(screen.getByText('Read me')).toBeVisible()
      expect(streams('shared').map(({ signal }) => signal.aborted)).toEqual([false])
      const before = gets('shared').length
      await rounds(2)
      expect(gets('shared')).toHaveLength(before + 2)
      expect(streams('shared')).toHaveLength(1)

      newest = full('later')
      await announce()
      expect(screen.queryByText('Read me')).toBeNull()
      expect(streams('shared')[0]!.signal.aborted).toBe(true)
      const after = gets('shared').length
      await rounds(2)
      expect([gets('shared').length, strip()]).toEqual([after, null])
    })

    it('has one an older message names follow the discussion again when the message is gone and the discussion is not', async () => {
      await open(); await loadOlder()
      // The page starts over with the discussion still in it.
      newest = full('later', asking)
      vi.mocked(roomsApi.discussion).mockResolvedValue(detailed(active(5), 1, ['shared']))
      await announce()
      expect(screen.queryByText('Read me')).toBeNull()
      expect(streams('shared').map(({ signal }) => signal.aborted)).toEqual([false])
      await refused()
      expect(streams('shared')[0]!.signal.aborted).toBe(true)
    })

    it('lets the Runs of a wave go when the messages of the discussion leave, and has them again when those are back', async () => {
      newest = full('new'); older = [msg('m2', 'Question', asking)]
      vi.mocked(roomsApi.discussion).mockResolvedValue(detailed(active(5), 1, ['shared']))
      await open(); await loadOlder()
      expect(streams('shared').map(({ signal }) => signal.aborted)).toEqual([false])
      newest = full('later')
      await announce()
      expect([streams('shared')[0]!.signal.aborted, strip()]).toEqual([true, null])
      const before = [gets('shared').length, details().length]
      await rounds(2)
      expect([gets('shared').length, details().length]).toEqual(before)
      await loadOlder()
      expect(streams('shared').map(({ signal }) => signal.aborted)).toEqual([true, false])
      expect(strip()).toBeVisible()
    })

    it.each([true, false])('follows one being cancelled closely only while something names it (an older message: %s)', async named => {
      status = { shared: 'cancelling' }
      await open()
      if (named) await loadOlder()
      const before = gets('shared').length
      await pass(2_900)
      expect(gets('shared').length).toBeGreaterThan(before + 2)
      await refused()
      const after = gets('shared').length
      await pass(2_900)
      if (named) expect(gets('shared').length).toBeGreaterThan(after + 2)
      else expect(gets('shared')).toHaveLength(after)
    })

    it('reads what older messages name once, and what has ended not again', async () => {
      older = [msg('older', 'Read me', { metadata_json: { run_ids: ['past', 'going'] } })]
      status = { past: 'succeeded' }
      await open(); await loadOlder()
      expect([gets('past').length, gets('going').length]).toEqual([1, 1])
      await rounds(2)
      expect([gets('past').length, gets('going').length]).toEqual([1, 3])
    })

    it.each(['failed', 'running'] as const)('reads the ending of one the page has at work no longer, and one that reads as %s then', async ending => {
      atWork = ['shared']
      await open(); await refused()
      expect(streams('shared').map(({ signal }) => signal.aborted)).toEqual([false])
      expect(within(strip()!).getAllByRole('button', { name: /^Stop / })).toHaveLength(1)
      atWork = []; status = { shared: ending }
      const before = gets('shared').length
      await announce()
      expect(gets('shared')).toHaveLength(before + 1)
      expect(strip()).toBeNull()
      await rounds(2)
      expect(gets('shared')).toHaveLength(before + 1)
      // A failure is accounted for beside the messages it happened beside; what only claims to go on is let go.
      expect(vi.mocked(runsApi.turn).mock.calls.filter(([id]) => id === 'shared')).toHaveLength(ending === 'failed' ? 1 : 0)
      expect(streams('shared')[0]!.signal.aborted).toBe(ending === 'running')
    })

    describe('after a Stop', () => {
      /** Everything a Run answers from here on, when told to. None of them takes notice of being cancelled. */
      const holdRuns = () => {
        const late: { id: string; reply: ReturnType<typeof deferred<Run>> }[] = []
        vi.mocked(runsApi.get).mockImplementation(id => { const reply = deferred<Run>(); late.push({ id, reply }); return reply.promise })
        return async (as: Run['status']) => act(async () => { for (const { id, reply } of late) reply.resolve(run({ id, status: as, ended_at: null })) })
      }
      const stop = () => act(async () => { fireEvent.click(within(strip()!).getByRole('button', { name: /^Stop / })) })

      it('ends its reread with the last thing that names the Run, and takes nothing of it', async () => {
        await open()
        const answer = holdRuns()
        await stop()
        expect(runsApi.requestStop).toHaveBeenCalledTimes(1)
        expect(gets('shared')).toHaveLength(2)
        await refused()
        expect(gets('shared').slice(1).map(call => signalOf(call).aborted)).toEqual([true, true])
        await answer('cancelling')
        expect(strip()).toBeNull()

        // Named again, it is read again: what is shown is that answer, not the one that came too late.
        vi.mocked(runsApi.get).mockImplementation(() => new Promise(() => {}))
        newest = [...newest.slice(1), msg('again', 'Again', { metadata_json: { run_ids: ['shared'] } })]
        const before = gets('shared').length
        await announce()
        expect(gets('shared')).toHaveLength(before + 1)
        expect(screen.queryByText(/is stopping/i)).toBeNull()
      })

      it.each(['an older message', 'the page'])('confirms it as ever while %s names the Run', async source => {
        if (source === 'the page') atWork = ['shared']
        await open()
        if (source === 'an older message') await loadOlder()
        const answer = holdRuns()
        await stop(); await refused()
        expect(signalOf(gets('shared')[1]!).aborted).toBe(false)
        await answer('cancelled')
        expect(strip()).toBeNull()
        const before = gets('shared').length
        atWork = []
        await rounds(1)
        expect(gets('shared')).toHaveLength(before)
      })

      it('makes no reread when the Run went while the command was out, and leaves the command alone', async () => {
        await open()
        const accepted = deferred<never>()
        vi.mocked(runsApi.requestStop).mockReturnValueOnce(accepted.promise)
        await stop(); await refused()
        const command = vi.mocked(runsApi.requestStop).mock.calls[0]![1] as { signal: AbortSignal }
        expect(command.signal.aborted).toBe(false)
        const before = gets('shared').length
        await act(async () => accepted.resolve({} as never))
        await rounds(1)
        expect([gets('shared').length, strip()]).toEqual([before, null])
      })

      describe('when the Run went and is back before the command is answered', () => {
        const stops = (id: string) => vi.mocked(runsApi.requestStop).mock.calls.filter(([run]) => run === id)
        const slowStop = () => { const reply = deferred<never>(); vi.mocked(runsApi.requestStop).mockReturnValueOnce(reply.promise); return reply }
        const button = (name = /^Stop /) => within(strip()!).getByRole('button', { name })
        /** A new message names it, though the discussion that did is refused. */
        const comeBack = async (beside: string[] = []) => {
          newest = [...newest.slice(1), msg('again', 'Again', { metadata_json: { run_ids: ['shared', ...beside] } })]
          await announce()
        }
        /** Two at work, one of which the page has throughout. */
        const openTwo = async () => {
          vi.mocked(roomsApi.discussion).mockReset().mockResolvedValueOnce(detailed(active(5), 1, ['shared']))
          vi.mocked(runsApi.get).mockImplementation(async id => run({ id, status: 'running', ended_at: null, agent_id: `agent-${id}`, parent_run_id: id === 'shared' && parent ? 'lead' : null }))
          atWork = ['lead']
          await open()
        }
        let parent = false
        /** The tags of the strip whose Run can be stopped. */
        const enabled = () => within(strip()!).getAllByRole('button', { name: /^Stop / })
          .filter(item => !(item as HTMLButtonElement).disabled && !item.hasAttribute('data-activity-stop-all'))
        const stopAll = async () => {
          await act(async () => { fireEvent.click(button(/^Stop all/i)) })
          await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /^Stop/i })) })
        }
        /** The Agent Work hints of the Stops given here, by Run. */
        const hints = () => activity.getSnapshot().map(({ runId, phase }) => `${runId} ${phase}`)
        let activity: LocalActivityStore
        beforeEach(() => { parent = false; activity = new LocalActivityStore(); shell.attention = { activity } })
        afterEach(() => { activity.close(); shell.attention = null; vi.mocked(runsApi.requestStop).mockReset().mockResolvedValue({} as never) })

        it.each(['accepted', 'refused by the server'])('takes nothing of it for the Run that is back when it is %s', async how => {
          await open()
          const command = slowStop()
          await stop()
          expect(hints()).toEqual(['shared pending'])
          await refused()
          expect(strip()).toBeNull()
          expect(hints()).toEqual([])
          await comeBack()
          expect(button()).toBeEnabled()
          expect(gets('shared')).toHaveLength(3)
          expect(signalOf(stops('shared')[0]!).aborted).toBe(false)
          // Would take the Run off the screen if the old command reread it.
          vi.mocked(runsApi.get).mockRejectedValueOnce(refusal)
          await act(async () => { if (how === 'accepted') command.resolve({} as never); else command.reject(new Error('Host unreachable')) })
          expect(gets('shared')).toHaveLength(3)
          expect(button()).toBeEnabled()
          expect(screen.queryByText(/Host unreachable|Stopping…/)).toBeNull()
          expect(hints()).toEqual([])
        })

        it('does not unlock, or answer for, the Stop given to it since', async () => {
          await open()
          const old = slowStop()
          await stop(); await refused(); await comeBack()
          const own = slowStop()
          await stop()
          expect(stops('shared')).toHaveLength(2)
          expect(button()).toBeDisabled()
          await act(async () => old.reject(new Error('Host unreachable')))
          expect(button()).toBeDisabled()
          expect(screen.queryByText(/Host unreachable/)).toBeNull()
          expect(gets('shared')).toHaveLength(3)
          status = { shared: 'cancelled' }
          await act(async () => own.resolve({} as never))
          expect(gets('shared')).toHaveLength(4)
          expect(strip()).toBeNull()
        })

        it('goes on as ever when something had the Run throughout', async () => {
          await open()
          const command = slowStop()
          await stop(); await loadOlder(); await refused(); await comeBack()
          expect(button()).toBeDisabled()
          const before = gets('shared').length
          status = { shared: 'cancelled' }
          expect(hints()).toEqual(['shared pending'])
          await act(async () => command.resolve({} as never))
          expect(gets('shared')).toHaveLength(before + 1)
          expect(strip()).toBeNull()
          expect(hints()).toEqual(['shared confirmed'])
        })

        it('says nothing of it among all that were stopped, and leaves it to be stopped while the others are waited for', async () => {
          await openTwo()
          const replies: Record<string, ReturnType<typeof deferred<never>>> = { lead: deferred<never>(), shared: deferred<never>() }
          vi.mocked(runsApi.requestStop).mockImplementation(id => replies[id]!.promise)
          await stopAll()
          expect([stops('lead').length, stops('shared').length]).toEqual([1, 1])
          expect(hints().sort()).toEqual(['lead pending', 'shared pending'])
          await refused(); await comeBack(['lead'])
          expect(hints()).toEqual(['lead pending'])
          await act(async () => replies.shared!.reject(new Error('Host unreachable')))
          expect(enabled()).toHaveLength(1)
          const own = deferred<never>()
          replies.shared = own
          await act(async () => { fireEvent.click(enabled()[0]!) })
          expect(stops('shared')).toHaveLength(2)
          await act(async () => replies.lead!.resolve({} as never))
          expect(hints().sort()).toEqual(['lead confirmed', 'shared pending'])
          expect(enabled()).toHaveLength(0)
          expect(screen.queryByText(/Host unreachable/)).toBeNull()
          await act(async () => own.reject(new Error('Still at work')))
          expect(screen.getByText(/Still at work/)).toBeInTheDocument()
        })

        it('does not go on to stop it in a later wave', async () => {
          parent = true
          await openTwo()
          const lead = slowStop()
          await stopAll()
          expect([stops('lead').length, stops('shared').length]).toEqual([1, 0])
          await refused(); await comeBack(['lead'])
          await act(async () => lead.resolve({} as never))
          expect([stops('lead').length, stops('shared').length]).toEqual([1, 0])
          expect(enabled()).toHaveLength(1)
        })
      })

      it('ends only the reread of the one that went when all were stopped', async () => {
        vi.mocked(roomsApi.discussion).mockReset().mockResolvedValueOnce(detailed(active(5), 1, ['shared', 'alone']))
        vi.mocked(runsApi.get).mockImplementation(async id => run({ id, status: 'running', ended_at: null, agent_id: `agent-${id}` }))
        atWork = ['shared']
        await open()
        const answer = holdRuns()
        await act(async () => { fireEvent.click(within(strip()!).getByRole('button', { name: /^Stop all/i })) })
        await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /^Stop/i })) })
        expect(runsApi.requestStop).toHaveBeenCalledTimes(2)
        expect([gets('shared').length, gets('alone').length]).toEqual([2, 2])
        await refused()
        expect([signalOf(gets('shared')[1]!).aborted, signalOf(gets('alone')[1]!).aborted]).toEqual([false, true])
        await answer('cancelled')
        expect(strip()).toBeNull()
      })
    })
  })

  it.each(['stop', 'extend'])('reads an ended or held one again after a %s whose own reread failed, and takes nothing from before it', async command => {
    const before = record(5, command === 'stop' ? { status: 'active' } : { status: 'cap_reached', stop_reason: 'round_cap', held_mentions: [{ agent_id: 'a', from_agent_ids: [], content: 'And?' }] })
    const after = record(6, { status: command === 'stop' ? 'stopped' : 'active' })
    listed(before)
    vi.mocked(roomsApi.discussion).mockResolvedValueOnce(detailed(before, 1))
    await open()
    const old = deferred<{ items: RoomDiscussion[] }>()
    if (command === 'stop') { vi.mocked(roomsApi.discussions).mockReturnValueOnce(old.promise); await announce() }
    const receipt = { id: 'd1', room_id: 'room-a', session_id: 'c1', discussion_id: 'd1', space_id: 'space-a' } as never
    vi.mocked(command === 'stop' ? roomsApi.stopDiscussion : roomsApi.extendDiscussion).mockImplementation(async () => {
      listed(after)
      vi.mocked(roomsApi.discussion).mockRejectedValueOnce(new ApiRequestError('Unavailable', 503)).mockResolvedValue(detailed(after, 2))
      return receipt
    })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: command === 'stop' ? 'Stop' : /^Add \d+ rounds$/ })) })
    await pass(50)
    expect(spent(2)).toBeInTheDocument()
    expect(details()).toHaveLength(3)
    await act(async () => old.resolve({ items: [before] }))
    expect(screen.getByText(command === 'stop' ? /Stopped/ : /In progress/)).toBeInTheDocument()
  })
})
