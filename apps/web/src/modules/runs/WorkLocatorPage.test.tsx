import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentWorkItem } from '@rainver/protocol'
import { ApiRequestError, agentAttentionApi, runsApi } from '../../api/client'
import { run, turn, work } from '../agent_work/fixtures.test-support'
import RunsModule from './RunsModule'

vi.mock('../../api/client', async original => ({
  ...await original<typeof import('../../api/client')>(),
  queryOperation: vi.fn(async () => ({ status: 'succeeded', data: { items: [], has_more: false } })),
  agentAttentionApi: { item: vi.fn(), itemResults: vi.fn(), setReadState: vi.fn() },
  runsApi: { get: vi.fn(), turn: vi.fn(), artifacts: vi.fn(), authorizationRequests: vi.fn() },
}))
vi.mock('../../contexts/SpaceContext', () => ({ useSpace: () => ({ userId: 'user', activeSpaceId: 'space-b', preferredSpaceId: 'space-b', personalSpaceId: 'home', spacesLoading: false,
  spaces: [{ id: 'space-b', name: 'Team', type: 'team', role: 'owner' }] }) }))

const RUN = '0b8f3a52-6a2c-4a52-9d0e-7a1f6b1c2d3e'
function Where() { const { pathname, search } = useLocation(); return <p data-testid="where">{pathname + search}</p> }
function open(path = `/spaces/space-b/runs/${RUN}`) {
  return render(<MemoryRouter initialEntries={[path]}><Routes>
    <Route path="/spaces/:spaceId/runs/*" element={<RunsModule />} /><Route path="*" element={<Where />} />
  </Routes></MemoryRouter>)
}
const denied = () => new ApiRequestError('not found', 404)
const operations = (...items: AgentWorkItem['operations']) => work({ operations: items })
const session = { kind: 'open_session' as const, space_id: 'space-b', session_id: 'session-b', room_id: 'room-b', agent_id: 'agent-b' }

beforeEach(() => {
  vi.clearAllMocks()
  Element.prototype.scrollTo = vi.fn()
  vi.mocked(agentAttentionApi.setReadState).mockImplementation(async input => ({ subject: input.subject, state_version: 1, unread: false, manual_unread: false, read_at: '2026-10-21T00:00:00Z' }))
  vi.mocked(runsApi.get).mockImplementation(async id => run({ id }))
  vi.mocked(runsApi.turn).mockImplementation(async id => turn({ run_id: id }))
  vi.mocked(runsApi.artifacts).mockResolvedValue({ items: [], total: 0 } as never)
  vi.mocked(runsApi.authorizationRequests).mockResolvedValue([])
})

describe('old execution links', () => {
  it('opens the work list instead of an execution list', async () => {
    open('/spaces/space-b/runs?agent_id=a1')
    expect(await screen.findByTestId('where')).toHaveTextContent('/agent-work')
  })
  it('opens the Task that owns the work, before its conversation', async () => {
    vi.mocked(agentAttentionApi.item).mockResolvedValue(operations(session, { kind: 'open_task', space_id: 'space-b', task_id: 'task-1' }))
    open()
    expect(await screen.findByTestId('where')).toHaveTextContent('/spaces/space-b/tasks/task-1')
    expect(agentAttentionApi.item).toHaveBeenCalledWith({ kind: 'run', source_id: RUN, space_id: 'space-b' }, expect.anything())
  })
  it('opens the conversation when no Task owns the work', async () => {
    vi.mocked(agentAttentionApi.item).mockResolvedValue(operations(session))
    open()
    expect(await screen.findByTestId('where')).toHaveTextContent('/spaces/space-b/projects/project-b/rooms?room=room-b&conversation=session-b')
  })
  it('shows the work in place when the Project of its Room is not shown to this person', async () => {
    vi.mocked(agentAttentionApi.item).mockResolvedValue({ ...operations(session), project_id: null })
    open()
    await waitFor(() => expect(screen.queryByText('Opening the work…')).not.toBeInTheDocument())
    expect(screen.queryByTestId('where')).not.toBeInTheDocument()
  })
  it('does not send a summary reader into a conversation they cannot read', async () => {
    vi.mocked(agentAttentionApi.item).mockResolvedValue({ ...operations(session), access_level: 'summary', read_states: [] })
    open()
    expect(await screen.findByRole('heading', { name: 'Build the report' })).toBeVisible()
    expect(screen.queryByTestId('where')).not.toBeInTheDocument()
    expect(runsApi.turn).not.toHaveBeenCalled()
  })
  it('shows work without a Task or conversation in place, with its result and outputs and no identifiers', async () => {
    vi.mocked(agentAttentionApi.item).mockResolvedValue(work())
    vi.mocked(runsApi.artifacts).mockResolvedValue({ items: [{ id: 'artifact-1', title: 'Launch report' }], total: 1 } as never)
    const { container } = open()
    expect(await screen.findByText('The report is ready.')).toBeVisible()
    expect(await screen.findByRole('link', { name: 'Launch report' })).toHaveAttribute('href', '/spaces/space-b/artifacts/artifact-1')
    expect(container.textContent).not.toMatch(/0b8f3a52|run-b|\bRuns?\b/)
    expect(container.querySelector('a[href*="/runs"]')).toBeNull()
  })
  it('reports a bounded background step in words when it is nobody’s Agent work', async () => {
    vi.mocked(agentAttentionApi.item).mockRejectedValue(denied())
    vi.mocked(runsApi.get).mockResolvedValue(run({ id: RUN, execution_kind: 'provider_task', agent_id: null as never, status: 'failed', project_id: 'project-b', error_json: { error_code: 'provider_rate_limited' } }))
    const { container } = open()
    expect(await screen.findByRole('heading', { name: 'Background processing' })).toBeVisible()
    expect(screen.getByRole('status')).toHaveTextContent('Try again where it was requested.')
    expect(screen.getByRole('link', { name: 'Open Project' })).toHaveAttribute('href', '/spaces/space-b/projects/project-b')
    expect(container.textContent).not.toMatch(/provider_rate_limited|0b8f3a52/)
  })
  it('keeps Agent work that was refused unavailable, even when its execution can still be read', async () => {
    vi.mocked(agentAttentionApi.item).mockRejectedValue(denied())
    vi.mocked(runsApi.get).mockResolvedValue(run({ id: RUN, linked_tasks: [] }))
    open()
    expect(await screen.findByText('This work is not available')).toBeVisible()
    expect(screen.queryByText('Background processing')).not.toBeInTheDocument()
  })
  it('says the work is unavailable and where to go when it is gone or withheld', async () => {
    vi.mocked(agentAttentionApi.item).mockRejectedValue(denied())
    vi.mocked(runsApi.get).mockRejectedValue(denied())
    open()
    expect(await screen.findByText('This work is not available')).toBeVisible()
    expect(screen.getByRole('link', { name: 'Open Conversations' })).toHaveAttribute('href', '/agent-work')
    expect(screen.getByRole('link', { name: 'Open Tasks' })).toHaveAttribute('href', '/spaces/space-b/tasks')
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  })
  it('offers a retry when the work could not be read, without calling it gone', async () => {
    vi.mocked(agentAttentionApi.item).mockRejectedValueOnce(new ApiRequestError('busy', 503)).mockResolvedValue(work())
    open()
    expect(await screen.findByText('Could not open this work')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('The report is ready.')).toBeVisible()
    await waitFor(() => expect(runsApi.get).toHaveBeenCalledWith('run-b', expect.objectContaining({ spaceId: 'space-b' })))
  })
})
