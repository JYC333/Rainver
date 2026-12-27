import { useMemo } from 'react'
import { useProjectLiveRefresh } from '../../../hooks/useProjectLiveRefresh'
import { openingRoom } from '../openingHistory'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { agentAttentionApi, agentWorkspacesApi, ApiRequestError, projectsApi, roomsApi, runsApi } from '../../../api/client'
import type { RoomDetail, RoomMessage } from '../../../types/api'
import { ConversationSurface } from '../ConversationSurface'
import { conversationPageCacheStats } from '../../../lib/conversationPageCache'
import { clearSessionResidue } from '../../../lib/sessionResidue'
import { deferred, run, turn } from '../../agent_work/fixtures.test-support'
import { workspaceChange } from '../../runs/workspaceFixtures.test-support'
import { AgentAttentionProvider } from '../../agent_work/AgentAttentionProvider'
import { fakeProjectStream } from '../../../test/projectStream'

vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => ({ userId: 'user', activeSpaceId: 'space-a', spaces: [{ id: 'space-a', name: 'A', role: 'member' }] }) }))
vi.mock('../../../api/client', async original => ({
  ...await original<typeof import('../../../api/client')>(),
  roomsApi: { messages: vi.fn(), sendMessage: vi.fn(), conversationQuota: vi.fn(async () => null), summary: vi.fn(async () => null), discussions: vi.fn(async () => ({ items: [] })) },
  runsApi: { get: vi.fn(), turn: vi.fn(), artifacts: vi.fn(async () => ({ items: [] })) },
  projectsApi: { streamUpdates: vi.fn(() => new Promise<void>(() => {})) },
  agentWorkspacesApi: { conversationChanges: vi.fn(async () => ({ items: [], next_cursor: null })) },
  agentAttentionApi: {
    stream: vi.fn(() => new Promise<void>(() => {})),
    recordViews: vi.fn(async () => ({ read_count: 0, read_states: [] })),
  },
}))

type Page = Awaited<ReturnType<typeof roomsApi.messages>>
const detail = { room: { id: 'room-a', project_id: 'project-a', project_folder_id: null }, viewer_can_write: false, agent_members: [] } as unknown as RoomDetail
const msg = (sessionId: string, id: string, content: string): RoomMessage => ({
  space_id: 'space-a', id, session_id: sessionId, user_id: 'user', role: 'user', content, metadata_json: {}, created_at: '2026-11-25T00:00:00Z',
})
const page = (sessionId: string, items: RoomMessage[]): Page => ({
  items, conversation: { id: sessionId } as Page['conversation'], task_group_ids: [], limit: 50, offset: 0,
})

/** Each conversation answers its full-page reads and its one-message probe from queues the test controls. */
function serve() {
  type Response = Promise<Page> | Error
  const full = new Map<string, Response[]>()
  const probe = new Map<string, Response[]>()
  vi.mocked(roomsApi.messages).mockImplementation(((_room: string, sessionId: string, params: { limit?: number } = {}) => {
    const queue = (params.limit === 1 ? probe : full).get(sessionId) ?? []
    const response = queue.shift()
    return response instanceof Error ? Promise.reject(response) : response ?? new Promise<Page>(() => {})
  }) as typeof roomsApi.messages)
  const push = (target: Map<string, Response[]>) => (sessionId: string, value: Response) => {
    target.set(sessionId, [...(target.get(sessionId) ?? []), value])
  }
  return { full: push(full), probe: push(probe) }
}

function Surface({ conversationId }: { conversationId: string }) {
  return <MemoryRouter><ConversationSurface roomId="room-a" conversationId={conversationId} spaceId="space-a" variant="panel" detail={detail} readOnly /></MemoryRouter>
}

/** A page that asks for the messages beside the Room's detail, and mounts the transcript once that has answered. */
function Gate({ id, authorized }: { id: string; authorized: boolean }) {
  const opening = useMemo(() => openingRoom({ actionUserId: 'user', spaceId: 'space-a', actionRole: 'member' }, 'room-a', id), [id])
  useProjectLiveRefresh('project-a', () => {}, true, opening.start, opening, 'space-a')
  return authorized ? <ConversationSurface roomId="room-a" conversationId={id} spaceId="space-a" variant="panel"
    detail={detail} readOnly openingHistory={opening.take} /> : null
}

async function visitOnce(api: ReturnType<typeof serve>, sessionId: string, items: RoomMessage[]) {
  api.full(sessionId, Promise.resolve(page(sessionId, items)))
  const view = render(<Surface conversationId={sessionId} />)
  expect(await screen.findByText(items[items.length - 1]!.content)).toBeVisible()
  view.unmount()
}

const probeCalls = () => vi.mocked(roomsApi.messages).mock.calls.filter(call => call[2]?.limit === 1)

let stream: ReturnType<typeof fakeProjectStream>
beforeEach(() => {
  vi.clearAllMocks()
  stream = fakeProjectStream(projectsApi.streamUpdates, { ready: true })
  vi.mocked(agentWorkspacesApi.conversationChanges).mockResolvedValue({ items: [], next_cursor: null })
})

describe('conversation latest-page cache on the surface', () => {
  it.each(['unchanged', 'new frame', 'logout'] as const)('hands over the parallel Room read only while current (%s)', async mode => {
    const api = serve()
    const id = 'handoff'
    const first = deferred<Page>()
    api.full(id, first.promise)
    api.full(id, Promise.resolve(page(id, [msg(id, 'new', 'Current text')])))
    const view = render(<MemoryRouter><Gate id={id} authorized={false} /></MemoryRouter>)
    await waitFor(() => expect(roomsApi.messages).toHaveBeenCalledTimes(1))
    if (mode === 'new frame') act(() => stream.say('changed'))
    if (mode === 'logout') act(() => clearSessionResidue())
    view.rerender(<MemoryRouter><Gate id={id} authorized /></MemoryRouter>)
    await act(async () => first.resolve(page(id, [msg(id, 'first', 'Original text')])))
    if (mode === 'unchanged') {
      expect(await screen.findByText('Original text')).toBeVisible()
      expect(roomsApi.messages).toHaveBeenCalledTimes(1)
    } else {
      expect(await screen.findByText('Current text')).toBeVisible()
      expect(screen.queryByText('Original text')).toBeNull()
      expect(roomsApi.messages).toHaveBeenCalledTimes(2)
    }
  })

  it('keeps what a delegated Agent said out of the preview, as the page does', async () => {
    const api = serve()
    const id = 'delegated'
    const items = Array.from({ length: 12 }, (_, index) => msg(id, `m-${index}`, `Text ${index}`))
    items[11] = { ...items[11]!, role: 'assistant', run_id: 'child', content: 'Said by the helper' }
    const child = { id: 'child', delegation_id: 'd', parent_run_id: 'parent', agent_id: 'helper', instructed_by_agent_id: 'lead', status: 'succeeded', created_at: items[11]!.created_at, ended_at: items[11]!.created_at }
    vi.mocked(runsApi.get).mockReturnValue(new Promise(() => {}))
    const answer = { ...page(id, items), delegated_runs: [child] }
    api.full(id, Promise.resolve(answer))
    const first = render(<MemoryRouter><Gate id={id} authorized /></MemoryRouter>)
    // Before the Run itself is read, its reply is one line of the card and no message.
    expect(await screen.findByTestId('delegation-card')).toHaveTextContent('Said by the helper')
    expect(document.querySelector('[data-message-id="m-11"]')).toBeNull()
    first.unmount()

    const full = deferred<Page>()
    api.full(id, full.promise)
    api.probe(id, Promise.resolve(page(id, items.slice(-1))))
    render(<MemoryRouter><Gate id={id} authorized /></MemoryRouter>)
    expect(await screen.findByText('Text 10')).toBeVisible()
    expect(screen.queryByText('Said by the helper')).toBeNull()
    await act(async () => full.resolve(answer))
    expect(await screen.findByTestId('delegation-card')).toBeVisible()
  })

  it.each(['before', 'after'] as const)('shows the parallel Room read made without the stream at once, then asks whether it still stands (transcript mounted %s the handshake)', async mounted => {
    stream = fakeProjectStream(projectsApi.streamUpdates)
    const api = serve()
    const id = 'early'
    const first = deferred<Page>()
    const next = deferred<Page>()
    api.full(id, first.promise)
    api.full(id, next.promise)
    vi.useFakeTimers()
    try {
      const view = render(<MemoryRouter><Gate id={id} authorized={false} /></MemoryRouter>)
      await act(() => vi.advanceTimersByTimeAsync(250))
      expect(roomsApi.messages).toHaveBeenCalledTimes(1)
      if (mounted === 'after') act(() => stream.say('ready'))
      view.rerender(<MemoryRouter><Gate id={id} authorized /></MemoryRouter>)
      await act(async () => first.resolve({ ...page(id, [msg(id, 'first', 'Asked for early')]), revision: 'early' }))
      expect(screen.getByText('Asked for early')).toBeVisible()
      if (mounted === 'before') {
        expect(roomsApi.messages).toHaveBeenCalledTimes(1)
        act(() => stream.say('ready'))
      }
      await act(() => vi.advanceTimersByTimeAsync(200))
      expect(roomsApi.messages).toHaveBeenCalledTimes(2)
      expect(vi.mocked(roomsApi.messages).mock.lastCall?.[2]).toMatchObject({ knownRevision: 'early' })
      await act(async () => next.resolve(page(id, [msg(id, 'new', 'Missed before the handshake')])))
      expect(screen.getByText('Missed before the handshake')).toBeVisible()
    } finally {
      vi.useRealTimers()
    }
  })

  it('lets a slow opening page paint before a queued update and skips the overlapping poll', async () => {
    const api = serve()
    const first = deferred<Page>()
    const next = deferred<Page>()
    api.full('slow', first.promise)
    api.full('slow', next.promise)
    vi.useFakeTimers()
    try {
      render(<Surface conversationId="slow" />)
      await act(() => vi.advanceTimersByTimeAsync(5001))
      expect(roomsApi.messages).toHaveBeenCalledTimes(1)
      act(() => stream.say('changed'))
      await act(() => vi.advanceTimersByTimeAsync(200))
      expect(roomsApi.messages).toHaveBeenCalledTimes(1)
      await act(async () => first.resolve(page('slow', [msg('slow', 'first', 'First snapshot')])))
      expect(screen.getByText('First snapshot')).toBeVisible()
      expect(roomsApi.messages).toHaveBeenCalledTimes(2)
      await act(async () => next.resolve(page('slow', [msg('slow', 'new', 'Caught up')])))
      expect(screen.getByText('Caught up')).toBeVisible()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reads the page once on return to the tab when a periodic read from before never ended, which has no say then', async () => {
    const api = serve(), stuck = deferred<Page>()
    api.full('back', Promise.resolve(page('back', [msg('back', 'first', 'First snapshot')])))
    api.full('back', stuck.promise)
    api.full('back', Promise.resolve(page('back', [msg('back', 'new', 'Caught up')])))
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    const turn = (state: 'visible' | 'hidden') => act(async () => { visibility.mockReturnValue(state); document.dispatchEvent(new Event('visibilitychange')) })
    vi.useFakeTimers()
    try {
      render(<Surface conversationId="back" />)
      await act(() => vi.advanceTimersByTimeAsync(0))
      for (let wait = 0; wait < 200 && vi.mocked(roomsApi.messages).mock.calls.length < 2; wait++) await act(() => vi.advanceTimersByTimeAsync(1000))
      expect(roomsApi.messages).toHaveBeenCalledTimes(2)
      await turn('hidden')
      await turn('visible')
      expect(roomsApi.messages).toHaveBeenCalledTimes(3)
      expect(screen.getByText('Caught up')).toBeVisible()
      await act(async () => stuck.resolve(page('back', [msg('back', 'old', 'Out of date')])))
      expect(screen.queryByText('Out of date')).toBeNull()
      expect(screen.getByText('Caught up')).toBeVisible()
    } finally {
      vi.useRealTimers()
      visibility.mockRestore()
    }
  })

  it('reports the exact failed result that the Room renders without an assistant reply', async () => {
    const session = 'failure-view'
    const failed = run({ id: 'failed-run', status: 'failed' })
    const version = { attempt_id: 'displayed-attempt', revision: 'failed:displayed-version' }
    const question = { ...msg(session, 'question', 'Run the check'), metadata_json: { run_ids: [failed.id] } }
    vi.mocked(roomsApi.messages).mockResolvedValue(page(session, [question]))
    vi.mocked(runsApi.get).mockResolvedValue(failed)
    vi.mocked(runsApi.turn).mockResolvedValue(turn({ run_id: failed.id, state: 'failed', result_version: version }))
    render(<MemoryRouter><AgentAttentionProvider userId="user">
      <ConversationSurface roomId="room-a" conversationId={session} spaceId="space-a" variant="panel" detail={detail} readOnly />
    </AgentAttentionProvider></MemoryRouter>)
    expect(await screen.findByTestId('turn-failed-run')).toBeVisible()
    await waitFor(() => expect(agentAttentionApi.recordViews).toHaveBeenCalledWith(expect.objectContaining({
      space_id: 'space-a', session_id: session, run_results: [{ run_id: failed.id, ...version }],
    }), expect.objectContaining({ idempotencyKey: expect.any(String) })))
  })

  it('clears a settled workspace warning and its older notice on a Project update without reopening the conversation', async () => {
    const session = 'merge-live'
    const change = workspaceChange({ state: 'blocked', cleanup_state: 'cleaned' })
    const failed = workspaceChange({ change_set_id: 'failed-merge', native_integration: true,
      state: 'blocked', integration_id: 'merge', integration_status: 'failed', cleanup_state: 'cleaned' })
    const blocked = run({ id: 'blocked-run', status: 'succeeded', workspace_changes: [change, failed] })
    const settled = run({ ...blocked, workspace_changes: [{ ...change, state: 'no_changes', revision: change.revision + 1 }] })
    const reply = { ...msg(session, 'reply', 'Changes are saved.'), role: 'assistant' as const, run_id: blocked.id }
    const latest = [...Array.from({ length: 49 }, (_, i) => msg(session, `message-${i}`, `Message ${i}`)), reply]
    const notice = (id: string, changeId: string): RoomMessage => ({
      ...msg(session, id, 'Prior integration stopped'), role: 'system',
      metadata_json: { room_display: 'system_notice', execution_event: 'workspace_integration', execution_details: {
        schema_version: 'workspace_integration_notice.v1', run_id: blocked.id, integration_id: id, attempt_id: id,
        change_set_id: changeId, target_ref: 'refs/heads/dev', outcome: 'verification_failed', reason: null,
        repair_status: 'not_needed', verification_status: 'not_run', checks_passed: 0, checks_failed: 0,
        candidate_ready: false, preserved: true,
      } },
    })
    const stale = notice('stale-notice', change.change_set_id)
    const unrelated = notice('unrelated-notice', 'other-change')
    let merged = false
    vi.mocked(runsApi.get).mockImplementation(async () => merged ? settled : blocked)
    vi.mocked(runsApi.turn).mockResolvedValue(turn({ run_id: blocked.id, state: 'done' }))
    vi.mocked(agentWorkspacesApi.conversationChanges).mockImplementation(async () => ({
      items: merged ? [] : [{
        change: failed, run: { id: blocked.id, status: 'succeeded', agent_id: null },
      }], next_cursor: null,
    }))
    vi.mocked(roomsApi.messages).mockImplementation(async (_room, _session, params) => page(session,
      params?.messageId === stale.id && merged ? [] : params?.messageId === unrelated.id ? [unrelated]
        : params?.offset ? [stale, unrelated] : latest))
    render(<Surface conversationId={session} />)
    expect(await screen.findByTestId('turn-workspace-summary')).toHaveTextContent('Needs your decision')
    expect(await screen.findByTestId('conversation-pending-work')).toHaveTextContent('Needs your decision')
    fireEvent.click(await screen.findByRole('button', { name: 'Load older' }))
    expect(await screen.findByTestId('integration-notice-stale-notice')).toBeVisible()
    expect(screen.getByTestId('integration-notice-unrelated-notice')).toBeVisible()
    expect(screen.getByTestId('conversation-pending-work').parentElement).toContainElement(
      screen.getByRole('button', { name: 'Merge into dev' }))
    expect(stream.connections.at(-1)!.watch).toEqual(['space-a:project-a'])
    merged = true
    act(() => stream.say('changed'))
    await waitFor(() => {
      expect(screen.queryByTestId('turn-workspace-summary')).not.toBeInTheDocument()
      expect(screen.queryByTestId('conversation-pending-work')).not.toBeInTheDocument()
      expect(screen.queryByTestId('integration-notice-stale-notice')).not.toBeInTheDocument()
    })
    expect(screen.getByTestId('integration-notice-unrelated-notice')).toBeVisible()
    expect(screen.getByText('Changes are saved.')).toBeVisible()
  })

  it('spaces out foreground retries and warns once until a read succeeds', async () => {
    const api = serve()
    const error = vi.spyOn(toast, 'error').mockImplementation(() => 'test-toast')
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    const disconnect = () => new TypeError('FetchEvent.respondWith received an error: Load failed')
    const refresh = async () => {
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    }
    try {
      api.full('c1', disconnect())
      render(<Surface conversationId="c1" />)
      await act(async () => {})
      expect(error).not.toHaveBeenCalled()
      for (let attempt = 0; attempt < 4; attempt++) {
        clock.mockReturnValue(attempt * 5000)
        api.full('c1', disconnect())
        await refresh()
        const calls = vi.mocked(roomsApi.messages).mock.calls.length
        clock.mockReturnValue(attempt * 5000 + 4999)
        await refresh()
        expect(roomsApi.messages).toHaveBeenCalledTimes(calls)
        expect(error).toHaveBeenCalledTimes(attempt < 2 ? 0 : 1)
      }
      expect(error).toHaveBeenCalledWith('Could not refresh this conversation. Retrying…')
      clock.mockReturnValue(20000)
      api.full('c1', Promise.resolve(page('c1', [msg('c1', 'm1', 'Recovered message')])))
      await refresh()
      expect(screen.getByText('Recovered message')).toBeVisible()
      clock.mockReturnValue(25000)
      api.full('c1', disconnect())
      await refresh()
      expect(error).toHaveBeenCalledTimes(1)
    } finally {
      clock.mockRestore()
      error.mockRestore()
    }
  })

  it.each(['before', 'after'] as const)('previews ten messages on a revisit, reports none as read until the whole page is there, and reads it once (the detail answers %s the handshake)', async answers => {
    const api = serve()
    const items = Array.from({ length: 12 }, (_, index) => msg('c1', `m${index}`, `Message ${index}.`))
    await visitOnce(api, 'c1', items)
    stream = fakeProjectStream(projectsApi.streamUpdates)
    vi.mocked(roomsApi.messages).mockClear()
    const full = deferred<Page>()
    api.probe('c1', Promise.resolve(page('c1', items.slice(-1))))
    api.full('c1', full.promise)
    const Visit = ({ authorized }: { authorized: boolean }) => <MemoryRouter><AgentAttentionProvider userId="user"><Gate id="c1" authorized={authorized} /></AgentAttentionProvider></MemoryRouter>
    const view = render(<Visit authorized={answers === 'before'} />)
    await act(async () => {})
    act(() => stream.say('ready'))
    view.rerender(<Visit authorized />)
    expect(await screen.findByText('Message 11.')).toBeVisible()
    expect(screen.getAllByText(/^Message \d+\.$/)).toHaveLength(10)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)) })
    expect(agentAttentionApi.recordViews).not.toHaveBeenCalled()
    await act(async () => full.resolve(page('c1', items)))
    expect(screen.getAllByText(/^Message \d+\.$/)).toHaveLength(12)
    expect(vi.mocked(roomsApi.messages).mock.calls.map(call => call[2]?.limit).sort()).toEqual([1, 50])
  })

  it('shows a revisited conversation once a fresh scoped read confirms it, then replaces it with the full page', async () => {
    const api = serve()
    const held = msg('c1', 'm1', 'Held latest message')
    await visitOnce(api, 'c1', [held])
    const full = deferred<Page>()
    api.full('c1', full.promise)
    api.probe('c1', Promise.resolve(page('c1', [held])))
    render(<Surface conversationId="c1" />)
    expect(await screen.findByText('Held latest message')).toBeVisible()
    expect(probeCalls()).toEqual([['room-a', 'c1', { limit: 1, offset: 0 }, expect.objectContaining({ spaceId: 'space-a' })]])
    await act(async () => full.resolve(page('c1', [held, msg('c1', 'm2', 'Newer reply')])))
    expect(await screen.findByText('Newer reply')).toBeVisible()
  })

  it('does not let a pre-send cache probe replace an accepted message', async () => {
    const api = serve()
    const held = msg('cache-send', 'held', 'Previously cached message')
    const writable = () => <MemoryRouter><ConversationSurface roomId="room-a" conversationId="cache-send" spaceId="space-a"
      variant="panel" detail={{ ...detail, viewer_can_write: true }} /></MemoryRouter>
    api.full('cache-send', Promise.resolve(page('cache-send', [held])))
    const first = render(writable())
    expect(await screen.findByText(held.content)).toBeVisible()
    first.unmount()
    const probe = deferred<Page>()
    api.probe('cache-send', probe.promise)
    vi.mocked(roomsApi.sendMessage).mockResolvedValueOnce({
      message: msg('cache-send', 'sent', 'Accepted on revisit'), run_ids: [], task_group_ids: [],
    } as never)
    render(writable())
    await waitFor(() => expect(probeCalls()).toHaveLength(1))
    await userEvent.type(await screen.findByLabelText('Room message'), 'Accepted on revisit')
    const send = screen.getByRole('button', { name: 'Send' })
    await waitFor(() => expect(send).toBeEnabled())
    fireEvent.click(send)
    expect(await screen.findByText('Accepted on revisit')).toBeVisible()
    await act(async () => probe.resolve(page('cache-send', [held])))
    expect(screen.getByText('Accepted on revisit')).toBeVisible()
  })

  it('never shows the cached copy before the probe answers, or when the newest message changed', async () => {
    const api = serve()
    await visitOnce(api, 'c1', [msg('c1', 'm1', 'Original text')])
    const probe = deferred<Page>()
    const full = deferred<Page>()
    api.probe('c1', probe.promise)
    api.full('c1', full.promise)
    render(<Surface conversationId="c1" />)
    await waitFor(() => expect(probeCalls()).toHaveLength(1))
    expect(screen.queryByText('Original text')).not.toBeInTheDocument()
    await act(async () => probe.resolve(page('c1', [msg('c1', 'm1', 'Edited text')])))
    expect(screen.queryByText('Original text')).not.toBeInTheDocument()
    expect(conversationPageCacheStats().entries).toBe(0)
    await act(async () => full.resolve(page('c1', [msg('c1', 'm1', 'Edited text')])))
    expect(await screen.findByText('Edited text')).toBeVisible()
  })

  it('drops the cache and shows nothing cached when the scoped read is refused', async () => {
    const api = serve()
    await visitOnce(api, 'c1', [msg('c1', 'm1', 'Revoked content')])
    api.probe('c1', new ApiRequestError('Room conversation not found', 404))
    api.full('c1', new ApiRequestError('Room conversation not found', 404))
    render(<Surface conversationId="c1" />)
    await waitFor(() => expect(conversationPageCacheStats().entries).toBe(0))
    expect(screen.queryByText('Revoked content')).not.toBeInTheDocument()
  })

  it('withdraws a cached page when the full read is refused after the probe passed', async () => {
    const api = serve()
    const held = msg('c1', 'm1', 'Briefly authorized')
    await visitOnce(api, 'c1', [held])
    const full = deferred<Page>()
    api.probe('c1', Promise.resolve(page('c1', [held])))
    api.full('c1', full.promise)
    render(<Surface conversationId="c1" />)
    expect(await screen.findByText('Briefly authorized')).toBeVisible()
    await act(async () => full.reject(new ApiRequestError('Room conversation not found', 404)))
    await waitFor(() => expect(screen.queryByText('Briefly authorized')).not.toBeInTheDocument())
    expect(conversationPageCacheStats().entries).toBe(0)
  })

  it('keeps conversations apart while switching A → B → A', async () => {
    const api = serve()
    const a = msg('c1', 'a1', 'Thread A message')
    const b = msg('c2', 'b1', 'Thread B message')
    await visitOnce(api, 'c1', [a])
    await visitOnce(api, 'c2', [b])
    api.probe('c1', Promise.resolve(page('c1', [a])))
    const view = render(<Surface conversationId="c1" />)
    expect(await screen.findByText('Thread A message')).toBeVisible()
    api.probe('c2', Promise.resolve(page('c2', [b])))
    view.rerender(<Surface conversationId="c2" />)
    expect(await screen.findByText('Thread B message')).toBeVisible()
    expect(screen.queryByText('Thread A message')).not.toBeInTheDocument()
    api.probe('c1', Promise.resolve(page('c1', [a])))
    view.rerender(<Surface conversationId="c1" />)
    expect(await screen.findByText('Thread A message')).toBeVisible()
    expect(screen.queryByText('Thread B message')).not.toBeInTheDocument()
  })

  it('stores and shows nothing from a read that was in flight across logout', async () => {
    const api = serve()
    const held = msg('c1', 'm1', 'Before logout')
    await visitOnce(api, 'c1', [held])
    const probe = deferred<Page>()
    const full = deferred<Page>()
    api.probe('c1', probe.promise)
    api.full('c1', full.promise)
    render(<Surface conversationId="c1" />)
    await waitFor(() => expect(probeCalls()).toHaveLength(1))
    act(() => clearSessionResidue())
    await act(async () => probe.resolve(page('c1', [held])))
    expect(screen.queryByText('Before logout')).not.toBeInTheDocument()
    await act(async () => full.resolve(page('c1', [held])))
    expect(screen.queryByText('Before logout')).not.toBeInTheDocument()
    expect(conversationPageCacheStats().entries).toBe(0)
  })
})
