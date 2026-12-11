import { describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'

const mocked = vi.hoisted(() => ({
  listAgents: vi.fn(async () => [{ id: 'agent-1', name: 'Planner' }]),
  listRuntimeProfiles: vi.fn<(agentId: string) => Promise<{ id: string; name: string; enabled: boolean }[]>>(async () => []),
  execute: vi.fn(async () => ({})),
}))

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('../../../api/client', () => ({
  agentsApi: { list: mocked.listAgents, listRuntimeProfiles: mocked.listRuntimeProfiles },
  plansApi: { execute: mocked.execute },
}))

import PlanExecuteDialog from '../PlanExecuteDialog'

describe('PlanExecuteDialog', () => {
  it('offers the Space Agents when its owner opens it, and executes with the chosen one', async () => {
    const onExecuted = vi.fn(async () => {})
    render(<PlanExecuteDialog open planId="plan-1" onOpenChange={vi.fn()} onExecuted={onExecuted} />)

    await waitFor(() => expect(mocked.listAgents).toHaveBeenCalledWith({ limit: '100' }))
    fireEvent.click(screen.getByRole('button', { name: 'Select agent…' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Planner' }))
    fireEvent.click(screen.getByRole('button', { name: 'Execute' }))

    await waitFor(() => expect(mocked.execute).toHaveBeenCalledWith('plan-1', expect.objectContaining({ agent_id: 'agent-1' })))
    expect(onExecuted).toHaveBeenCalled()
  })
})

it('keeps the selected Agent’s profiles when the previous request arrives late', async () => {
  mocked.listAgents.mockResolvedValueOnce([
    { id: 'agent-a', name: 'Agent A' },
    { id: 'agent-b', name: 'Agent B' },
  ])
  const profileA = { id: 'profile-a', name: 'Profile A', enabled: true }
  let resolveA!: (profiles: typeof profileA[]) => void
  mocked.listRuntimeProfiles
    .mockReturnValueOnce(new Promise(resolve => { resolveA = resolve }))
    .mockResolvedValueOnce([{ id: 'profile-b', name: 'Profile B', enabled: true }])
  render(<PlanExecuteDialog open planId="plan-1" onOpenChange={vi.fn()} onExecuted={vi.fn()} />)

  fireEvent.click(screen.getByRole('button', { name: 'Select agent…' }))
  fireEvent.click(await screen.findByRole('option', { name: 'Agent A' }))
  fireEvent.click(screen.getByRole('button', { name: 'Agent A' }))
  fireEvent.click(screen.getByRole('option', { name: 'Agent B' }))
  fireEvent.click(screen.getByRole('button', { name: 'Use the Agent default' }))
  expect(await screen.findByRole('option', { name: 'Profile B' })).toBeVisible()

  await act(async () => { resolveA([profileA]) })
  expect(screen.queryByRole('option', { name: 'Profile A' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('option', { name: 'Profile B' }))
  fireEvent.click(screen.getByRole('button', { name: 'Execute' }))

  await waitFor(() => expect(mocked.execute).toHaveBeenLastCalledWith('plan-1', expect.objectContaining({
    agent_id: 'agent-b',
    runtime_profile_id: 'profile-b',
  })))
})

it('clears a disabled runtime profile when the dialog reopens', async () => {
  const profile = { id: 'old-profile', name: 'Old profile', enabled: true }
  mocked.listRuntimeProfiles.mockResolvedValueOnce([profile])
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce([{ ...profile, enabled: false }])
  const dialog = (open: boolean) => (
    <PlanExecuteDialog open={open} planId="plan-1" onOpenChange={vi.fn()} onExecuted={vi.fn()} />
  )
  const { rerender } = render(dialog(true))

  fireEvent.click(screen.getByRole('button', { name: 'Select agent…' }))
  fireEvent.click(await screen.findByRole('option', { name: 'Planner' }))
  fireEvent.click(screen.getByRole('button', { name: 'Use the Agent default' }))
  fireEvent.click(await screen.findByRole('option', { name: 'Old profile' }))

  rerender(dialog(false))
  await act(async () => { rerender(dialog(true)) })
  expect(screen.getByRole('button', { name: 'Use the Agent default' })).toBeVisible()
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load runtime profiles.')
  expect(screen.getByRole('button', { name: 'Execute' })).toBeDisabled()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })) })
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Execute' })).toBeEnabled()
  fireEvent.click(screen.getByRole('button', { name: 'Execute' }))

  await waitFor(() => expect(mocked.execute).toHaveBeenLastCalledWith('plan-1', expect.objectContaining({
    agent_id: 'agent-1',
    runtime_profile_id: undefined,
  })))
})
