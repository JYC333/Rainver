import { act, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { expect, it, vi } from 'vitest'
import { agentsApi } from '../../api/client'
import { AgentExecutionPicker } from './AgentExecutionPicker'

vi.mock('../../api/client', () => ({
  agentsApi: { get: vi.fn(), list: vi.fn(), listRuntimeProfiles: vi.fn(), conversationBackends: vi.fn(), saveConversationSessionConfig: vi.fn() },
}))
vi.mock('../../core/spaceNav', async () => ({ SpaceLink: (await import('react-router-dom')).Link }))

vi.mock('../../modules/conversation/ConversationSessionConfig', () => ({
  ConversationSessionConfig: () => null,
  mergeSessionConfig: (_options: unknown, value: unknown) => value,
  SavedConversationSessionConfig: ({ onSave }: { onSave: (value: []) => Promise<void> }) =>
    <button onClick={() => void onSave([])}>Save fixture</button>,
}))

const picker = (agent_id: string) => <MemoryRouter><AgentExecutionPicker
    spaceId="space" userId="owner" value={{ agent_id, runtime_profile_id: '' }} onChange={vi.fn()}
  /></MemoryRouter>

it('waits for both reads and releases profile loading when the selected Agent is cleared', async () => {
  let finish!: () => void
  vi.mocked(agentsApi.list).mockReturnValue(new Promise(resolve => { finish = () => resolve([]) }))
  vi.mocked(agentsApi.listRuntimeProfiles).mockReturnValue(new Promise(() => {}))
  const view = render(picker('agent'))
  expect(agentsApi.list).toHaveBeenCalledWith({ status: 'active', limit: '100', created_by_user_id: 'owner' }, { spaceId: 'space' })
  await act(async () => { finish() })
  expect(screen.getByRole('status')).toBeInTheDocument()
  view.rerender(picker(''))
  expect(screen.queryByRole('status')).toBeNull()
})

it.each(['list', 'profiles'] as const)('keeps the right error when clearing the Agent after a %s failure', async failedRead => {
  vi.mocked(agentsApi.list).mockImplementation(async () => {
    if (failedRead === 'list') throw new Error('List unavailable')
    return []
  })
  vi.mocked(agentsApi.listRuntimeProfiles).mockImplementation(async () => {
    if (failedRead === 'profiles') throw new Error('Profiles unavailable')
    return []
  })
  const view = render(picker('agent'))
  await screen.findByRole('alert')
  view.rerender(picker(''))
  if (failedRead === 'list') expect(screen.getByRole('alert')).toBeInTheDocument()
  else expect(screen.queryByRole('alert')).toBeNull()
})

it.each(['current', 'changed'] as const)('applies a save response only to the current conversation (%s)', async scope => {
  vi.mocked(agentsApi.list).mockResolvedValue([])
  vi.mocked(agentsApi.listRuntimeProfiles).mockResolvedValue([])
  vi.mocked(agentsApi.conversationBackends).mockResolvedValue({
    options: [{ runtime_profile_id: 'profile', session_config_options: [{ category: 'mode' }] }],
  } as Awaited<ReturnType<typeof agentsApi.conversationBackends>>)
  let finish!: () => void
  vi.mocked(agentsApi.saveConversationSessionConfig).mockReturnValueOnce(new Promise(resolve => {
    finish = () => resolve({ session_config: [] } as Awaited<ReturnType<typeof agentsApi.saveConversationSessionConfig>>)
  }))
  const onChange = vi.fn()
  const selected = (sessionId: string) => <MemoryRouter><AgentExecutionPicker
    spaceId="space" userId="owner" value={{ agent_id: 'agent', runtime_profile_id: 'profile' }}
    sessionId={sessionId} onChange={onChange}
  /></MemoryRouter>
  const view = render(selected('first'))
  fireEvent.click(await screen.findByRole('button', { name: 'Save fixture' }))
  view.rerender(selected(scope === 'changed' ? 'second' : 'first'))
  await screen.findByRole('button', { name: 'Save fixture' })
  await act(async () => { finish() })
  if (scope === 'changed') expect(onChange).not.toHaveBeenCalled()
  else expect(onChange).toHaveBeenCalledExactlyOnceWith({ agent_id: 'agent', runtime_profile_id: 'profile', session_config: [] })
})

it('names the bound Assistant and profile even when they are outside the editable options', async () => {
  vi.mocked(agentsApi.get).mockResolvedValueOnce({ id: 'assistant-id', name: 'Space Assistant', status: 'active' } as never)
  vi.mocked(agentsApi.listRuntimeProfiles).mockResolvedValueOnce([
    { id: 'profile-id', name: 'Existing profile', enabled: false },
  ] as never)
  vi.mocked(agentsApi.conversationBackends).mockResolvedValueOnce({ options: [] } as never)
  render(<MemoryRouter><AgentExecutionPicker
    spaceId="space" userId="owner" profileLocked
    value={{ agent_id: 'assistant-id', runtime_profile_id: 'profile-id' }} onChange={vi.fn()}
  /></MemoryRouter>)
  expect(await screen.findByText(/Space Assistant/)).toBeInTheDocument()
  expect(screen.getByText(/Existing profile/)).toBeInTheDocument()
  expect(screen.queryByText(/No enabled configuration available/)).not.toBeInTheDocument()
  expect(screen.getByRole('alert')).toHaveTextContent('The bound execution is unavailable')
  expect(screen.queryByText(/configured defaults apply/i)).not.toBeInTheDocument()
  expect(agentsApi.get).toHaveBeenCalledWith('assistant-id', { spaceId: 'space' })
})

it('reports an archived bound Agent as unavailable when profiles cannot be read', async () => {
  vi.mocked(agentsApi.get).mockResolvedValueOnce({ id: 'archived-agent', name: 'Archived Agent', status: 'archived' } as never)
  vi.mocked(agentsApi.listRuntimeProfiles).mockRejectedValueOnce(new Error('Not found'))
  vi.mocked(agentsApi.conversationBackends).mockResolvedValueOnce({ options: [] } as never)
  render(<MemoryRouter><AgentExecutionPicker
    spaceId="space" userId="owner" profileLocked
    value={{ agent_id: 'archived-agent', runtime_profile_id: 'profile-id' }} onChange={vi.fn()}
  /></MemoryRouter>)
  expect(await screen.findByText(/The bound execution is unavailable/)).toBeInTheDocument()
  expect(screen.getByText(/Archived Agent/)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument()
})

it('drops old session options when switching profiles without a validity callback', async () => {
  const onChange = vi.fn()
  vi.mocked(agentsApi.list).mockResolvedValueOnce([])
  vi.mocked(agentsApi.listRuntimeProfiles).mockResolvedValueOnce([
    { id: 'old', name: 'Old profile', enabled: true, runtime_key: 'opencode', provider_binding: {} },
    { id: 'new', name: 'New profile', enabled: true, runtime_key: 'opencode', provider_binding: {} },
  ] as never)
  vi.mocked(agentsApi.conversationBackends).mockResolvedValueOnce({ options: [] } as never)
  render(<MemoryRouter><AgentExecutionPicker
    spaceId="space" userId="owner" onChange={onChange}
    value={{ agent_id: 'agent', runtime_profile_id: 'old', session_config: [
      { id: 'mode', type: 'select', category: 'mode', value: 'old-mode' },
    ] }}
  /></MemoryRouter>)
  await screen.findByText(/Old profile/)
  fireEvent.click(screen.getByRole('button', { name: 'Runtime configuration' }))
  fireEvent.click(await screen.findByRole('option', { name: /New profile/ }))
  expect(onChange).toHaveBeenCalledWith({ agent_id: 'agent', runtime_profile_id: 'new' })
})
