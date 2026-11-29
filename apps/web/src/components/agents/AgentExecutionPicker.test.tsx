import { act, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { expect, it, vi } from 'vitest'
import { agentsApi } from '../../api/client'
import { AgentExecutionPicker } from './AgentExecutionPicker'

vi.mock('../../api/client', () => ({
  agentsApi: { list: vi.fn(), listRuntimeProfiles: vi.fn(), conversationBackends: vi.fn(), saveConversationSessionConfig: vi.fn() },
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
