import { ApiRequestError } from '../../api/transport'
import { TransferReview } from './TransferReview'
import { personalAssistantApi } from '../../api/personalAssistant'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { projectsApi } from '../../api/projects'
import { roomsApi } from '../../api/rooms'
import type { Room, RoomDetail } from '../../types/api'
import { RoomHandoff } from './RoomHandoff'

vi.mock('../../api/rooms', () => ({ roomsApi: { list: vi.fn(), get: vi.fn(), conversations: vi.fn(), sendMessage: vi.fn() } }))
vi.mock('../../api/projects', () => ({ projectsApi: { list: vi.fn() } }))
const BOTH = [{ id: 'personal', name: 'Me', type: 'personal' }, { id: 'team', name: 'Lab', type: 'team' }]
const spaceContext = vi.hoisted(() => ({ spaces: [] as { id: string; name: string; type: string }[] }))
vi.mock('../../contexts/SpaceContext', () => ({
  useSpace: () => ({ activeSpaceId: null, preferredSpaceId: 'personal', spaces: spaceContext.spaces }),
}))

const room = (id: string, space: string, title: string, extra: Partial<Room> = {}): Room => ({
  id, space_id: space, project_id: `project-${space}`, project_folder_id: null, created_by_user_id: 'user-1', title,
  status: 'active', created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z', archived_at: null,
  is_mainline: false, ...extra,
})
const member = (agent: string, name: string, extra: Partial<RoomDetail['agent_members'][number]> = {}) => ({
  id: `member-${agent}`, space_id: 'team', room_id: 'room-team', agent_id: agent, agent_name: name, agent_kind: 'standard',
  role: 'member' as const, status: 'active' as const, trigger_policy: 'owner_only' as const,
  created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z', ...extra,
})

describe('the personal Assistant’s Room handoff', () => {
  beforeEach(() => {
    spaceContext.spaces = BOTH
    vi.mocked(roomsApi.list).mockImplementation(async (_params, options) => ({
      items: options?.spaceId === 'team'
        ? [room('room-team', 'team', 'Project conversation', { is_mainline: true }), room('room-old', 'team', 'Old', { status: 'archived' })]
        : [room('room-mine', 'personal', 'Drafts')],
      total: 1, limit: 100, offset: 0,
    }))
    vi.mocked(projectsApi.list).mockImplementation(async (_params, options) => ({
      items: [{ id: `project-${options?.spaceId}`, name: options?.spaceId === 'team' ? 'Thesis' : 'Notes' }], total: 1, limit: 200, offset: 0,
    }) as never)
    vi.mocked(roomsApi.get).mockResolvedValue({
      room: room('room-team', 'team', 'Project conversation', { is_mainline: true }), user_members: [], viewer_can_write: false,
      other_member_names: ['Ana'], agent_count: 3,
      agent_members: [member('agent-m', 'Manager', { role: 'manager' }), member('agent-r', 'Reviewer'), member('agent-x', 'Gone', { status: 'removed' })],
    } as RoomDetail)
    vi.mocked(roomsApi.conversations).mockResolvedValue({
      items: [{ id: 'session-1', space_id: 'team', room_id: 'room-team', project_id: 'project-team', title: 'Chapter 2', status: 'active',
        created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z' }],
      total: 1, limit: 50, offset: 0,
    })
  })
  afterEach(() => { cleanup(); vi.resetAllMocks() })

  /** Choose `name` in the shared Select labelled `label`. */
  async function choose(label: string, name: string) {
    fireEvent.click(await screen.findByRole('button', { name: label }))
    fireEvent.click(screen.getByRole('option', { name }))
  }

  it('reviews only chosen text and sends once to the reviewed conversation', async () => {
    const preview = vi.spyOn(personalAssistantApi, 'preview').mockResolvedValue({
      preview_id: 'once', project: 'Thesis', room: 'Lab', conversation: 'Chapter 2',
      recipient: 'Reviewer', chair: 'Manager', host: 'Lab desktop', audience: ['Ana', 'Me'], restricted: false,
    } as never)
    const transfer = vi.spyOn(personalAssistantApi, 'transfer').mockResolvedValue({})
    render(<MemoryRouter><RoomHandoff onNavigate={vi.fn()} source={{
      session_id: 'private', busy: false, failed: false, has_older: false, messages: [
        { id: 'mine', role: 'user', content: 'Chosen', input_parts: [] },
        { id: 'other', role: 'assistant', content: 'Leave here' },
      ],
    }} /></MemoryRouter>)
    await choose('Room', 'Thesis Room · Lab')
    await choose('Agent', 'Reviewer')
    await choose('Conversation', 'Chapter 2')
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Check this' } })
    fireEvent.click(screen.getByText(/Include recent/))
    fireEvent.click(screen.getByText(/Chosen/))
    fireEvent.click(screen.getByText('Review before sending'))
    expect(await screen.findByText(/Visible to Ana, Me/)).toBeVisible()
    expect(screen.getByText(/Lab desktop/)).toBeVisible()
    expect(screen.queryByText(/Leave here/)).toBeNull()
    expect(transfer).not.toHaveBeenCalled()
    expect(preview).toHaveBeenCalledWith({
      session_id: 'private', summary: 'Check this', history: [{ id: 'mine', role: 'user', content: 'Chosen' }],
      target: { space_id: 'team', project_id: 'project-team', room_id: 'room-team', conversation_id: 'session-1', agent_id: 'agent-r' },
    })
    fireEvent.click(screen.getByText('Authorize and send once'))
    expect(await screen.findByText(/Sent\. Open/)).toBeVisible()
    expect(transfer).toHaveBeenCalledWith(preview.mock.calls[0]![0], 'once')
    preview.mockRestore()
    transfer.mockRestore()
  })

  it('lists the person’s active Rooms in every Space, reads the chosen one in its own Space, and only links to the conversation chosen', async () => {
    const onNavigate = vi.fn()
    render(<MemoryRouter><RoomHandoff onNavigate={onNavigate} /></MemoryRouter>)

    fireEvent.click(await screen.findByRole('button', { name: 'Room' }))
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['Choose…', 'Drafts · Me', 'Thesis Room · Lab'])
    fireEvent.click(screen.getByRole('option', { name: 'Thesis Room · Lab' }))
    await waitFor(() => expect(roomsApi.get).toHaveBeenCalledWith('room-team', { spaceId: 'team' }))
    expect(roomsApi.conversations).toHaveBeenCalledWith('room-team', { limit: 50, offset: 0 }, { spaceId: 'team' })
    expect(roomsApi.list).toHaveBeenCalledWith({ limit: 50, offset: 0 }, expect.objectContaining({ spaceId: 'team' }))

    fireEvent.click(await screen.findByRole('button', { name: 'Agent' }))
    // The Room's active roster only.
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['Choose…', 'Manager (manager)', 'Reviewer'])
    fireEvent.click(screen.getByRole('option', { name: 'Reviewer' }))
    // No conversation is assumed: the person chooses a new one or an existing one.
    expect(screen.getByRole('button', { name: 'Conversation' })).toHaveTextContent('Choose…')
    expect(screen.queryByRole('link', { name: 'Open in Room' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open in Room' })).toBeDisabled()

    await choose('Conversation', 'New conversation')
    expect(await screen.findByRole('link', { name: 'Open in Room' }))
      .toHaveAttribute('href', '/spaces/team/projects/project-team/rooms?room=room-team&new=1&recipient=agent-r')
    await choose('Conversation', 'Chapter 2')
    expect(screen.getByRole('link', { name: 'Open in Room' }))
      .toHaveAttribute('href', '/spaces/team/projects/project-team/rooms?room=room-team&conversation=session-1&recipient=agent-r')
    fireEvent.click(screen.getByRole('link', { name: 'Open in Room' }))
    expect(onNavigate).toHaveBeenCalledTimes(1)
    // Choosing and opening writes nothing: the message is the person's own, sent from the Room.
    expect(roomsApi.sendMessage).not.toHaveBeenCalled()
  })

  it('keeps the other Spaces’ Rooms choosable when one Space cannot be read, and retries that Space alone', async () => {
    const base = vi.mocked(roomsApi.list).getMockImplementation()!
    let teamRefuses = true
    vi.mocked(roomsApi.list).mockImplementation(async (params, options) => {
      if (options?.spaceId === 'team' && teamRefuses) throw new Error('refused')
      return base(params, options)
    })
    render(<MemoryRouter><RoomHandoff onNavigate={() => {}} /></MemoryRouter>)

    expect(await screen.findByRole('alert')).toHaveTextContent('Rooms in Lab could not be loaded.')
    fireEvent.click(screen.getByRole('button', { name: 'Room' }))
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['Choose…', 'Drafts · Me'])
    fireEvent.click(screen.getByRole('option', { name: 'Drafts · Me' }))
    await waitFor(() => expect(roomsApi.get).toHaveBeenCalledWith('room-mine', { spaceId: 'personal' }))

    teamRefuses = false
    const reads = vi.mocked(roomsApi.list).mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(screen.queryByText('Rooms in Lab could not be loaded.')).not.toBeInTheDocument())
    expect(vi.mocked(roomsApi.list).mock.calls.slice(reads).map(call => call[1]?.spaceId)).toEqual(['team'])
    // The Room already chosen stays chosen; the retried Space's Rooms join the list.
    expect(screen.getByRole('button', { name: 'Room' })).toHaveTextContent('Drafts · Me')
    fireEvent.click(screen.getByRole('button', { name: 'Room' }))
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['Choose…', 'Drafts · Me', 'Thesis Room · Lab'])
  })

  it('drops a late answer for a Space the person no longer belongs to', async () => {
    const base = vi.mocked(roomsApi.list).getMockImplementation()!
    let answerTeam: () => void = () => {}
    vi.mocked(roomsApi.list).mockImplementation((params, options) => options?.spaceId === 'team'
      ? new Promise(resolve => { answerTeam = () => resolve(base(params, options)) })
      : base(params, options))
    const view = render(<MemoryRouter><RoomHandoff onNavigate={() => {}} /></MemoryRouter>)
    expect(await screen.findByText('Still loading Rooms in Lab.')).toBeInTheDocument()

    spaceContext.spaces = [BOTH[0]!]
    view.rerender(<MemoryRouter><RoomHandoff onNavigate={() => {}} /></MemoryRouter>)
    await waitFor(() => expect(screen.queryByText('Still loading Rooms in Lab.')).not.toBeInTheDocument())
    await act(async () => { answerTeam() })
    fireEvent.click(await screen.findByRole('button', { name: 'Room' }))
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['Choose…', 'Drafts · Me'])
  })

  it('reads further Rooms and conversations a page at a time when the person asks', async () => {
    vi.mocked(roomsApi.list).mockImplementation(async (params, options) => {
      if (options?.spaceId !== 'team') return { items: [], total: 0, limit: 50, offset: 0 }
      return params?.offset
        ? { items: [room('room-later', 'team', 'Later')], total: 2, limit: 50, offset: 1 }
        : { items: [room('room-team', 'team', 'Project conversation', { is_mainline: true })], total: 2, limit: 50, offset: 0 }
    })
    vi.mocked(roomsApi.get).mockImplementation(async id => ({
      room: room(id, 'team', 'Later'), user_members: [], viewer_can_write: false, other_member_names: [], agent_count: 1,
      agent_members: [member('agent-r', 'Reviewer')],
    }) as RoomDetail)
    const conversation = (id: string, title: string) => ({ id, space_id: 'team', room_id: 'room-later', project_id: 'project-team', title,
      status: 'active' as const, created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z' })
    vi.mocked(roomsApi.conversations).mockImplementation(async (_id, params) => params?.offset
      ? { items: [conversation('session-old', 'Older thread')], total: 2, limit: 50, offset: 1 }
      : { items: [conversation('session-new', 'Recent thread')], total: 2, limit: 50, offset: 0 })
    render(<MemoryRouter><RoomHandoff onNavigate={() => {}} /></MemoryRouter>)

    fireEvent.click(await screen.findByRole('button', { name: 'More Rooms in Lab' }))
    await waitFor(() => expect(roomsApi.list).toHaveBeenCalledWith({ limit: 50, offset: 1 }, expect.objectContaining({ spaceId: 'team' })))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'More Rooms in Lab' })).not.toBeInTheDocument())
    await choose('Room', 'Later · Lab')
    fireEvent.click(await screen.findByRole('button', { name: 'More conversations' }))
    await waitFor(() => expect(roomsApi.conversations).toHaveBeenLastCalledWith('room-later', { limit: 50, offset: 1 }, { spaceId: 'team' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'More conversations' })).not.toBeInTheDocument())
    await choose('Conversation', 'Older thread')
    await choose('Agent', 'Reviewer')
    expect(screen.getByRole('link', { name: 'Open in Room' }))
      .toHaveAttribute('href', '/spaces/team/projects/project-team/rooms?room=room-later&conversation=session-old&recipient=agent-r')
    // Each read was one page, only when asked.
    expect(roomsApi.list).toHaveBeenCalledTimes(3)
    expect(roomsApi.conversations).toHaveBeenCalledTimes(2)
  })

  it('says which Space failed when no Room can be read', async () => {
    vi.mocked(roomsApi.list).mockRejectedValue(new Error('refused'))
    render(<MemoryRouter><RoomHandoff onNavigate={() => {}} /></MemoryRouter>)
    await waitFor(() => expect(screen.getAllByRole('alert').map(alert => alert.textContent))
      .toEqual(['Rooms in Me could not be loaded.', 'Rooms in Lab could not be loaded.']))
    expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(2)
  })
})

it('reviews again after a busy refusal but only retries the original request after a lost receipt', async () => {
  const busy = new ApiRequestError('busy', 409, 'operation_conflict', { error: { metadata: { code: 'conversation_turn_in_progress' } } })
  const preview = vi.spyOn(personalAssistantApi, 'preview').mockRejectedValueOnce(busy)
    .mockResolvedValueOnce({ preview_id: 'first', audience: ['Ana'] } as never)
    .mockResolvedValueOnce({ preview_id: 'second', audience: ['Ana'] } as never)
  const transfer = vi.spyOn(personalAssistantApi, 'transfer').mockRejectedValueOnce(busy)
    .mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new ApiRequestError('hidden', 404, 'operation_not_found'))
  render(<TransferReview source={{ session_id: 'private', busy: false, failed: false, has_older: false, messages: [] }}
    target={{ space_id: 's', project_id: 'p', room_id: 'r', conversation_id: 'c', agent_id: 'a' }} />)
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Keep this' } })
  const review = () => fireEvent.click(screen.getByText('Review before sending'))
  review()
  expect(await screen.findByText(/active or queued/)).toBeVisible()
  for (const key of ['first', 'second']) {
    review()
    fireEvent.click(await screen.findByText('Authorize and send once'))
    if (key === 'first') {
      expect(await screen.findByText(/active or queued/)).toBeVisible()
      expect(screen.getByRole('textbox')).toHaveValue('Keep this')
    }
  }
  fireEvent.click(await screen.findByText('Retry the same request'))
  expect(await screen.findByText(/No receipt is available/)).toBeVisible()
  expect(screen.queryByText(/Ana|Authorize|Review before|Retry/)).toBeNull()
  expect(transfer.mock.calls.map(call => call[1])).toEqual(['first', 'second', 'second'])
  expect(transfer.mock.calls[2]).toEqual(transfer.mock.calls[1])
  preview.mockRestore()
  transfer.mockRestore()
})
