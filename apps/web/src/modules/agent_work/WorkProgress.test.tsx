import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, expect, it, vi } from 'vitest'
import type { AgentWorkItem } from '@rainver/protocol'
import { ApiRequestError, agentAttentionApi, runsApi } from '../../api/client'
import { run, turn, work, workRun } from './fixtures.test-support'
import { WorkProgress } from './WorkProgress'

vi.mock('../../api/client', async original => ({
  ...await original<typeof import('../../api/client')>(),
  queryOperation: vi.fn(async () => ({ status: 'succeeded', data: { items: [], has_more: false } })),
  agentAttentionApi: { item: vi.fn(), itemResults: vi.fn(), setReadState: vi.fn() },
  runsApi: { get: vi.fn(), turn: vi.fn(), artifacts: vi.fn(), authorizationRequests: vi.fn(), resume: vi.fn() },
}))
vi.mock('../../contexts/SpaceContext', () => ({ useSpace: () => ({ userId: 'user', activeSpaceId: 'space-b', preferredSpaceId: 'space-b', spaces: [{ id: 'space-b', name: 'Team', role: 'owner' }] }) }))

const task = (overrides: Partial<AgentWorkItem> = {}) => work({ identity: { kind: 'task', source_id: 'task-1' }, title: 'Ship it',
  operations: [{ kind: 'open_task', space_id: 'space-b', task_id: 'task-1' }], ...overrides })
const show = (refreshToken = 0) => <MemoryRouter><WorkProgress spaceId="space-b" kind="task" sourceId="task-1" refreshToken={refreshToken}
  empty="Nothing started" hint="A finished turn does not complete the Task." /></MemoryRouter>

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(agentAttentionApi.setReadState).mockImplementation(async input => ({ subject: input.subject, state_version: 1, unread: false, manual_unread: false, read_at: '2026-10-21T00:00:00Z' }))
  vi.mocked(runsApi.get).mockImplementation(async id => run({ id }))
  vi.mocked(runsApi.turn).mockImplementation(async id => turn({ run_id: id }))
  vi.mocked(runsApi.artifacts).mockResolvedValue({ items: [], total: 0 } as never)
  vi.mocked(runsApi.authorizationRequests).mockResolvedValue([])
})

it('shows one progress for a Task however many executions, retries and delegations it took, and does not call it complete', async () => {
  vi.mocked(agentAttentionApi.item).mockResolvedValue(task({ group: 'working', visible_run_count: 4, runs: [
    workRun({ run_id: 'live', status: 'running', started_at: '2026-10-20T12:00:00Z', ended_at: null }),
    workRun({ run_id: 'child', delegation_id: 'delegation', status: 'failed', ended_at: '2026-10-20T11:59:00Z' }),
    workRun({ run_id: 'retried', status: 'failed', retry_superseded: true, ended_at: '2026-10-20T11:00:00Z' }),
    workRun({ run_id: 'first', ended_at: '2026-10-20T10:00:00Z' }),
  ] }))
  const { container } = render(show())
  expect(await screen.findByText('The report is ready.')).toBeVisible()
  expect(screen.getByText('Working')).toBeVisible()
  expect(screen.getByText('A finished turn does not complete the Task.')).toBeVisible()
  expect(vi.mocked(runsApi.turn).mock.calls.map(([id]) => id)).toEqual(['live'])
  expect(container.textContent).not.toMatch(/\bRuns?\b|retried|child|failed/i)
})
it('keeps a decision the Task needs where it can be made, then rereads the Task', async () => {
  vi.mocked(agentAttentionApi.item).mockResolvedValue(task({ group: 'needs_you', runs: [workRun({ run_id: 'held', status: 'waiting_for_review', ended_at: null })],
    reasons: [{ kind: 'run_decision', run_id: 'held', responsible: { kind: 'user', id: 'user', display_name: 'Ada' } }] }))
  vi.mocked(runsApi.get).mockImplementation(async id => run({ id, status: 'waiting_for_review', error_json: { supervisor_review: true } }))
  vi.mocked(runsApi.resume).mockResolvedValue({} as never)
  render(show())
  expect(await screen.findByText('Your decision is needed')).toBeVisible()
  const reads = vi.mocked(agentAttentionApi.item).mock.calls.length
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
  await waitFor(() => expect(runsApi.resume).toHaveBeenCalledWith('held', expect.objectContaining({ spaceId: 'space-b' })))
  await waitFor(() => expect(vi.mocked(agentAttentionApi.item).mock.calls.length).toBeGreaterThan(reads))
})
it('opens the Task’s outputs on demand from the server’s own pages', async () => {
  vi.mocked(agentAttentionApi.item).mockResolvedValue(task())
  vi.mocked(agentAttentionApi.itemResults).mockResolvedValue({ runs: [workRun({ agent_name: 'Builder' })], next_cursor: null })
  vi.mocked(runsApi.artifacts).mockResolvedValue({ items: [{ id: 'artifact-1', title: 'Launch report' }], total: 1 } as never)
  render(show())
  fireEvent.click(await screen.findByRole('button', { name: 'Outputs and options' }))
  const drawer = await screen.findByRole('dialog', { name: 'Outputs and options' })
  expect(await within(drawer).findByRole('link', { name: 'Launch report' })).toHaveAttribute('href', '/spaces/space-b/artifacts/artifact-1')
  expect(agentAttentionApi.itemResults).toHaveBeenCalledWith({ kind: 'task', source_id: 'task-1', space_id: 'space-b' }, { cursor: null, limit: 5 }, expect.anything())
})
it('says once that the work left nothing when its isolated checkout holds no changes', async () => {
  vi.mocked(agentAttentionApi.item).mockResolvedValue(task())
  vi.mocked(agentAttentionApi.itemResults).mockResolvedValue({ runs: [workRun({ agent_name: 'Builder' })], next_cursor: null })
  vi.mocked(runsApi.get).mockImplementation(async id => run({ id, contract_snapshot_json: { execution_workspace_version: 1 }, workspace_changes: [] }))
  render(show())
  fireEvent.click(await screen.findByRole('button', { name: 'Outputs and options' }))
  const drawer = await screen.findByRole('dialog', { name: 'Outputs and options' })
  expect(await within(drawer).findByText('No files or code changes were left by this work.')).toBeVisible()
  // The current work keeps its entry, because its options do not depend on any file.
  expect(within(within(drawer).getByRole('region', { name: 'Builder' })).getByText('Sharing, data access and reuse')).toBeVisible()
})
it('tells “nothing started” apart from a progress that could not be read', async () => {
  vi.mocked(agentAttentionApi.item).mockRejectedValueOnce(new ApiRequestError('none', 404))
  const view = render(show())
  expect(await screen.findByText('Nothing started')).toBeVisible()
  vi.mocked(agentAttentionApi.item).mockRejectedValueOnce(new ApiRequestError('busy', 503))
  view.rerender(show(1))
  expect(await screen.findByRole('alert')).toHaveTextContent('Progress could not be loaded.')
  expect(screen.queryByText('Nothing started')).not.toBeInTheDocument()
  vi.mocked(agentAttentionApi.item).mockResolvedValue(task())
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByText('The report is ready.')).toBeVisible()
})
