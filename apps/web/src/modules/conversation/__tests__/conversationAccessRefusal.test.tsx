import type { ReactNode } from 'react'
import { toast } from 'sonner'
import { act, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiRequestError, roomsApi, runsApi } from '../../../api/client'
import type { RoomDetail, RoomMessage, Run, RunTurn } from '../../../types/api'
import { ConversationRunControls } from '../ConversationRunControls'
import { ConversationSurface } from '../ConversationSurface'
import { conversationPageCacheStats } from '../../../lib/conversationPageCache'
import { deferred } from '../../agent_work/fixtures.test-support'

const access = vi.hoisted(() => ({ role: 'member' }))
vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => ({ userId: 'user', activeSpaceId: 'space-a', spaces: [{ id: 'space-a', name: 'A', role: access.role }] }) }))
vi.mock('../../../api/client', async original => ({
  ...await original<typeof import('../../../api/client')>(),
  roomsApi: { messages: vi.fn(), conversationQuota: vi.fn(async () => null), summary: vi.fn(async () => null), discussions: vi.fn(async () => ({ items: [] })) },
  runsApi: { get: vi.fn(), turn: vi.fn(), streamTurn: vi.fn(), authorizationRequests: vi.fn(async () => []) },
}))

type Page = Awaited<ReturnType<typeof roomsApi.messages>>
const detail = { room: { id: 'room-a', project_id: 'project-a', project_folder_id: null }, viewer_can_write: false, agent_members: [] } as unknown as RoomDetail
const ask = (content: string, runIds: string[] = []): RoomMessage => ({
  space_id: 'space-a', id: `ask-${content}`, session_id: 'c1', user_id: 'user', role: 'user', content,
  metadata_json: runIds.length ? { run_ids: runIds } : {}, created_at: '2026-11-25T00:00:00Z',
})
const page = (items: RoomMessage[]): Page => ({
  items, conversation: { id: 'c1' } as Page['conversation'], task_group_ids: [], limit: 50, offset: 0,
})
const run = (id: string, status: string, extra: Partial<Run> = {}) => ({
  id, space_id: 'space-a', status, agent_id: 'agent-1', started_at: '2026-11-25T00:00:01Z', effective_access_level: 'full', ...extra,
}) as unknown as Run
const turn = (runId: string, state: RunTurn['state'], text: string): RunTurn => ({
  schema_version: 'run_turn.v1', run_id: runId, state, source: 'run_events', blocked_on: null, cursor: 1, updated_at: null,
  parts: [{ type: 'text', index: 0, text }],
})
const refusal = (status = 404) => new ApiRequestError('Not found', status)

/** Reads of the conversation answer from a queue the test controls; an empty queue never answers. */
function serve() {
  const queue: Array<Promise<Page>> = []
  vi.mocked(roomsApi.messages).mockImplementation((() => queue.shift() ?? new Promise<Page>(() => {})) as typeof roomsApi.messages)
  return (value: Promise<Page> | Page) => { queue.push(Promise.resolve(value)) }
}

const onReadError = vi.fn()
function Surface({ pendingControls }: { pendingControls?: ReactNode } = {}) {
  return <MemoryRouter><ConversationSurface roomId="room-a" conversationId="c1" spaceId="space-a" variant="panel" detail={detail} readOnly onReadError={onReadError} pendingControls={pendingControls} /></MemoryRouter>
}

/** One foreground refresh, far enough after the last for the surface's minimum interval. */
let now = 0
const clock = vi.spyOn(performance, 'now')
async function poll() {
  now += 15_000
  clock.mockReturnValue(now)
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  await act(async () => {})
}

beforeEach(() => {
  vi.clearAllMocks()
  access.role = 'member'
  now = 0
  clock.mockReturnValue(0)
  vi.spyOn(toast, 'error').mockImplementation(() => 'test-toast')
})
afterEach(() => { vi.mocked(toast.error).mockRestore() })

describe('a conversation this viewer can no longer read', () => {
  it('clears what it held, stops polling, tells the host once and ignores reads that arrive late', async () => {
    const next = serve()
    next(page([ask('Protected instruction', ['run-1'])]))
    vi.mocked(runsApi.get).mockResolvedValue(run('run-1', 'succeeded'))
    const lateTurn = deferred<RunTurn>()
    vi.mocked(runsApi.turn).mockReturnValue(lateTurn.promise)
    render(<Surface />)
    expect(await screen.findByText('Protected instruction')).toBeVisible()
    await waitFor(() => expect(runsApi.turn).toHaveBeenCalledTimes(1))
    expect(conversationPageCacheStats().entries).toBe(1)

    // A poll already in flight when the next one is refused.
    const latePage = deferred<Page>()
    next(latePage.promise)
    await poll()
    next(Promise.reject(refusal()))
    await poll()

    expect(screen.queryByText('Protected instruction')).not.toBeInTheDocument()
    expect(screen.getByTestId('conversation-unavailable')).toHaveTextContent('This conversation is no longer available')
    expect(onReadError).toHaveBeenCalledTimes(1)
    expect(onReadError).toHaveBeenCalledWith(expect.objectContaining({ status: 404 }))
    expect(conversationPageCacheStats().entries).toBe(0)

    // What was asked for under the earlier access cannot bring it back.
    await act(async () => { latePage.resolve(page([ask('Protected instruction', ['run-1']), ask('Late protected message')])) })
    await act(async () => { lateTurn.resolve(turn('run-1', 'done', 'Late protected step')) })
    expect(screen.queryByText('Late protected message')).not.toBeInTheDocument()
    expect(screen.queryByText('Late protected step')).not.toBeInTheDocument()
    expect(conversationPageCacheStats().entries).toBe(0)

    // Asking again changes nothing, so nothing is asked.
    const reads = vi.mocked(roomsApi.messages).mock.calls.length
    const runReads = vi.mocked(runsApi.get).mock.calls.length
    await poll()
    await poll()
    expect(roomsApi.messages).toHaveBeenCalledTimes(reads)
    expect(runsApi.get).toHaveBeenCalledTimes(runReads)
    expect(onReadError).toHaveBeenCalledTimes(1)
  })

  it('cancels Run reads started by a poll when the conversation is refused', async () => {
    const next = serve()
    next(page([ask('Initial page')]))
    const { unmount } = render(<Surface />)
    await screen.findByText('Initial page')

    const lateRun = deferred<Run>()
    vi.mocked(runsApi.get).mockReturnValueOnce(lateRun.promise)
    next(page([ask('Poll page', ['run-late'])]))
    await poll()
    const signal = vi.mocked(runsApi.get).mock.calls.find(([id]) => id === 'run-late')?.[1]?.signal
    expect(signal?.aborted).toBe(false)

    next(Promise.reject(refusal()))
    await poll()
    expect(screen.getByTestId('conversation-unavailable')).toBeVisible()
    expect(signal?.aborted).toBe(true)
    await act(async () => { lateRun.resolve(run('run-late', 'succeeded')) })
    unmount()
  })

  it('stops reading the subscription line with the rest of the conversation', async () => {
    const next = serve()
    next(page([ask('Protected instruction')]))
    render(<Surface />)
    expect(await screen.findByText('Protected instruction')).toBeVisible()
    await waitFor(() => expect(roomsApi.conversationQuota).toHaveBeenCalled())

    next(Promise.reject(refusal(403)))
    await poll()
    expect(screen.getByTestId('conversation-unavailable')).toBeVisible()
    // Clearing the transcript is a change the line otherwise re-reads on; foreground returns are too.
    await poll()
    await poll()
    // Every read of the line was asked before the refusal was reported, none after.
    const refusedAt = vi.mocked(onReadError).mock.invocationCallOrder[0]!
    expect(Math.max(...vi.mocked(roomsApi.conversationQuota).mock.invocationCallOrder)).toBeLessThan(refusedAt)
  })

  it('ends an open turn stream with the conversation', async () => {
    const next = serve()
    next(page([ask('Protected instruction', ['run-1'])]))
    vi.mocked(runsApi.get).mockResolvedValue(run('run-1', 'running'))
    let live!: { signal?: AbortSignal; onTurn: (turn: RunTurn) => void }
    vi.mocked(runsApi.streamTurn).mockImplementation((_runId, options) => { live = options; return new Promise(() => {}) })
    render(<Surface />)
    await waitFor(() => expect(runsApi.streamTurn).toHaveBeenCalledTimes(1))
    await act(async () => { live.onTurn(turn('run-1', 'working', 'Protected step')) })
    expect(await screen.findByText('Protected step')).toBeVisible()

    next(Promise.reject(refusal(403)))
    await poll()

    expect(live.signal?.aborted).toBe(true)
    expect(screen.queryByText('Protected step')).not.toBeInTheDocument()
    // A frame the server had already sent does not land.
    await act(async () => { live.onTurn(turn('run-1', 'working', 'Late protected step')) })
    expect(screen.queryByText('Late protected step')).not.toBeInTheDocument()
    await poll()
    expect(runsApi.streamTurn).toHaveBeenCalledTimes(1)
  })
})

describe('one Run this viewer can no longer read', () => {
  it('leaves the conversation in place, shows no turn waiting on that Run, and does not ask for it again', async () => {
    const next = serve()
    const loaded = page([ask('Shared instruction', ['run-gone'])])
    next(loaded)
    vi.mocked(runsApi.get).mockRejectedValue(refusal())
    render(<Surface />)
    expect(await screen.findByText('Shared instruction')).toBeVisible()
    await waitFor(() => expect(runsApi.get).toHaveBeenCalledTimes(1))

    for (let index = 0; index < 3; index++) { next(loaded); await poll() }

    // The message still names the Run; that is no reason to ask again each poll.
    expect(runsApi.get).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('turn-run-gone')).not.toBeInTheDocument()
    expect(screen.queryByText('Checking status…')).not.toBeInTheDocument()
    // A Run's refusal is not the conversation's.
    expect(screen.getByText('Shared instruction')).toBeVisible()
    expect(screen.queryByTestId('conversation-unavailable')).not.toBeInTheDocument()
    expect(onReadError).not.toHaveBeenCalled()
    expect(roomsApi.messages).toHaveBeenCalledTimes(4)
  })

  it('does not read a settled Run\'s refused turn again, and keeps the Run itself', async () => {
    // The Run can be read; its turn cannot. Only the turn is withheld: the
    // Run still places its Agent in the timeline, and nothing waits on it.
    const next = serve()
    const loaded = page([ask('Shared instruction', ['run-private'])])
    next(loaded)
    vi.mocked(runsApi.get).mockResolvedValue(run('run-private', 'failed'))
    vi.mocked(runsApi.turn).mockRejectedValue(refusal(403))
    render(<Surface />)
    expect(await screen.findByText('Shared instruction')).toBeVisible()
    await waitFor(() => expect(runsApi.turn).toHaveBeenCalledTimes(1))

    for (let index = 0; index < 3; index++) { next(loaded); await poll() }

    // Releasing the read to be asked again would repeat it on every render.
    expect(runsApi.turn).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('turn-run-private')).toHaveTextContent('The details of this work are not shared with you.')
    expect(screen.queryByText('Loading result…')).not.toBeInTheDocument()
    expect(screen.getByText('Shared instruction')).toBeVisible()
    expect(onReadError).not.toHaveBeenCalled()
  })

  it('does not bring back a Run whose stream was refused while a read of it was out', async () => {
    const next = serve()
    const loaded = page([ask('Shared instruction', ['run-live'])])
    next(loaded)
    const lateRun = deferred<Run>()
    vi.mocked(runsApi.get).mockResolvedValueOnce(run('run-live', 'running')).mockReturnValueOnce(lateRun.promise)
    let refuse!: (error: unknown) => void
    vi.mocked(runsApi.streamTurn).mockImplementation(() => new Promise((_resolve, reject) => { refuse = reject }))
    render(<Surface />)
    const activity = () => screen.queryByRole('status', { name: 'Current activity' })
    await waitFor(() => expect(activity()).toBeVisible())
    await waitFor(() => expect(runsApi.streamTurn).toHaveBeenCalledTimes(1))

    // The next poll reads the Run again; before it answers, the stream is refused.
    next(loaded)
    await poll()
    await waitFor(() => expect(runsApi.get).toHaveBeenCalledTimes(2))
    await act(async () => { refuse(refusal(404)) })
    expect(activity()).not.toBeInTheDocument()

    // The read asked for before the refusal answers late: the Run stays gone, and nothing asks for it again.
    await act(async () => { lateRun.resolve(run('run-live', 'running')) })
    expect(activity()).not.toBeInTheDocument()
    next(loaded)
    await poll()
    expect(activity()).not.toBeInTheDocument()
    expect(runsApi.get).toHaveBeenCalledTimes(2)
    expect(runsApi.streamTurn).toHaveBeenCalledTimes(1)
    expect(onReadError).not.toHaveBeenCalled()
  })

  describe('with a decision card for it on the page', () => {
    beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }) })
    afterEach(() => { vi.useRealTimers() })
    const withheld = 'The details of this work are not shared with you.'
    const cards = ['run-live', 'run-other'].map(id => <div key={id} data-testid={`card-${id}`}><ConversationRunControls runId={id} reviewOnly /></div>)
    const card = (id: string) => screen.getByTestId(`card-${id}`)
    const readsOf = (id: string) => vi.mocked(runsApi.get).mock.calls.filter(([read]) => read === id).length
    const loaded = page([ask('Shared instruction', ['run-live'])])
    let refuseStream!: (error: unknown) => void
    const openBeside = async () => {
      const next = serve()
      next(loaded)
      vi.mocked(runsApi.get).mockImplementation(async id => run(id, 'running'))
      vi.mocked(runsApi.streamTurn).mockImplementation((_id, options) => new Promise((_resolve, reject) => {
        options.onTurn(turn('run-live', 'working', 'Protected step'))
        refuseStream = reject
      }))
      const view = render(<Surface pendingControls={cards} />)
      expect(await screen.findByText('Protected step')).toBeVisible()
      for (const id of ['run-live', 'run-other']) await waitFor(() => expect(card(id)).toHaveTextContent('Working…'))
      return { view, next }
    }
    /** Longer than any reader on the page waits, with page reads in between. */
    const wait = async (next: (value: Page) => void) => {
      for (let index = 0; index < 2; index++) { next(loaded); await poll(); await act(() => vi.advanceTimersByTimeAsync(1_100)) }
    }

    it.each(['the stream of its turn', 'the card’s own read', 'a page read'])('is gone everywhere, and asked for by nobody, once %s is refused', async what => {
      const { view, next } = await openBeside()
      // Only its turn is refused in the first case: the Run itself could still be read.
      if (what === 'the stream of its turn') await act(async () => refuseStream(refusal(403)))
      else {
        vi.mocked(runsApi.get).mockImplementation(async id => { if (id === 'run-live') throw refusal(403); return run(id, 'running') })
        if (what === 'a page read') { next(loaded); await poll() }
      }
      await waitFor(() => expect(card('run-live').textContent).toBe(withheld), { timeout: 3_000 })
      expect(screen.queryByText('Protected step')).not.toBeInTheDocument()
      expect(screen.queryByRole('status', { name: 'Current activity' })).not.toBeInTheDocument()
      const reads = readsOf('run-live'), others = readsOf('run-other'), streams = vi.mocked(runsApi.streamTurn).mock.calls.length
      await wait(next)
      expect(readsOf('run-live')).toBe(reads)
      expect(runsApi.streamTurn).toHaveBeenCalledTimes(streams)
      // The other Run is still followed, and the conversation still read.
      expect(readsOf('run-other')).toBeGreaterThan(others)
      expect(card('run-other')).toHaveTextContent('Working…')
      expect(screen.getByText('Shared instruction')).toBeVisible()
      expect(onReadError).not.toHaveBeenCalled()

      // Another access reads for itself.
      vi.mocked(runsApi.get).mockImplementation(async id => run(id, 'running'))
      next(loaded)
      access.role = 'owner'
      view.rerender(<Surface pendingControls={cards} />)
      await waitFor(() => expect(card('run-live')).toHaveTextContent('Working…'))
      expect(await screen.findByText('Protected step')).toBeVisible()
    }, 15_000)
  })

  it('says a summary-only Run withholds its work rather than waiting for it', async () => {
    const next = serve()
    next(page([ask('Check the private inbox', ['run-summary'])]))
    vi.mocked(runsApi.get).mockResolvedValue(run('run-summary', 'running', { effective_access_level: 'summary' }))
    render(<Surface />)
    expect(await screen.findByText('The details of this work are not shared with you.')).toBeVisible()
    expect(screen.queryByText('Starting…')).not.toBeInTheDocument()
    expect(runsApi.streamTurn).not.toHaveBeenCalled()
    expect(runsApi.turn).not.toHaveBeenCalled()
  })
})

describe('a turn whose stream or state is not final yet', () => {
  it('keeps what was streamed when the connection breaks, and replaces it when the stream reopens', async () => {
    const next = serve()
    const loaded = page([ask('Long instruction', ['run-1'])])
    next(loaded)
    vi.mocked(runsApi.get).mockResolvedValue(run('run-1', 'running'))
    const streams: Array<{ onTurn: (turn: RunTurn) => void; fail: (error: unknown) => void }> = []
    vi.mocked(runsApi.streamTurn).mockImplementation((_runId, options) => new Promise((_resolve, reject) => {
      streams.push({ onTurn: options.onTurn, fail: reject })
    }))
    render(<Surface />)
    await waitFor(() => expect(streams).toHaveLength(1))
    await act(async () => { streams[0]!.onTurn(turn('run-1', 'working', 'Streamed so far')) })
    expect(await screen.findByText('Streamed so far')).toBeVisible()

    await act(async () => { streams[0]!.fail(new ApiRequestError('Run turn stream ended before the turn settled', 502)) })
    // The work already on screen is not taken away by a dropped connection.
    expect(screen.getByText('Streamed so far')).toBeVisible()
    expect(toast.error).not.toHaveBeenCalled()

    next(loaded)
    await poll()
    await waitFor(() => expect(streams).toHaveLength(2))
    await act(async () => { streams[1]!.onTurn(turn('run-1', 'working', 'Fresh snapshot')) })
    expect(screen.getByText('Fresh snapshot')).toBeVisible()
    expect(screen.queryByText('Streamed so far')).not.toBeInTheDocument()
  })

  it('reads a turn held from a broken stream again once its Run has settled', async () => {
    const next = serve()
    const loaded = page([ask('Long instruction', ['run-1'])])
    next(loaded)
    vi.mocked(runsApi.get).mockResolvedValueOnce(run('run-1', 'running')).mockResolvedValue(run('run-1', 'failed'))
    let fail!: (error: unknown) => void
    vi.mocked(runsApi.streamTurn).mockImplementation((_runId, options) => new Promise((_resolve, reject) => {
      options.onTurn(turn('run-1', 'working', 'Streamed so far'))
      fail = reject
    }))
    vi.mocked(runsApi.turn).mockResolvedValue(turn('run-1', 'failed', 'What actually happened'))
    render(<Surface />)
    expect(await screen.findByText('Streamed so far')).toBeVisible()
    await act(async () => { fail(new TypeError('Failed to fetch')) })

    // The Run ended while the connection was down: the held turn is stale, not current.
    next(loaded)
    await poll()
    expect(await screen.findByText('What actually happened')).toBeVisible()
    expect(screen.queryByText('Streamed so far')).not.toBeInTheDocument()
    expect(runsApi.streamTurn).toHaveBeenCalledTimes(1)
  })

  it('does not settle a succeeded Run as finished before its reply is published', async () => {
    // The Run succeeded; its reply is not written and `chat_completed` has not
    // landed, so the turn still reads `working` — and the finalizer can still
    // fail it. Settling it as done on that read is the one answer nothing
    // later corrects.
    const next = serve()
    const loaded = page([ask('Long instruction', ['run-1'])])
    next(loaded)
    vi.mocked(runsApi.get).mockResolvedValue(run('run-1', 'succeeded'))
    vi.mocked(runsApi.turn)
      .mockResolvedValueOnce(turn('run-1', 'working', 'Wrapping up'))
      .mockResolvedValue(turn('run-1', 'failed', 'The reply could not be saved'))
    render(<Surface />)
    expect(await screen.findByText('Wrapping up')).toBeVisible()
    // Not asked again by a render, only by the next poll.
    await act(async () => {})
    expect(runsApi.turn).toHaveBeenCalledTimes(1)

    next(loaded)
    await poll()
    expect(await screen.findByText('The reply could not be saved')).toBeVisible()
    expect(runsApi.turn).toHaveBeenCalledTimes(2)
    // Settled now: later polls leave it alone.
    next(loaded)
    await poll()
    expect(runsApi.turn).toHaveBeenCalledTimes(2)
  })

  it('says so once when refreshes keep failing with a 5xx', async () => {
    const next = serve()
    next(page([ask('Shared instruction')]))
    render(<Surface />)
    expect(await screen.findByText('Shared instruction')).toBeVisible()

    for (let attempt = 0; attempt < 4; attempt++) {
      next(Promise.reject(new ApiRequestError('Bad gateway', 502)))
      await poll()
    }

    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.error).toHaveBeenCalledWith('Could not refresh this conversation. Retrying…')
    // A failed refresh is not a refusal: what was read stays.
    expect(screen.getByText('Shared instruction')).toBeVisible()
    expect(onReadError).not.toHaveBeenCalled()
  })
})
