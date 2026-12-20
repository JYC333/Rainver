import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { expect, it, vi } from 'vitest'
import { plansApi } from '../../../api/client'
import { ApiRequestError } from '../../../api/transport'
import PlanDetailPage from '../PlanDetailPage'

vi.mock('../../../api/client', () => ({ plansApi: { get: vi.fn() } }))
let userId = 'user-1'
vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => ({ activeSpaceId: 'space-1', userId }) }))
vi.mock('../PlanExecuteDialog', () => ({ default: () => null }))

function planRoute() {
  return (<MemoryRouter initialEntries={['/plans/p1']}><Routes>
    <Route path="/plans/:planId" element={<PlanDetailPage />} />
  </Routes></MemoryRouter>)
}

it('keeps the loaded plan after refresh fails and clears it when a retry returns 404', async () => {
  vi.mocked(plansApi.get)
    .mockResolvedValueOnce({ id: 'p1', name: 'Example plan', status: 'draft', source_task_id: 't1' } as never)
    .mockRejectedValueOnce(new ApiRequestError('Dependency not found', 500))
    .mockRejectedValueOnce(new ApiRequestError('Plan unavailable', 404))
  render(planRoute())
  expect(await screen.findByRole('heading', { name: 'Example plan' })).toBeVisible()

  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the plan.')
  expect(screen.getByRole('heading', { name: 'Example plan' })).toBeVisible()

  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  expect(await screen.findByText('Plan not found or not accessible')).toBeVisible()
  expect(screen.queryByRole('heading', { name: 'Example plan' })).not.toBeInTheDocument()
})

it('clears the previous account’s plan and rechecks access in the same space', async () => {
  vi.mocked(plansApi.get)
    .mockResolvedValueOnce({ id: 'p1', name: 'Previous account plan', status: 'draft', source_task_id: 't1' } as never)
    .mockRejectedValueOnce(new ApiRequestError('Plan unavailable', 404))
  const { rerender } = render(planRoute())
  expect(await screen.findByRole('heading', { name: 'Previous account plan' })).toBeVisible()

  userId = 'user-2'
  try {
    rerender(planRoute())
    expect(screen.queryByText('Previous account plan')).not.toBeInTheDocument()
    expect(await screen.findByText('Plan not found or not accessible')).toBeVisible()
  } finally {
    userId = 'user-1'
  }
})

it('says what an unfinished step needs without execution or binding names', async () => {
  const node = { id: 'n', node_key: 'a', node_kind: 'task', status: 'blocked', risk_level: 'low', description: null, approval_proposal_id: null, capability_id: null }
  vi.mocked(plansApi.get).mockResolvedValueOnce({ id: 'p1', name: 'Example plan', status: 'active', source_task_id: 't1', current_version: {
    version: 1, status: 'approved', definition_json: {}, budget_json: {}, nodes: [
      { ...node, id: 'n1', title: 'First', blocked_reason: 'Node Run failed' },
      { ...node, id: 'n2', title: 'Second', blocked_reason: 'input_binding_unresolved:report:missing' },
    ] } } as never)
  render(planRoute())
  expect(await screen.findByText('This step did not finish. Open the source task to see what is needed.')).toBeVisible()
  expect(screen.getByText('This step could not start: it needs a result that an earlier step did not produce.')).toBeVisible()
  expect(screen.queryByText(/Node Run|input_binding/)).not.toBeInTheDocument()
})
