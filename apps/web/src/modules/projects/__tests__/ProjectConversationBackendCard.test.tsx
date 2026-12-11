import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ProjectConversationBackendCard from '../ProjectConversationBackendCard'

const mockedApi = vi.hoisted(() => ({
  getSystemAssistant: vi.fn(),
  listRuntimeProfiles: vi.fn(),
  updateRuntimeProfile: vi.fn(),
  resolveHostRuntimeProfile: vi.fn(),
  executionTargets: vi.fn(),
  listRuntimeDefinitions: vi.fn(),
}))

vi.mock('../../../api/client', () => ({
  agentsApi: {
    getSystemAssistant: mockedApi.getSystemAssistant,
    listRuntimeProfiles: mockedApi.listRuntimeProfiles,
    updateRuntimeProfile: mockedApi.updateRuntimeProfile,
    resolveHostRuntimeProfile: mockedApi.resolveHostRuntimeProfile,
  },
  hostsApi: {
    executionTargets: mockedApi.executionTargets,
    listRuntimeDefinitions: mockedApi.listRuntimeDefinitions,
  },
}))
vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({ activeSpaceId: 'space-1', preferredSpaceId: 'space-1' }),
}))

function renderCard() {
  return render(<MemoryRouter><ProjectConversationBackendCard projectId="project-1" canConfigure /></MemoryRouter>)
}

describe('ProjectConversationBackendCard', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mockedApi.executionTargets.mockResolvedValue({ targets: [] })
    mockedApi.listRuntimeDefinitions.mockResolvedValue({ items: [] })
  })

  it('offers backend setup before the Project Assistant exists', async () => {
    mockedApi.getSystemAssistant.mockResolvedValue({ assistant: null })
    renderCard()
    expect(await screen.findByText('Review conversation runtime before the first message.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /configure an api provider/i })).toHaveAttribute('href', '/spaces/space-1/providers')
    // The other destination is the Command Center: a CLI is logged in on an
    // execution host (ADR 0016), and Rainver brokers no server credential, so
    // there is no second place to send someone.
    expect(screen.queryByRole('link', { name: /server cli credential/i })).toBeNull()
    expect(screen.getByRole('link', { name: /log a cli in on an execution host/i }))
      .toHaveAttribute('href', '/spaces/space-1/command-center')
  })

  it.each(['assistant', 'profiles'] as const)('offers retry after the %s read fails', async failedRead => {
    mockedApi.getSystemAssistant.mockResolvedValue({ assistant: { id: 'assistant-1' } })
    mockedApi.listRuntimeProfiles.mockResolvedValue([
      { id: 'profile-1', name: 'Existing runtime', enabled: true, is_default: true, runtime_key: 'opencode' },
    ])
    const read = failedRead === 'assistant' ? mockedApi.getSystemAssistant : mockedApi.listRuntimeProfiles
    read.mockRejectedValueOnce(new Error('offline'))
    renderCard()

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the Project Assistant runtime.')
    expect(screen.queryByText('No runtime profiles yet.')).not.toBeInTheDocument()
    expect(screen.queryByText('Review conversation runtime before the first message.')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))

    expect(await screen.findByRole('radio', { name: /existing runtime/i })).toBeChecked()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('lists the Project Assistant profiles and sets a new default', async () => {
    mockedApi.getSystemAssistant.mockResolvedValue({ assistant: { id: 'assistant-1', name: 'ttt Assistant' } })
    mockedApi.listRuntimeProfiles.mockResolvedValue([
      { id: 'p-api', name: 'Default', enabled: true, runtime_key: 'opencode', execution_host_id: null, is_default: true },
      { id: 'p-host', name: 'On host', enabled: true, runtime_key: 'claude_code', execution_host_id: 'host-1', workspace_mode: 'managed', is_default: false },
      { id: 'p-disabled', name: 'Inactive runtime', enabled: false, runtime_key: 'opencode', is_default: false },
    ])
    mockedApi.updateRuntimeProfile.mockResolvedValue({})
    renderCard()

    expect(await screen.findByText(/owner-only \(others fall back\)/)).toBeInTheDocument()
    const disabled = screen.getByRole('radio', { name: /inactive runtime \(disabled\)/i })
    expect(disabled).toBeDisabled()
    fireEvent.click(disabled)
    expect(mockedApi.updateRuntimeProfile).not.toHaveBeenCalled()
    const radios = screen.getAllByRole('radio')
    expect((radios[0] as HTMLInputElement).checked).toBe(true)
    fireEvent.click(radios[1]!)
    await waitFor(() => expect(mockedApi.updateRuntimeProfile).toHaveBeenCalledWith('assistant-1', 'p-host', { is_default: true }))
  })

  it('adds a Host backend on the selected Project Location instead of forcing an empty managed workspace', async () => {
    mockedApi.getSystemAssistant.mockResolvedValue({ assistant: { id: 'assistant-1', name: 'ttt Assistant' } })
    mockedApi.listRuntimeProfiles.mockResolvedValue([])
    mockedApi.executionTargets.mockResolvedValue({
      targets: [{
        host_id: 'host-1',
        host_name: 'test',
        host_kind: 'remote',
        host_online: true,
        locations: [{
          id: 'location-1', project_folder_id: 'folder-1', folder_name: 'project',
          display_path: '/home/me/project', execution_ready: true,
        }],
        runtimes: [{
          runtime_key: 'claude_code',
          display_name: 'Claude Code',
          installations: [{ id: 'own', version: '1.0.0', logged_in: true }],
        }],
      }],
    })
    mockedApi.resolveHostRuntimeProfile.mockResolvedValue({})
    renderCard()

    fireEvent.click(await screen.findByRole('button', { name: /add or change host workspace/i }))
    fireEvent.click(await screen.findByLabelText('Execution host'))
    fireEvent.click(screen.getByRole('option', { name: 'test · online' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add backend' }))

    await waitFor(() => expect(mockedApi.resolveHostRuntimeProfile).toHaveBeenCalledWith('assistant-1', expect.objectContaining({
      execution_host_id: 'host-1',
      workspace_location_id: 'location-1',
      workspace_mode: 'location',
      runtime_key: 'claude_code',
      runtime_installation: 'own',
    })))
  })
})
