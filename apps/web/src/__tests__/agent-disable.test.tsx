import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import type { AgentOut } from '../types/api'

const {
  getMock,
  updateMock,
  updateConfigMock,
  listVersionsMock,
  listRunsMock,
  listProposalsMock,
  listRuntimeProfilesMock,
  listHostsMock,
} = vi.hoisted(() => ({
  getMock: vi.fn(),
  updateMock: vi.fn(),
  updateConfigMock: vi.fn(),
  listVersionsMock: vi.fn(),
  listRunsMock: vi.fn(),
  listProposalsMock: vi.fn(),
  listRuntimeProfilesMock: vi.fn(),
  listHostsMock: vi.fn(),
}))

vi.mock('../api/client', () => ({
  agentsApi: {
    checkRuntimeTrial: () => new Promise(() => {}),
    get: getMock,
    update: updateMock,
    updateConfig: updateConfigMock,
    listVersions: listVersionsMock,
    listRunsForAgent: listRunsMock,
    listRuntimeProfiles: listRuntimeProfilesMock,
    listProposals: listProposalsMock,
  },
  hostsApi: {
    list: listHostsMock,
    listRuntimeDefinitions: vi.fn(async () => ({ items: [] })),
  },
  providersApi: { usable: vi.fn(async () => []), vendors: vi.fn(async () => []) },
}))

vi.mock('../contexts/SpaceContext', () => ({
  useSpace: () => ({
    activeSpaceId: 's1',
    activeSpaceName: 'Space One',
    userId: 'u1',
    spaces: [{ id: 's1', name: 'Space One', type: 'team', role: 'member' }],
  }),
}))

// Keep the heavy child panels out of this focused test.
vi.mock('../core/spaceNav', () => ({
  useSpaceNavigate: () => vi.fn(),
  SpaceLink: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={typeof to === 'string' ? to : '#'}>{children}</a>,
}))
vi.mock('../modules/agents/ConfigCards', () => ({
  InputsView: () => null, OutputsView: () => null, ScheduleView: () => null, SafetyView: () => null,
}))
vi.mock('../modules/agents/AssistantSettingsPanel', () => ({ default: () => null }))
vi.mock('react-router-dom', async (orig) => ({
  ...(await orig<typeof import('react-router-dom')>()),
  useParams: () => ({ agentId: 'a1' }),
}))

import { MemoryRouter } from 'react-router-dom'
import AgentDetailPage from '../modules/agents/AgentDetailPage'

function agent(overrides: Partial<AgentOut> = {}): AgentOut {
  return {
    id: 'a1', space_id: 's1', project_id: null, created_by_user_id: 'u1', name: 'My Agent',
    description: 'desc', visibility: 'private', access_level: 'full', role_instruction: null,
    status: 'active', agent_kind: 'standard', current_version_id: 'v1',
    source_role_id: null, source_role_version_id: null, model: null,
    runtime_key: 'opencode',
    system_prompt: null, created_at: '', updated_at: '', can_manage: true, can_configure_runtime: true, ...overrides,
  }
}

describe('AgentDetailPage — disable/enable toggle', () => {
  beforeEach(() => {
    getMock.mockReset(); updateMock.mockReset(); updateConfigMock.mockReset()
    listVersionsMock.mockResolvedValue([]); listRunsMock.mockResolvedValue([]); listProposalsMock.mockResolvedValue([])
    listRuntimeProfilesMock.mockResolvedValue([])
    listHostsMock.mockResolvedValue({ items: [] })
    updateMock.mockResolvedValue(agent())
    updateConfigMock.mockResolvedValue(agent())
  })

  it('offers no execution list for this agent', async () => {
    getMock.mockResolvedValue(agent())
    render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
    expect(await screen.findByRole('button', { name: /^stop$/i })).toBeInTheDocument()
    expect(document.querySelector('a[href*="/runs"]')).toBeNull()
    expect(screen.queryByRole('tab', { name: 'Runs' })).not.toBeInTheDocument()
  })

  it('stops an active agent after confirming what stopping keeps', async () => {
    getMock.mockResolvedValue(agent({ status: 'active' }))
    render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
    fireEvent.click(await screen.findByRole('button', { name: /^stop$/i }))
    expect(updateMock).not.toHaveBeenCalled()
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent(/configuration, Project and Room places and history are kept/i)
    updateMock.mockResolvedValue(agent({ status: 'disabled' }))
    getMock.mockResolvedValue(agent({ status: 'disabled' }))
    fireEvent.click(within(dialog).getByRole('button', { name: /^stop$/i }))
    await waitFor(() => expect(updateMock).toHaveBeenCalledWith('a1', { status: 'disabled' }, undefined, expect.any(Function)))
    expect(await screen.findByRole('button', { name: /restore/i })).toBeInTheDocument()
    expect(screen.getByText(/this agent is stopped\. it accepts no new requests/i)).toBeInTheDocument()
  })

  it('restores a stopped agent', async () => {
    getMock.mockResolvedValue(agent({ status: 'disabled' }))
    render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
    const btn = await screen.findByRole('button', { name: /restore/i })
    updateMock.mockResolvedValue(agent({ status: 'active' }))
    fireEvent.click(btn)
    await waitFor(() => expect(updateMock).toHaveBeenCalledWith('a1', { status: 'active' }, undefined, expect.any(Function)))
  })

  it('shows a viewer who does not manage it a read-only page and says who does', async () => {
    getMock.mockResolvedValue(agent({ can_manage: false, can_configure_runtime: false, created_by_user_id: 'u2' }))
    render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
    expect(await screen.findByText(/view only\. only its owner can edit or manage it/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^stop$|restore/i })).toBeNull()
    // Editing controls are disabled, not hidden; navigation stays live.
    expect(screen.getByRole('button', { name: /^edit$/i })).toBeDisabled()
    expect(screen.getByRole('link', { name: /my agents/i })).toHaveAttribute('href', '/my-agents')
  })

  it('does not offer the toggle for the system-managed assistant', async () => {
    getMock.mockResolvedValue(agent({ agent_kind: 'system_assistant' }))
    render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
    await screen.findByRole('heading', { name: /My Agent/ })
    expect(screen.queryByRole('button', { name: /^stop$|restore/i })).toBeNull()
  })

  it('offers no direct chat where it could not start: a stopped agent or a plugin assistant', async () => {
    getMock.mockResolvedValue(agent({ status: 'disabled' }))
    const { unmount } = render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
    await screen.findByRole('button', { name: /restore/i })
    expect(screen.queryByRole('link', { name: /open chat/i })).toBeNull()
    unmount()
    getMock.mockResolvedValue(agent({ source_role_id: 'phd_application.assistant', source_role_version_id: 'phd_application.assistant:v1' }))
    render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
    await screen.findByRole('button', { name: /^stop$/i })
    expect(screen.queryByRole('link', { name: /open chat/i })).toBeNull()
  })


  it('keeps view controls usable for a viewer who does not manage it, and disables only writes', async () => {
    getMock.mockResolvedValue(agent({ can_manage: false, can_configure_runtime: false, created_by_user_id: 'u2', current_version_id: 'v2' }))
    const version = (id: string, label: string) => ({ id, agent_id: 'a1', space_id: 's1', version_label: label, created_at: '2026-11-01T00:00:00Z',
      system_prompt: `prompt ${label}`, tool_policy_json: {}, schedule_config_json: {}, context_policy_json: {}, memory_policy_json: {}, output_policy_json: {} })
    listVersionsMock.mockResolvedValue([version('v2', 'v2'), version('v1', 'v1')])
    render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
    await screen.findByText(/view only/i)
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Advanced settings' }))
    fireEvent.mouseDown(await screen.findByRole('tab', { name: 'Version history' }))
    const restore = await screen.findByRole('button', { name: 'Restore' })
    expect(restore).toBeDisabled()
    const views = screen.getAllByRole('button', { name: 'View config' })
    expect(views[0]).toBeEnabled()
    fireEvent.click(views[1]!)
    expect(await screen.findByText(/prompt v1/)).toBeInTheDocument()
  })

  describe('an unsaved tool settings draft', () => {
    const version = (id: string) => ({ id, agent_id: 'a1', space_id: 's1', version_label: id, created_at: '',
      system_prompt: null, tool_policy_json: {}, schedule_config_json: {}, context_policy_json: {}, memory_policy_json: {}, output_policy_json: {} })
    /**
     * The next detail reread: its version list answers only once that reread
     * has asked for it, and `land` returns only after that reread rendered
     * (the detail it read is named `Read again`, which no earlier read or the
     * command's own read back shows). A draft is checked against that reread.
     */
    function heldReread(versions: ReturnType<typeof version>[], detail: AgentOut) {
      let answer: () => void = () => {}
      const held = new Promise<void>(resolve => { answer = resolve })
      let asked = false
      listVersionsMock.mockImplementationOnce(async () => { asked = true; await held; return versions })
      getMock.mockResolvedValue({ ...detail, name: 'Read again' })
      return async () => {
        await waitFor(() => expect(asked).toBe(true))
        expect(screen.queryByText('Read again')).toBeNull()
        await act(async () => { answer(); await held })
        await screen.findAllByText('Read again')
      }
    }
    async function draftMemory() {
      fireEvent.mouseDown(await screen.findByRole('tab', { name: 'Advanced settings' }))
      fireEvent.mouseDown(await screen.findByRole('tab', { name: 'Tools & permissions' }))
      const memory = await screen.findByRole('checkbox', { name: /memory/i })
      fireEvent.click(memory)
      expect(memory).toBeChecked()
    }
    async function stop() {
      fireEvent.click(screen.getByRole('button', { name: /^stop$/i }))
      fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /^stop$/i }))
    }

    beforeEach(() => {
      getMock.mockResolvedValue(agent({ status: 'active' }))
      // Every read answers with fresh objects for the same immutable version, as the API does.
      listVersionsMock.mockImplementation(async () => [version('v1')])
    })

    it('is kept when the same version is read again', async () => {
      render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
      await draftMemory()
      // Stopping rereads the detail (the same version); the draft is not the Agent's status.
      updateMock.mockResolvedValue(agent({ status: 'disabled' }))
      const land = heldReread([version('v1')], agent({ status: 'disabled' }))
      await stop()
      await land()
      expect(screen.getByRole('button', { name: /restore/i })).toBeInTheDocument()
      expect(screen.getByRole('checkbox', { name: /memory/i })).toBeChecked()
    })

    it('is dropped when the read shows a new current version', async () => {
      render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
      await draftMemory()
      updateMock.mockResolvedValue(agent({ status: 'disabled', current_version_id: 'v2' }))
      const land = heldReread([version('v2'), version('v1')], agent({ status: 'disabled', current_version_id: 'v2' }))
      await stop()
      await land()
      expect(screen.getByRole('checkbox', { name: /memory/i })).not.toBeChecked()
    })

    it('is dropped when the read shows the right to change it was lost', async () => {
      render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
      await draftMemory()
      updateMock.mockResolvedValue(agent({ status: 'disabled' }))
      const land = heldReread([version('v1')], agent({ status: 'disabled', can_manage: false, can_configure_runtime: false, created_by_user_id: 'u2' }))
      await stop()
      await land()
      expect(screen.getByRole('checkbox', { name: /memory/i })).not.toBeChecked()
    })
  })

  it('offers no new Runtime Profile for a stopped agent, which the server would refuse', async () => {
    getMock.mockResolvedValue(agent({ status: 'disabled' }))
    render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
    await screen.findByRole('button', { name: /restore/i })
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Advanced settings' }))
    expect(await screen.findByText(/restore it to add a new one/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'New profile' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Save runtime profile' })).toBeNull()
  })

  it('names a plugin Role as plain text, never a Role library link', async () => {
    getMock.mockResolvedValue(agent({ source_role_id: 'phd_application.assistant', source_role_version_id: 'phd_application.assistant:v1' }))
    render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
    expect(await screen.findByText(/created from a role provided by the phd_application plugin/i)).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'phd_application.assistant' })).toBeNull()
  })
})
