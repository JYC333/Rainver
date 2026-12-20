import { act, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { agentAttentionApi, roomsApi, runsApi } from '../../api/client'
import { AgentAttentionProvider } from './AgentAttentionProvider'
import type { RoomDetail, RoomMessage } from '../../types/api'
import { ConversationSurface } from '../conversation/ConversationSurface'
import { ConversationScope } from '../conversation/ConversationScope'
import { deferred, run, turn } from './fixtures.test-support'
import { useLocalActivities } from './useLocalActivity'
import { fireEvent } from '@testing-library/react'
import { toast } from 'sonner'

vi.mock('../../contexts/SpaceContext', () => ({ useSpace: () => ({ userId: 'user', activeSpaceId: 'space-a', preferredSpaceId: 'space-a', spaces: [{id:'space-a',name:'A',role:'member'},{id:'space-b',name:'B',role:'owner'}] }) }))
vi.mock('../../api/client', async original => ({
  ...await original<typeof import('../../api/client')>(),
  roomsApi: { messages: vi.fn(), conversationQuota: vi.fn(async () => null), summary: vi.fn(async () => null), sendMessage: vi.fn() },
  runsApi: { get: vi.fn(), turn: vi.fn(), streamTurn: vi.fn() },
  agentAttentionApi: { recordViews: vi.fn(async () => ({ read_count: 0, read_states: [] })), stream: vi.fn(async (_sink, options) => { await new Promise<void>(resolve => options?.signal?.addEventListener('abort', () => resolve(), { once: true })) }) },
}))
// Only the rich editor is stood in for, with the real value shape and route helpers, as the Room suite does.
vi.mock('../agent_groups/RoomMessageComposer', async () => {
  const actual = await vi.importActual<typeof import('../agent_groups/RoomMessageComposer')>('../agent_groups/RoomMessageComposer')
  type Value = ReturnType<typeof actual.emptyRoomMessageComposerValue>
  return {
    ...actual,
    RoomMessageComposer: ({ value, onChange }: { value: { text: string }; onChange: (value: Value) => void }) =>
      <textarea aria-label="Room message" value={value.text} onChange={event => onChange({ ...actual.emptyRoomMessageComposerValue(), text: event.target.value })} />,
  }
})
const detail = { room: { id: 'room-b', project_id: 'project-b', project_folder_id: null }, viewer_can_write: false, agent_members: [] } as unknown as RoomDetail
const message: RoomMessage = { space_id: 'space-b', id: 'message-b', session_id: 'session-b', user_id: 'user', role: 'user', content: 'Visible source message', metadata_json: {}, created_at: '2026-10-21T00:00:00Z' }
function show(onMessagesDisplayed: (ids: string[]) => void, onReadError = vi.fn()) {
  return render(<MemoryRouter><ConversationScope spaceId="space-b" actionUserId="user" actionRole="member">
    <ConversationSurface roomId="room-b" conversationId="session-b" spaceId="space-b" variant="panel" detail={detail} readOnly
      onMessagesDisplayed={onMessagesDisplayed} onReadError={onReadError} />
  </ConversationScope></MemoryRouter>)
}
beforeEach(() => { vi.clearAllMocks() })
describe('workbench shared transcript boundary', () => {
  it('records the Project panel transcript as read through the shared provider', async () => {
    vi.mocked(roomsApi.messages).mockResolvedValue({ items: [message], total: 1, limit: 50, offset: 0 } as never)
    render(<MemoryRouter><AgentAttentionProvider userId="user">
      <ConversationSurface roomId="room-b" conversationId="session-b" spaceId="space-b" variant="panel" detail={detail} readOnly />
    </AgentAttentionProvider></MemoryRouter>)
    expect(await screen.findByText('Visible source message')).toBeVisible()
    await waitFor(() => expect(agentAttentionApi.recordViews).toHaveBeenCalledWith({ space_id: 'space-b', session_id: 'session-b', message_ids: ['message-b'] }, expect.objectContaining({ signal: expect.any(AbortSignal) })))
  })
  it('reports displayed messages after successful mount, while a read-only viewer has no composer', async () => {
    const pending = deferred<Awaited<ReturnType<typeof roomsApi.messages>>>()
    vi.mocked(roomsApi.messages).mockReturnValueOnce(pending.promise)
    const displayed = vi.fn()
    show(displayed)
    expect(displayed).not.toHaveBeenCalled()
    await act(async () => pending.resolve({ items: [message], total: 1, limit: 50, offset: 0 } as never))
    expect(await screen.findByText('Visible source message')).toBeVisible()
    await waitFor(() => expect(displayed).toHaveBeenCalledWith(['message-b']))
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /send/i })).not.toBeInTheDocument()
    expect(roomsApi.messages).toHaveBeenCalledWith('room-b', 'session-b', { limit: 50, offset: 0 }, expect.objectContaining({ spaceId: 'space-b' }))
  })
  it('reports an initial transcript failure without reporting successful display', async () => {
    const error = new Error('read unavailable')
    vi.mocked(roomsApi.messages).mockRejectedValueOnce(error)
    const displayed = vi.fn(), failed = vi.fn()
    show(displayed, failed)
    await waitFor(() => expect(failed).toHaveBeenCalledWith(error))
    expect(displayed).not.toHaveBeenCalled()
  })
  it.each([
    { variant: 'full', writable: false, readOnly: false, retry: true },
    { variant: 'panel', writable: false, readOnly: false, retry: true },
    { variant: 'panel', writable: true, readOnly: false, retry: true },
    { variant: 'panel', writable: false, readOnly: true, retry: false },
  ] as const)('preserves retry defaults for $variant (writer=$writable, readOnly=$readOnly)', async ({ variant, writable, readOnly, retry }) => {
    vi.mocked(roomsApi.messages).mockResolvedValue({
      items: [
        { ...message, metadata_json: { run_ids: ['run-b'] } },
        { ...message, id: 'reply-b', role: 'assistant', run_id: 'run-b' },
      ], total: 2, limit: 50, offset: 0,
    } as never)
    vi.mocked(runsApi.get).mockResolvedValue(run({ status: 'failed', owner_user_id: 'other', instructed_by_user_id: 'other' }))
    vi.mocked(runsApi.turn).mockResolvedValue(turn({ state: 'failed' }))
    render(<MemoryRouter><ConversationScope spaceId="space-b" actionUserId="user" actionRole="member">
      <ConversationSurface roomId="room-b" conversationId="session-b" spaceId="space-b" variant={variant} detail={{ ...detail, viewer_can_write: writable }} readOnly={readOnly} />
    </ConversationScope></MemoryRouter>)
    await waitFor(() => expect(runsApi.turn).toHaveBeenCalledWith('run-b', expect.objectContaining({ spaceId: 'space-b' })))
    const controls = await screen.findAllByTestId('conversation-run-controls-run-b')
    if (retry) expect(controls.some(control => within(control).queryByRole('button', { name: 'Retry turn' }))).toBe(true)
    else expect(screen.queryByRole('button', { name: 'Retry turn' })).not.toBeInTheDocument()
    expect(screen.queryByText(/Only the owner of this work/)).not.toBeInTheDocument()
  })
})

/** What the Agent Work rows are told about this tab's in-flight commands. */
function Hints() {
  const hints = useLocalActivities()
  return <output aria-label="Row hints">{hints.map(hint => `${hint.kind}:${hint.spaceId}:${hint.sessionId}:${hint.phase}:${hint.runIds.join('+')}`).join(' ')}</output>
}
describe('room send feedback for Agent Work rows', () => {
  it('holds a sending hint for the source Space and conversation until the slow send is answered, and drops it on failure', async () => {
    vi.mocked(roomsApi.messages).mockResolvedValue({ items: [message], total: 1, limit: 50, offset: 0 } as never)
    const failing = deferred<never>()
    vi.mocked(roomsApi.sendMessage).mockReturnValueOnce(failing.promise)
    render(<MemoryRouter><AgentAttentionProvider userId="user"><ConversationScope spaceId="space-b" actionUserId="user" actionRole="member">
      <ConversationSurface roomId="room-b" conversationId="session-b" spaceId="space-b" variant="panel" detail={{ ...detail, viewer_can_write: true }} />
    </ConversationScope><Hints /></AgentAttentionProvider></MemoryRouter>)
    const hints = screen.getByLabelText('Row hints')
    fireEvent.change(await screen.findByLabelText('Room message'), { target: { value: 'Please continue' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(hints).toHaveTextContent('sending:space-b:session-b:pending:'))
    await act(async () => failing.reject(new Error('offline')))
    await waitFor(() => expect(hints).toHaveTextContent(/^$/))
    // The retained draft is sent again; once accepted, the hint names the Runs the server started.
    const accepted = deferred<Awaited<ReturnType<typeof roomsApi.sendMessage>>>()
    vi.mocked(roomsApi.sendMessage).mockReturnValueOnce(accepted.promise)
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(hints).toHaveTextContent('sending:space-b:session-b:pending:'))
    await act(async () => accepted.resolve({ message: { ...message, id: 'message-new', content: 'Please continue' }, task_group_ids: [], run_ids: ['run-new'] } as never))
    await waitFor(() => expect(hints).toHaveTextContent('sending:space-b:session-b:confirmed:run-new'))
  })

  it('confirms from the acceptance receipt when the message reread fails: Runs watched, hint kept, no second send', async () => {
    vi.mocked(roomsApi.messages).mockResolvedValue({ items: [message], total: 1, limit: 50, offset: 0 } as never)
    vi.mocked(runsApi.streamTurn).mockImplementation(() => new Promise(() => {}))
    const warning = vi.spyOn(toast, 'warning')
    const failure = vi.spyOn(toast, 'error')
    let failRead!: (error: Error) => void
    vi.mocked(roomsApi.sendMessage).mockImplementationOnce((_room, _session, _body, options) => {
      // The server records the message and names two Runs; reading it back then fails.
      options?.onAccepted?.({ runIds: ['run-a', 'run-b'] })
      return new Promise((_resolve, reject) => { failRead = reject })
    })
    render(<MemoryRouter><AgentAttentionProvider userId="user"><ConversationScope spaceId="space-b" actionUserId="user" actionRole="member">
      <ConversationSurface roomId="room-b" conversationId="session-b" spaceId="space-b" variant="panel" detail={{ ...detail, viewer_can_write: true }} />
    </ConversationScope><Hints /></AgentAttentionProvider></MemoryRouter>)
    const hints = screen.getByLabelText('Row hints')
    const composer = await screen.findByLabelText('Room message')
    fireEvent.change(composer, { target: { value: 'Please continue' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    // Before the reread answers, the receipt alone confirms the hint and starts watching both Runs.
    await waitFor(() => expect(hints).toHaveTextContent('sending:space-b:session-b:confirmed:run-a+run-b'))
    expect(runsApi.streamTurn).toHaveBeenCalledWith('run-a', expect.anything())
    expect(runsApi.streamTurn).toHaveBeenCalledWith('run-b', expect.anything())
    await act(async () => failRead(new Error('read unavailable')))
    // The reread failure is reported as such, not as a failed send; the confirmed hint stays.
    await waitFor(() => expect(warning).toHaveBeenCalledWith('Sent. The conversation could not be reloaded yet; it is retried automatically, so do not send it again.'))
    expect(failure).not.toHaveBeenCalled()
    expect(hints).toHaveTextContent('sending:space-b:session-b:confirmed:run-a+run-b')
    // The draft was consumed by the accepted send, so nothing invites sending it again.
    expect(composer).toHaveValue('')
    expect(roomsApi.sendMessage).toHaveBeenCalledOnce()
  })
})
