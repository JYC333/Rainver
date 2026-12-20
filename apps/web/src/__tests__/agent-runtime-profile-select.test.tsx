import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { AgentOut, AgentVersionOut } from '../types/api'

// The runtime profile form reads the live adapter catalog. An enabled ACP
// registry agent and OpenCode are selectable. What a runtime supports comes
// from the catalog row, not from its name. Do not hard-code the runtime list.
const { getMock, listVersionsMock, listRuntimeProfilesMock, listRuntimeDefinitionsMock, executionTargetsMock, serverRuntimeProvisioningMock, updateRuntimeProfileMock, createRuntimeProfileMock, installRuntimeMock } = vi.hoisted(() => ({
  getMock: vi.fn(),
  installRuntimeMock: vi.fn(),
  serverRuntimeProvisioningMock: vi.fn(),
  listVersionsMock: vi.fn(),
  listRuntimeProfilesMock: vi.fn(),
  listRuntimeDefinitionsMock: vi.fn(),
  executionTargetsMock: vi.fn(),
  updateRuntimeProfileMock: vi.fn(),
  createRuntimeProfileMock: vi.fn(),
}))
const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }))
vi.mock('sonner', () => ({ toast: toastMock }))

vi.mock('../api/client', () => ({
  agentsApi: {
    checkRuntimeTrial: () => new Promise(() => {}),
    get: getMock,
    update: vi.fn(),
    updateConfig: vi.fn(),
    listVersions: listVersionsMock,
    listRunsForAgent: vi.fn(async () => []),
    listRuntimeProfiles: listRuntimeProfilesMock,
    updateRuntimeProfile: updateRuntimeProfileMock,
    createRuntimeProfile: createRuntimeProfileMock,
    listProposals: vi.fn(async () => []),
  },
  hostsApi: {
    list: vi.fn(async () => ({ items: [
      {
        id: 'host-server', owner_user_id: null, name: 'Server Runtime', kind: 'server', status: 'online',
        last_heartbeat_at: null, platform: 'linux', arch: 'x64', daemon_version: '1',
        capabilities_json: null, created_at: '', updated_at: '',
      },
      {
        id: 'host-laptop', owner_user_id: 'u1', name: 'Laptop', kind: 'remote', status: 'online',
        last_heartbeat_at: null, platform: 'linux', arch: 'x64', daemon_version: '1',
        capabilities_json: null, created_at: '', updated_at: '',
      },
    ] })),
    listRuntimeDefinitions: listRuntimeDefinitionsMock,
    executionTargets: executionTargetsMock,
    serverRuntimeProvisioning: serverRuntimeProvisioningMock,
    installRuntime: installRuntimeMock,
  },
  providersApi: {
    list: vi.fn(async () => []),
    usable: vi.fn(async () => [{
      id: 'prov-1', name: 'Prov', provider_type: 'openai', enabled: true, default_model: 'gpt-4o', available_models: ['gpt-4o'], updated_at: 't',
      claude_compatible_base_url: null, openai_compatible_base_url: 'https://gateway.example/v1', has_subscription: false,
    }]),
    models: vi.fn(async () => ({ models: ['gpt-4o', 'gpt-4.1'], source: 'live' })),
    vendors: vi.fn(async () => [{ id: 'openai', protocol: 'openai_completions' }]),
    presets: vi.fn(async () => []),
  },
}))

vi.mock('../contexts/SpaceContext', () => ({
  useSpace: () => ({
    activeSpaceId: 's1',
    activeSpaceName: 'Space One',
    userId: 'u1',
    spaces: [{ id: 's1', name: 'Space One', type: 'team', role: 'member' }],
  }),
}))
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

const AGENT: AgentOut = {
  id: 'a1', space_id: 's1', project_id: null, created_by_user_id: 'u1', name: 'My Agent',
  description: 'desc', visibility: 'private', access_level: 'full', role_instruction: null,
  status: 'active', agent_kind: 'standard', current_version_id: 'v1',
  source_role_id: null, source_role_version_id: null, model: null,
  runtime_key: 'opencode',
  system_prompt: null, created_at: '', updated_at: '', can_manage: true, can_configure_runtime: true,
}
const VERSION = {
  id: 'v1', agent_id: 'a1', space_id: 's1', version_label: 'v1',
  system_prompt: null, prompt_provenance_json: null,
  context_policy_json: {}, memory_policy_json: {}, capabilities_json: [], tool_permissions_json: {},
  tool_policy_json: {}, output_policy_json: {}, schedule_config_json: {},
  output_schema_json: {}, source_proposal_id: null, source_activity_id: null, created_at: '',
} as unknown as AgentVersionOut

// The registry's own answer: only OpenCode's contract admits a Rainver
// ModelProvider binding, and the server answers 422 for anything else.
const CATALOG = [
  { runtime_key: 'claude_code', display_name: 'Claude Code', command: 'claude-agent-acp', capability_probe: 'claude', remote_eligible: true, supports_runtime_native: true, supports_model_provider: false, provider_api: 'claude_compatible' as const },
  { runtime_key: 'opencode', display_name: 'OpenCode', command: 'opencode', capability_probe: 'opencode', remote_eligible: true, supports_runtime_native: true, supports_model_provider: true, provider_api: null },
  { runtime_key: 'acp_cursor', display_name: 'Cursor', command: 'acp_cursor', capability_probe: 'acp_cursor', remote_eligible: false, supports_runtime_native: true, supports_model_provider: false, provider_api: null },
]

/** Runtime environment is the first Advanced settings section. Radix tabs switch on pointer events, not a synthetic click. */
async function openAdvancedRuntime() {
  await userEvent.click(await screen.findByRole('tab', { name: 'Advanced settings' }))
  expect(await screen.findByRole('tab', { name: 'Runtime environment' })).toHaveAttribute('aria-selected', 'true')
}

async function openRuntimeTab(selectServerHost = true) {
  render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
  await openAdvancedRuntime()
  if (selectServerHost) {
    await userEvent.click(await screen.findByRole('button', { name: 'Execution host' }))
    await userEvent.click(await screen.findByRole('option', { name: 'Server Runtime · online' }))
  }
  const runtimeSelect = await screen.findByRole('button', { name: 'Runtime' })
  await waitFor(() => expect(runtimeSelect).toBeEnabled())
  await userEvent.click(runtimeSelect)
}

describe('AgentDetailPage — runtime profile Runtime select', () => {
  beforeEach(() => {
    Object.values(toastMock).forEach(fn => fn.mockReset())
    getMock.mockResolvedValue(AGENT)
    listVersionsMock.mockResolvedValue([VERSION])
    listRuntimeProfilesMock.mockResolvedValue([])
    listRuntimeDefinitionsMock.mockResolvedValue({ items: CATALOG })
    updateRuntimeProfileMock.mockReset()
    updateRuntimeProfileMock.mockResolvedValue({})
    createRuntimeProfileMock.mockReset()
    createRuntimeProfileMock.mockResolvedValue({})
    serverRuntimeProvisioningMock.mockReset()
    serverRuntimeProvisioningMock.mockResolvedValue({ installation: { state: 'ready', active_version: '1.0.0', desired_version: '1.0.0' } })
    executionTargetsMock.mockReset()
    executionTargetsMock.mockResolvedValue({ targets: [{
      host_id: 'host-server', host_name: 'Server Runtime', host_kind: 'server', host_online: true,
      locations: [], managed_workspace_available: true,
      runtimes: CATALOG.map(runtime => ({
        runtime_key: runtime.runtime_key,
        display_name: runtime.display_name,
        installations: [{ id: 'managed:1.0.0', version: '1.0.0', logged_in: true }],
      })),
    }] })
  })

  it('offers ACP runtimes from the catalog, registry agents included', async () => {
    await openRuntimeTab()
    expect(await screen.findByRole('option', { name: 'Claude Code' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Cursor' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'OpenCode' })).toBeInTheDocument()
  })

  it('offers provider mode only for catalog runtimes that support it', async () => {
    await openRuntimeTab()
    expect(await screen.findByRole('option', { name: 'Cursor' })).toBeInTheDocument()
    // OpenCode is the one runtime whose contract admits a Provider binding.
    await userEvent.click(screen.getByRole('option', { name: 'OpenCode' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Model source' }))
    await userEvent.click(screen.getByRole('option', { name: /Prov \(openai\)/ }))
    expect(await screen.findByRole('button', { name: 'Model' })).toHaveTextContent('gpt-4o')
    await userEvent.click(screen.getByRole('button', { name: 'Runtime' }))
    await userEvent.click(screen.getByRole('option', { name: 'Cursor' }))
    // A registry agent runs on its own login: the service and its model go, and the page says so.
    expect(screen.getByText(/Cursor uses only its own account, so the model service was removed/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Model' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Model source' }))
    expect(screen.queryByRole('option', { name: /Prov/ })).toBeNull()
  })

  it('keeps ModelProvider mode when the execution target is a paired Host', async () => {
    // A paired Host is handed a short-lived proxy lease address, never a key
    // (AGENT_RUNTIME_AUTHORITY, "Paired Host path"), so admission accepts
    // `model_provider` on either Host kind and only refuses an *unbound*
    // Profile. Do not force the binding back to native here.
    listRuntimeProfilesMock.mockResolvedValue([{
      id: 'p1', agent_id: 'a1', name: 'Proxied', runtime_key: 'opencode', runtime_config_json: {}, runtime_policy_json: {},
      backend_mode: 'model_provider', model: { provider_id: 'prov-1', model: 'gpt-4o' },
      provider_binding: { state: 'bound', provider_id: 'prov-1', model: 'gpt-4o' },
      enabled: true, is_default: true, execution_host_id: 'host-server', workspace_location_id: null,
      workspace_mode: 'managed', runtime_installation: 'managed:1.0.0',
    }])
    const runtimes = [{
      runtime_key: 'opencode', display_name: 'OpenCode',
      installations: [{ id: 'managed:1.0.0', version: '1.0.0', logged_in: true }],
    }]
    executionTargetsMock.mockResolvedValue({ targets: [
      { host_id: 'host-server', host_name: 'Server Runtime', host_kind: 'server', host_online: true, locations: [], managed_workspace_available: true, runtimes },
      { host_id: 'host-laptop', host_name: 'Laptop', host_kind: 'remote', host_online: true, locations: [], managed_workspace_available: true, runtimes },
    ] })

    render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
    await openAdvancedRuntime()
    await userEvent.click(await screen.findByRole('button', { name: 'Execution host' }))
    await userEvent.click(await screen.findByRole('option', { name: 'Laptop · online' }))

    expect(await screen.findByRole('button', { name: 'Model source' })).toHaveTextContent('Prov (openai)')
    expect(screen.queryByText(/the model service was removed/i)).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Save runtime profile' }))
    await waitFor(() => expect(updateRuntimeProfileMock).toHaveBeenCalledWith('a1', 'p1', expect.objectContaining({
      backend_mode: 'model_provider',
      execution_host_id: 'host-laptop',
      model_provider_id: 'prov-1',
      model_name: 'gpt-4o',
    }), undefined, expect.any(Function)))
  })

  it('does not offer ModelProvider mode for a runtime whose contract refuses it', async () => {
    // claude_code is `cli_profile` only: the server answers `model_provider`
    // with 422, so the composer must not present it as a choice at all.
    await openRuntimeTab()
    await userEvent.click(await screen.findByRole('option', { name: 'Claude Code' }))
    expect(screen.getByRole('button', { name: 'Model source' })).toHaveTextContent('Own account on Server Runtime')
    expect(screen.getByText('Claude Code uses only its own account; model services do not apply.')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Model source' }))
    expect(screen.queryByRole('option', { name: /Prov/ })).toBeNull()
  })

  it('keeps the way out of provider mode when the runtime catalog fails to load', async () => {
    // A failed catalog must not hide every backend-mode control while the
    // Profile still claims provider mode: save() could then only fail.
    listRuntimeProfilesMock.mockResolvedValue([{
      id: 'p1', agent_id: 'a1', name: 'Proxied', runtime_key: 'opencode', runtime_config_json: {}, runtime_policy_json: {},
      backend_mode: 'model_provider', model: { provider_id: 'prov-1', model: 'gpt-4o' },
      provider_binding: { state: 'bound', provider_id: 'prov-1', model: 'gpt-4o' },
      enabled: true, is_default: true, execution_host_id: 'host-server', workspace_location_id: null,
      workspace_mode: 'managed', runtime_installation: 'managed:1.0.0',
    }])
    listRuntimeDefinitionsMock.mockRejectedValue(new Error('catalog offline'))
    render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
    await openAdvancedRuntime()

    expect(await screen.findByText(/runtime catalog could not be loaded/i)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Model source' }))
    await userEvent.click(screen.getByRole('option', { name: /own account/i }))

    await userEvent.click(screen.getByRole('button', { name: 'Save runtime profile' }))
    await waitFor(() => expect(updateRuntimeProfileMock).toHaveBeenCalledWith('a1', 'p1', expect.objectContaining({
      backend_mode: 'runtime_native',
      model_provider_id: null,
      model_name: null,
    }), undefined, expect.any(Function)))
  })

  it('reads the Profile\u2019s own provider binding for the saved backend', async () => {
    listRuntimeProfilesMock.mockResolvedValue([{
      id: 'p1', agent_id: 'a1', name: 'Proxied', runtime_key: 'opencode', runtime_config_json: {}, runtime_policy_json: {},
      backend_mode: 'model_provider', model: null,
      provider_binding: { state: 'bound', provider_id: 'prov-1', model: 'gpt-4o' },
      enabled: true, is_default: true, execution_host_id: 'host-server', workspace_location_id: null,
      workspace_mode: 'managed', runtime_installation: 'managed:1.0.0',
    }])
    render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
    await openAdvancedRuntime()
    // The binding is read from `provider_binding`; a Provider whose name is not in the view is named generically, never by id.
    expect(await screen.findByRole('button', { name: 'Model source' })).toHaveTextContent('Prov (openai)')
    expect(await screen.findByRole('button', { name: 'Model' })).toHaveTextContent('gpt-4o')
    expect(screen.queryByText(/prov-1/)).toBeNull()
  })

  it('starts a new Profile from the default Profile, not from the one on screen', async () => {
    // "New profile" clears the Profile selection, and the reset effect keyed on
    // that selection fires on the same transition. Keep the defaults out of
    // the click handler. The effect overwrites them: the name returns to the
    // Profile that was open, the execution target goes to null, and the picker
    // — which ignores a null value — keeps showing that Host. Save then
    // refuses a form that looks configured.
    const runtimes = [{
      runtime_key: 'opencode', display_name: 'OpenCode',
      installations: [{ id: 'managed:1.0.0', version: '1.0.0', logged_in: true }],
    }]
    listRuntimeProfilesMock.mockResolvedValue([
      {
        id: 'p1', agent_id: 'a1', name: 'Server default', runtime_key: 'opencode', runtime_config_json: {}, runtime_policy_json: {},
        backend_mode: 'runtime_native', model: null, provider_binding: null,
        enabled: true, is_default: true, execution_host_id: 'host-server', workspace_location_id: null,
        workspace_mode: 'managed', runtime_installation: 'managed:1.0.0',
      },
      {
        id: 'p2', agent_id: 'a1', name: 'Laptop', runtime_key: 'opencode', runtime_config_json: {}, runtime_policy_json: {},
        backend_mode: 'runtime_native', model: null, provider_binding: null,
        enabled: true, is_default: false, execution_host_id: 'host-laptop', workspace_location_id: null,
        workspace_mode: 'managed', runtime_installation: 'managed:1.0.0',
      },
    ])
    executionTargetsMock.mockResolvedValue({ targets: [
      { host_id: 'host-server', host_name: 'Server Runtime', host_kind: 'server', host_online: true, locations: [], managed_workspace_available: true, runtimes },
      { host_id: 'host-laptop', host_name: 'Laptop', host_kind: 'remote', host_online: true, locations: [], managed_workspace_available: true, runtimes },
    ] })

    render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
    await openAdvancedRuntime()
    await userEvent.click(await screen.findByRole('button', { name: 'Profile' }))
    await userEvent.click(await screen.findByRole('option', { name: /Laptop · opencode/ }))
    expect(await screen.findByRole('button', { name: 'Execution host' })).toHaveTextContent('Laptop · online')

    await userEvent.click(screen.getByRole('button', { name: 'New profile' }))

    expect(screen.getByPlaceholderText('Default')).toHaveValue('New runtime profile')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Execution host' })).toHaveTextContent('Server Runtime · online'))

    await userEvent.click(screen.getByRole('button', { name: 'Save runtime profile' }))
    await waitFor(() => expect(createRuntimeProfileMock).toHaveBeenCalledWith('a1', expect.objectContaining({
      name: 'New runtime profile',
      runtime_key: 'opencode',
      backend_mode: 'runtime_native',
      execution_host_id: 'host-server',
      workspace_mode: 'managed',
      runtime_installation: 'managed:1.0.0',
      is_default: false,
    }), undefined, expect.any(Function)))
    expect(updateRuntimeProfileMock).not.toHaveBeenCalled()
  })

  it('offers one model choice for a service: listed, or typed in the same place', async () => {
    listRuntimeProfilesMock.mockResolvedValue([{
      id: 'p1', agent_id: 'a1', name: 'Proxied', runtime_key: 'opencode', runtime_config_json: {}, runtime_policy_json: {},
      backend_mode: 'model_provider', model: null,
      provider_binding: { state: 'bound', provider_id: 'prov-1', model: 'gpt-4o' },
      enabled: true, is_default: true, execution_host_id: 'host-server', workspace_location_id: null,
      workspace_mode: 'managed', runtime_installation: 'managed:1.0.0',
    }])
    render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
    await openAdvancedRuntime()
    await userEvent.click(await screen.findByRole('button', { name: 'Model' }))
    await userEvent.click(screen.getByRole('option', { name: 'Enter another model…' }))
    const model = screen.getByRole('textbox', { name: 'Model' })
    expect(model).toHaveValue('')
    await userEvent.type(model, 'gpt-5-preview')
    await userEvent.click(screen.getByRole('button', { name: 'Save runtime profile' }))
    await waitFor(() => expect(updateRuntimeProfileMock).toHaveBeenCalledWith('a1', 'p1', expect.objectContaining({
      model_provider_id: 'prov-1', model_name: 'gpt-5-preview',
    }), undefined, expect.any(Function)))
  })

  describe('a whole-form edit and another session\u2019s save', () => {
    const saved = {
      id: 'p1', agent_id: 'a1', name: 'Server default', runtime_key: 'opencode', runtime_config_json: { keep: 'stored' }, runtime_policy_json: {},
      backend_mode: 'model_provider', model: { provider_id: 'prov-1', provider_name: 'Prov', provider_type: 'openai', model: 'gpt-4o' },
      provider_binding: { state: 'bound', provider_id: 'prov-1', model: 'gpt-4o' },
      enabled: true, is_default: true, execution_host_id: 'host-server', workspace_location_id: null,
      workspace_mode: 'managed', runtime_installation: 'managed:1.0.0', updated_at: '2026-11-26T10:00:00.000Z',
    }

    it('sends every field it submits as the basis it read, and leaves the option bags as stored', async () => {
      listRuntimeProfilesMock.mockResolvedValue([saved])
      render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
      await openAdvancedRuntime()
      const name = await screen.findByDisplayValue('Server default')
      await userEvent.clear(name)
      await userEvent.type(name, 'Renamed')
      await userEvent.click(screen.getByRole('button', { name: 'Save runtime profile' }))
      await waitFor(() => expect(updateRuntimeProfileMock).toHaveBeenCalledTimes(1))
      const [, , body] = updateRuntimeProfileMock.mock.calls[0]!
      expect(body.name).toBe('Renamed')
      expect(body.expected).toEqual({
        name: 'Server default', runtime_key: 'opencode', backend_mode: 'model_provider',
        execution_host_id: 'host-server', workspace_location_id: null, workspace_mode: 'managed', runtime_installation: 'managed:1.0.0',
        model_provider_id: 'prov-1', model_name: 'gpt-4o', enabled: true, is_default: true,
      })
      // Every submitted field has its expected value: none is written blind.
      const submitted = Object.keys(body).filter(key => key !== 'expected')
      expect(submitted.filter(key => !(key in body.expected))).toEqual([])
      expect(body).not.toHaveProperty('runtime_config_json')
      expect(body).not.toHaveProperty('runtime_policy_json')
    })

    it('on a 409 reloads to the values the other session saved, and writes nothing over them', async () => {
      const theirs = { ...saved, name: 'Their name', model: { ...saved.model, model: 'gpt-4.1' }, provider_binding: { ...saved.provider_binding, model: 'gpt-4.1' }, updated_at: '2026-11-26T10:05:00.000Z' }
      let stored = saved
      listRuntimeProfilesMock.mockImplementation(async () => [stored])
      render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
      await openAdvancedRuntime()
      const name = await screen.findByDisplayValue('Server default')
      await userEvent.clear(name)
      await userEvent.type(name, 'Mine')
      // The other session saved first; the server refuses this stale basis.
      stored = theirs
      updateRuntimeProfileMock.mockRejectedValueOnce(basisChanged('This Profile changed elsewhere'))
      await userEvent.click(screen.getByRole('button', { name: 'Save runtime profile' }))
      expect(await screen.findByDisplayValue('Their name')).toBeInTheDocument()
      // Said to be reloaded only once the reread showed the saved values.
      await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith(expect.stringContaining('Reloaded with the saved values')))
      expect(await screen.findByRole('button', { name: 'Model' })).toHaveTextContent('gpt-4.1')
      expect(updateRuntimeProfileMock).toHaveBeenCalledTimes(1)
      // A save after the reload is based on what the other session saved.
      await userEvent.click(screen.getByRole('button', { name: 'Save runtime profile' }))
      await waitFor(() => expect(updateRuntimeProfileMock).toHaveBeenCalledTimes(2))
      expect(updateRuntimeProfileMock.mock.calls[1]![2]).toMatchObject({ name: 'Their name', model_name: 'gpt-4.1', expected: { name: 'Their name', model_name: 'gpt-4.1' } })
    })

    it('does not claim a reload when the reread after a moved basis fails', async () => {
      listRuntimeProfilesMock.mockResolvedValue([saved])
      render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
      await openAdvancedRuntime()
      await screen.findByDisplayValue('Server default')
      await waitFor(() => expect(listRuntimeProfilesMock).toHaveBeenCalled())
      const readsBefore = listRuntimeProfilesMock.mock.calls.length
      listRuntimeProfilesMock.mockRejectedValue(new Error('network down'))
      updateRuntimeProfileMock.mockRejectedValueOnce(basisChanged('This Profile changed elsewhere'))
      await userEvent.click(screen.getByRole('button', { name: 'Save runtime profile' }))
      await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith(expect.stringContaining('could not be loaded')))
      expect(listRuntimeProfilesMock.mock.calls.length).toBeGreaterThan(readsBefore)
      expect(toastMock.error).not.toHaveBeenCalledWith(expect.stringContaining('Reloaded'))
    })

    it('when the detail reread after a moved basis fails, keeps editing closed behind a Retry until a read shows the new basis', async () => {
      const theirs = { ...saved, name: 'Their name', updated_at: '2026-11-26T10:05:00.000Z' }
      let stored = saved
      listRuntimeProfilesMock.mockImplementation(async () => [stored])
      render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
      await openAdvancedRuntime()
      const name = await screen.findByDisplayValue('Server default')
      await userEvent.clear(name)
      await userEvent.type(name, 'Mine')
      stored = theirs
      getMock.mockRejectedValue(new Error('detail unavailable'))
      updateRuntimeProfileMock.mockRejectedValueOnce(basisChanged('This Profile changed elsewhere'))
      await userEvent.click(screen.getByRole('button', { name: 'Save runtime profile' }))
      await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith(expect.stringContaining('could not be loaded')))
      // A real way back, not only a toast: the old basis cannot be saved again meanwhile.
      const alert = await waitFor(() => {
        const found = screen.getAllByRole('alert').find(node => node.textContent?.includes('could not be loaded'))
        expect(found).toBeDefined()
        return found!
      })
      const retry = within(alert).getByRole('button', { name: 'Retry' })
      expect(screen.getByRole('button', { name: 'Save runtime profile' })).toBeDisabled()
      // A Retry whose detail read still fails reopens nothing.
      await userEvent.click(retry)
      await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith(expect.stringContaining('detail unavailable')))
      await waitFor(() => expect(retry).toBeEnabled())
      expect(screen.getByRole('button', { name: 'Save runtime profile' })).toBeDisabled()
      expect(updateRuntimeProfileMock).toHaveBeenCalledTimes(1)
      // Once a read shows the saved values, they are shown and editing resumes on them.
      getMock.mockResolvedValue(AGENT)
      await userEvent.click(retry)
      expect(await screen.findByDisplayValue('Their name')).toBeInTheDocument()
      await waitFor(() => expect(screen.getByRole('button', { name: 'Save runtime profile' })).toBeEnabled())
      expect(screen.queryAllByRole('alert').some(node => node.textContent?.includes('could not be loaded'))).toBe(false)
      await userEvent.click(screen.getByRole('button', { name: 'Save runtime profile' }))
      await waitFor(() => expect(updateRuntimeProfileMock).toHaveBeenCalledTimes(2))
      expect(updateRuntimeProfileMock.mock.calls[1]![2]).toMatchObject({ name: 'Their name', expected: { name: 'Their name' } })
    })

    it('shows a business-rule 409 as the server states it, not as a change made elsewhere', async () => {
      listRuntimeProfilesMock.mockResolvedValue([saved])
      render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
      await openAdvancedRuntime()
      await screen.findByDisplayValue('Server default')
      await waitFor(() => expect(listRuntimeProfilesMock).toHaveBeenCalled())
      const readsBefore = listRuntimeProfilesMock.mock.calls.length
      const rule = 'Choose another enabled default runtime profile before disabling or unsetting this profile'
      updateRuntimeProfileMock.mockRejectedValueOnce(refusal(rule))
      await userEvent.click(screen.getByRole('checkbox', { name: /Default for this agent/ }))
      await userEvent.click(screen.getByRole('button', { name: 'Save runtime profile' }))
      await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith(expect.stringContaining(rule)))
      expect(toastMock.error).not.toHaveBeenCalledWith(expect.stringContaining('changed elsewhere'))
      // Nothing moved, so nothing is reread and the edit stays for the person to correct.
      expect(listRuntimeProfilesMock.mock.calls.length).toBe(readsBefore)
      expect(screen.getByRole('checkbox', { name: /Default for this agent/ })).not.toBeChecked()
    })
  })

  it('edits the Profile it just created instead of creating it a second time', async () => {
    const existing = {
      id: 'p1', agent_id: 'a1', name: 'Server default', runtime_key: 'opencode', runtime_config_json: {}, runtime_policy_json: {},
      backend_mode: 'runtime_native', model: null, provider_binding: null,
      enabled: true, is_default: true, execution_host_id: 'host-server', workspace_location_id: null,
      workspace_mode: 'managed', runtime_installation: 'managed:1.0.0',
    }
    const profiles = [existing]
    listRuntimeProfilesMock.mockImplementation(async () => [...profiles])
    createRuntimeProfileMock.mockImplementation(async () => {
      const created = { ...existing, id: 'p2', name: 'New runtime profile', is_default: false }
      profiles.push(created)
      return created
    })
    render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
    await openAdvancedRuntime()
    await userEvent.click(await screen.findByRole('button', { name: 'New profile' }))
    await userEvent.click(screen.getByRole('button', { name: 'Save runtime profile' }))
    await waitFor(() => expect(createRuntimeProfileMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Profile' })).toHaveTextContent('New runtime profile'))

    await userEvent.click(screen.getByRole('button', { name: 'Save runtime profile' }))
    await waitFor(() => expect(updateRuntimeProfileMock).toHaveBeenCalledWith('a1', 'p2', expect.objectContaining({ name: 'New runtime profile' }), undefined, expect.any(Function)))
    expect(createRuntimeProfileMock).toHaveBeenCalledTimes(1)
  })

  it('drops cancelled name and work guide edits instead of carrying them into the next edit', async () => {
    getMock.mockResolvedValue({ ...AGENT, system_prompt: 'First paragraph.\n\nSecond paragraph.' })
    render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
    await userEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    await userEvent.clear(screen.getByRole('textbox', { name: 'Name' }))
    await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), 'abandoned')
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('My Agent')
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    await userEvent.click(screen.getByRole('button', { name: 'Edit work guide' }))
    await userEvent.type(screen.getByRole('textbox', { name: 'Work guide' }), ' abandoned draft')
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await userEvent.click(screen.getByRole('button', { name: 'Edit work guide' }))
    expect(screen.getByRole('textbox', { name: 'Work guide' })).toHaveValue('First paragraph.\n\nSecond paragraph.')
  })

  it('waits for the runtime catalog before saying a runtime refuses ModelProvider mode', async () => {
    // `cliAdapters` starts empty. An empty catalog is "not loaded yet", not
    // "this runtime does not support a Provider binding". Do not flash that
    // alert on every open of a `model_provider` Profile. Not-yet-asked and
    // answered-no are different facts.
    let resolveCatalog: ((value: { items: typeof CATALOG }) => void) | null = null
    listRuntimeDefinitionsMock.mockReturnValue(new Promise(resolve => { resolveCatalog = resolve }))
    listRuntimeProfilesMock.mockResolvedValue([{
      id: 'p1', agent_id: 'a1', name: 'Proxied', runtime_key: 'opencode', runtime_config_json: {}, runtime_policy_json: {},
      backend_mode: 'model_provider', model: { provider_id: 'prov-1', model: 'gpt-4o' },
      provider_binding: { state: 'bound', provider_id: 'prov-1', model: 'gpt-4o' },
      enabled: true, is_default: true, execution_host_id: 'host-server', workspace_location_id: null,
      workspace_mode: 'managed', runtime_installation: 'managed:1.0.0',
    }])

    render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
    await openAdvancedRuntime()
    expect(await screen.findByRole('button', { name: 'Model source' })).toHaveTextContent('Prov (openai)')
    expect(screen.queryByText(/cannot use a model service/)).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()

    resolveCatalog!({ items: CATALOG })
    expect(await screen.findByRole('button', { name: 'Model' })).toHaveTextContent('gpt-4o')
    expect(screen.queryByText(/cannot use a model service/)).toBeNull()
  })

  it('keeps a saved profile on a runtime that has left the catalog', async () => {
    listRuntimeProfilesMock.mockResolvedValue([{
      id: 'p1', agent_id: 'a1', name: 'Kilo', runtime_key: 'acp_kilo', runtime_config_json: {}, runtime_policy_json: {},
      model: null, enabled: true, is_default: true, execution_host_id: 'host-server', workspace_location_id: null,
      workspace_mode: 'managed', runtime_installation: 'managed:2.0.0',
    }])
    await openRuntimeTab(false)
    expect(screen.getByRole('button', { name: 'Profile' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Profile' }))
    await userEvent.click(screen.getByRole('option', { name: /Kilo · default · acp_kilo/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Runtime' }))
    expect(await screen.findByRole('option', { name: 'acp_kilo (not in runtime catalog)' })).toBeInTheDocument()
  })

  it('drops an unsaved Host choice when the right to change the Profile is lost, so it does not return with that right', async () => {
    const runtimes = CATALOG.map(runtime => ({ runtime_key: runtime.runtime_key, display_name: runtime.display_name, installations: [{ id: 'managed:1.0.0', version: '1.0.0', logged_in: true }] }))
    executionTargetsMock.mockResolvedValue({ targets: [
      { host_id: 'host-server', host_name: 'Server Runtime', host_kind: 'server', host_online: true, locations: [], managed_workspace_available: true, runtimes },
      { host_id: 'host-laptop', host_name: 'Laptop', host_kind: 'remote', host_online: true, locations: [], managed_workspace_available: true, runtimes },
    ] })
    // A version read that fails offers a read-only Retry, which rereads the access.
    listVersionsMock.mockRejectedValue(Object.assign(new Error('unavailable'), { status: 503 }))
    render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
    await openAdvancedRuntime()
    await userEvent.click(await screen.findByRole('button', { name: 'Execution host' }))
    await userEvent.click(await screen.findByRole('option', { name: 'Laptop · online' }))
    expect(screen.getByRole('button', { name: 'Execution host' })).toHaveTextContent('Laptop')
    const retry = async () => {
      const banner = screen.getAllByRole('alert').find(node => /Version history could not be loaded/.test(node.textContent ?? ''))!
      await userEvent.click(within(banner).getByRole('button', { name: 'Retry' }))
    }
    getMock.mockResolvedValue({ ...AGENT, can_manage: false, can_configure_runtime: false })
    await retry()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Execution host' })).toBeDisabled())
    getMock.mockResolvedValue(AGENT)
    await retry()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Execution host' })).toBeEnabled())
    expect(screen.getByRole('button', { name: 'Execution host' })).toHaveTextContent('Server Runtime')
    expect(screen.getByRole('button', { name: 'Execution host' })).not.toHaveTextContent('Laptop')
  })

  for (const draft of ['complete', 'incomplete'] as const) {
    it(`shows a viewer who just lost the right the saved, unbound target, not an unsaved ${draft} Host choice`, async () => {
      const runtimes = CATALOG.map(runtime => ({ runtime_key: runtime.runtime_key, display_name: runtime.display_name, installations: [{ id: 'managed:1.0.0', version: '1.0.0', logged_in: true }] }))
      executionTargetsMock.mockResolvedValue({ targets: [
        { host_id: 'host-server', host_name: 'Server Runtime', host_kind: 'server', host_online: true, locations: [], managed_workspace_available: true, runtimes },
        // An incomplete choice: the Host has no installed copy of any runtime yet.
        { host_id: 'host-laptop', host_name: 'Laptop', host_kind: 'remote', host_online: true, locations: [], managed_workspace_available: true,
          runtimes: draft === 'complete' ? runtimes : runtimes.map(runtime => ({ ...runtime, installations: [] })) },
      ] })
      // The saved default Profile is bound to no Host.
      listRuntimeProfilesMock.mockResolvedValue([{
        id: 'p1', agent_id: 'a1', name: 'Unbound', runtime_key: 'opencode', runtime_config_json: {}, runtime_policy_json: {},
        backend_mode: 'runtime_native', model: null, provider_binding: null,
        enabled: true, is_default: true, execution_host_id: null, workspace_location_id: null,
        workspace_mode: 'managed', runtime_installation: null,
      }])
      listVersionsMock.mockRejectedValue(Object.assign(new Error('unavailable'), { status: 503 }))
      render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
      await openAdvancedRuntime()
      await userEvent.click(await screen.findByRole('button', { name: 'Execution host' }))
      await userEvent.click(await screen.findByRole('option', { name: 'Laptop · online' }))
      expect(screen.getByRole('button', { name: 'Execution host' })).toHaveTextContent('Laptop')
      getMock.mockResolvedValue({ ...AGENT, can_manage: false, can_configure_runtime: false })
      const banner = screen.getAllByRole('alert').find(node => /Version history could not be loaded/.test(node.textContent ?? ''))!
      await userEvent.click(within(banner).getByRole('button', { name: 'Retry' }))
      await waitFor(() => expect(screen.getByRole('button', { name: 'Execution host' })).toBeDisabled())
      // Read-only, and never the Host, folder or runtime just chosen without saving.
      expect(screen.getByRole('button', { name: 'Execution host' })).not.toHaveTextContent('Laptop')
      expect(document.body).not.toHaveTextContent('No copy installed')
    })
  }

  it('drops an unsaved Host choice on an unbound Profile when a new definition version reseeds the form', async () => {
    const runtimes = CATALOG.map(runtime => ({ runtime_key: runtime.runtime_key, display_name: runtime.display_name, installations: [{ id: 'managed:1.0.0', version: '1.0.0', logged_in: true }] }))
    executionTargetsMock.mockResolvedValue({ targets: [
      { host_id: 'host-server', host_name: 'Server Runtime', host_kind: 'server', host_online: true, locations: [], managed_workspace_available: true, runtimes },
      { host_id: 'host-laptop', host_name: 'Laptop', host_kind: 'remote', host_online: true, locations: [], managed_workspace_available: true, runtimes },
    ] })
    listRuntimeProfilesMock.mockResolvedValue([{
      id: 'p1', agent_id: 'a1', name: 'Unbound', runtime_key: 'opencode', runtime_config_json: {}, runtime_policy_json: {},
      backend_mode: 'runtime_native', model: null, provider_binding: null,
      enabled: true, is_default: true, execution_host_id: null, workspace_location_id: null,
      workspace_mode: 'managed', runtime_installation: null,
    }])
    listVersionsMock.mockRejectedValue(Object.assign(new Error('unavailable'), { status: 503 }))
    render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
    await openAdvancedRuntime()
    await userEvent.click(await screen.findByRole('button', { name: 'Execution host' }))
    await userEvent.click(await screen.findByRole('option', { name: 'Laptop · online' }))
    expect(screen.getByRole('button', { name: 'Execution host' })).toHaveTextContent('Laptop')
    // Still allowed to change it; the definition moved on to a new version.
    getMock.mockResolvedValue({ ...AGENT, current_version_id: 'v-next' })
    const banner = screen.getAllByRole('alert').find(node => /Version history could not be loaded/.test(node.textContent ?? ''))!
    await userEvent.click(within(banner).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Execution host' })).not.toHaveTextContent('Laptop'))
    expect(screen.getByRole('button', { name: 'Execution host' })).toBeEnabled()
  })

  it('mounts the Host picker once per reseed, already with the reseeded Profile\u2019s target', async () => {
    const runtimes = CATALOG.map(runtime => ({ runtime_key: runtime.runtime_key, display_name: runtime.display_name, installations: [{ id: 'managed:1.0.0', version: '1.0.0', logged_in: true }] }))
    executionTargetsMock.mockResolvedValue({ targets: [
      { host_id: 'host-server', host_name: 'Server Runtime', host_kind: 'server', host_online: true, locations: [], managed_workspace_available: true, runtimes },
      { host_id: 'host-laptop', host_name: 'Laptop', host_kind: 'remote', host_online: true, locations: [], managed_workspace_available: true, runtimes },
    ] })
    listRuntimeProfilesMock.mockResolvedValue([
      {
        id: 'p1', agent_id: 'a1', name: 'Server default', runtime_key: 'opencode', runtime_config_json: {}, runtime_policy_json: {},
        backend_mode: 'runtime_native', model: null, provider_binding: null,
        enabled: true, is_default: true, execution_host_id: 'host-server', workspace_location_id: null,
        workspace_mode: 'managed', runtime_installation: 'managed:1.0.0',
      },
      {
        id: 'p2', agent_id: 'a1', name: 'Laptop', runtime_key: 'opencode', runtime_config_json: {}, runtime_policy_json: {},
        backend_mode: 'runtime_native', model: null, provider_binding: null,
        enabled: true, is_default: false, execution_host_id: 'host-laptop', workspace_location_id: null,
        workspace_mode: 'managed', runtime_installation: 'managed:1.0.0',
      },
    ])
    listVersionsMock.mockRejectedValue(Object.assign(new Error('unavailable'), { status: 503 }))
    // Every mount of the picker reads the execution targets once.
    const mounts = () => executionTargetsMock.mock.calls.length
    const settle = () => new Promise(resolve => setTimeout(resolve, 50))
    const host = () => screen.getByRole('button', { name: 'Execution host' })
    render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
    await openAdvancedRuntime()
    await waitFor(() => expect(host()).toHaveTextContent('Server Runtime · online'))
    await settle()
    const base = mounts()
    const provisioningReads = serverRuntimeProvisioningMock.mock.calls.length

    // Switching Profiles: one mount, and it is the Laptop Profile's from its
    // first render (a mount with the previous Server target would read that
    // Server Runtime's provisioning).
    await userEvent.click(screen.getByRole('button', { name: 'Profile' }))
    await userEvent.click(await screen.findByRole('option', { name: /Laptop · opencode/ }))
    await waitFor(() => expect(host()).toHaveTextContent('Laptop · online'))
    await settle()
    expect(mounts()).toBe(base + 1)
    expect(serverRuntimeProvisioningMock).toHaveBeenCalledTimes(provisioningReads)

    await userEvent.click(screen.getByRole('button', { name: 'New profile' }))
    await waitFor(() => expect(host()).toHaveTextContent('Server Runtime · online'))
    await settle()
    expect(mounts()).toBe(base + 2)

    // A new definition version reseeds (and remounts) once.
    getMock.mockResolvedValue({ ...AGENT, current_version_id: 'v-next' })
    const retryVersions = () => within(screen.getAllByRole('alert').find(node => /Version history could not be loaded/.test(node.textContent ?? ''))!).getByRole('button', { name: 'Retry' })
    await userEvent.click(retryVersions())
    await waitFor(() => expect(mounts()).toBe(base + 3))
    await settle()
    expect(mounts()).toBe(base + 3)

    // Losing the right reseeds (and remounts) once, to the saved target.
    getMock.mockResolvedValue({ ...AGENT, current_version_id: 'v-next', can_manage: false, can_configure_runtime: false })
    await userEvent.click(retryVersions())
    await waitFor(() => expect(host()).toBeDisabled())
    await settle()
    expect(mounts()).toBe(base + 4)
  })

  describe('an install started by a Host picker that was replaced before it answered', () => {
    const managed = [{ id: 'managed:1.0.0', version: '1.0.0', logged_in: true }]
    const serverTarget = {
      host_id: 'host-server', host_name: 'Server Runtime', host_kind: 'server', host_online: true, locations: [], managed_workspace_available: true,
      runtimes: CATALOG.map(runtime => ({ runtime_key: runtime.runtime_key, display_name: runtime.display_name, installations: managed })),
    }
    // The Laptop reports Claude Code with no installed copy: choosing it offers Install.
    const laptopTarget = (installations: Array<{ id: string; version: string; logged_in: boolean }>) => ({
      host_id: 'host-laptop', host_name: 'Laptop', host_kind: 'remote', host_online: true, locations: [], managed_workspace_available: true,
      runtimes: [{ runtime_key: 'claude_code', display_name: 'Claude Code', installations }],
    })
    // A: proxied OpenCode on the Server Runtime. B: native OpenCode, also there.
    const PROFILE_A = {
      id: 'p1', agent_id: 'a1', name: 'Proxied', runtime_key: 'opencode', runtime_config_json: {}, runtime_policy_json: {},
      backend_mode: 'model_provider', model: { provider_id: 'prov-1', model: 'gpt-4o' },
      provider_binding: { state: 'bound', provider_id: 'prov-1', model: 'gpt-4o' },
      enabled: true, is_default: true, execution_host_id: 'host-server', workspace_location_id: null,
      workspace_mode: 'managed', runtime_installation: 'managed:1.0.0', updated_at: 't1',
    }
    const PROFILE_B = {
      ...PROFILE_A, id: 'p2', name: 'Native', backend_mode: 'runtime_native', model: null, provider_binding: null, is_default: false,
    }
    const host = () => screen.getByRole('button', { name: 'Execution host' })
    const settle = () => new Promise(resolve => setTimeout(resolve, 50))
    const retryVersions = async () => {
      const banner = screen.getAllByRole('alert').find(node => /Version history could not be loaded/.test(node.textContent ?? ''))!
      await userEvent.click(within(banner).getByRole('button', { name: 'Retry' }))
    }
    const chooseProfile = async (name: RegExp) => {
      await userEvent.click(screen.getByRole('button', { name: 'Profile' }))
      await userEvent.click(await screen.findByRole('option', { name }))
    }

    beforeEach(() => {
      installRuntimeMock.mockReset()
      listRuntimeProfilesMock.mockResolvedValue([PROFILE_A, PROFILE_B])
      executionTargetsMock.mockResolvedValue({ targets: [serverTarget, laptopTarget([])] })
      // A failed version read offers the read-only Retry that rereads access.
      listVersionsMock.mockRejectedValue(Object.assign(new Error('unavailable'), { status: 503 }))
    })

    /** Profile A, an unsaved Laptop choice, and an Install of Claude Code there that has not answered. */
    async function startInstall() {
      let answer: ((value: unknown) => void) | null = null
      installRuntimeMock.mockReturnValue(new Promise(resolve => { answer = resolve }))
      render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
      await openAdvancedRuntime()
      await waitFor(() => expect(host()).toHaveTextContent('Server Runtime · online'))
      await userEvent.click(host())
      await userEvent.click(await screen.findByRole('option', { name: 'Laptop · online' }))
      await userEvent.click(await screen.findByRole('button', { name: 'Install' }))
      await waitFor(() => expect(installRuntimeMock).toHaveBeenCalledWith('host-laptop', 'claude_code'))
      return () => answer!({ host_id: 'host-laptop', runtime_key: 'claude_code', ok: true, error: null, installation: 'native:1' })
    }

    /** The reseeded Profile's own saved target, runtime and backend, untouched, and what Save sends. */
    async function expectSavedTarget(profile: { id: string; backend_mode: string }) {
      expect(host()).toHaveTextContent('Server Runtime')
      expect(host()).not.toHaveTextContent('Laptop')
      expect(screen.getByRole('button', { name: 'Runtime' })).toHaveTextContent('OpenCode')
      expect(screen.getByRole('button', { name: 'Model source' })).toHaveTextContent(
        profile.backend_mode === 'model_provider' ? 'Prov (openai)' : /own account/i,
      )
      expect(screen.queryByText(/the model service was removed/i)).toBeNull()
      await userEvent.click(screen.getByRole('button', { name: 'Save runtime profile' }))
      await waitFor(() => expect(updateRuntimeProfileMock).toHaveBeenCalledWith('a1', profile.id, expect.objectContaining({
        runtime_key: 'opencode', backend_mode: profile.backend_mode, execution_host_id: 'host-server',
        workspace_mode: 'managed', runtime_installation: 'managed:1.0.0',
      }), undefined, expect.anything()))
    }

    const reseeds = [
      { name: 'Profile A → B', reseed: async () => { await chooseProfile(/Native · opencode/) }, profile: PROFILE_B },
      { name: 'Profile A → B → A', reseed: async () => {
        await chooseProfile(/Native · opencode/)
        await waitFor(() => expect(screen.getByRole('button', { name: 'Model source' })).not.toHaveTextContent('Prov (openai)'))
        await chooseProfile(/Proxied · default/)
      }, profile: PROFILE_A },
      { name: 'the right lost, then regained', reseed: async () => {
        getMock.mockResolvedValue({ ...AGENT, can_manage: false, can_configure_runtime: false })
        await retryVersions()
        await waitFor(() => expect(host()).toBeDisabled())
        getMock.mockResolvedValue(AGENT)
        await retryVersions()
        await waitFor(() => expect(host()).toBeEnabled())
      }, profile: PROFILE_A },
    ]

    for (const { name, reseed, profile } of reseeds) {
      it(`answering after ${name} neither rereads nor selects, and leaves the current target, runtime and provider`, async () => {
        const answer = await startInstall()
        await reseed()
        await waitFor(() => expect(host()).toHaveTextContent('Server Runtime'))
        await settle()
        const reads = executionTargetsMock.mock.calls.length
        answer()
        await settle()
        expect(executionTargetsMock).toHaveBeenCalledTimes(reads)
        await expectSavedTarget(profile)
      })

      it(`a reread that answers after ${name} selects nothing`, async () => {
        const answer = await startInstall()
        // The install answers while that picker is live; its reread does not yet.
        let reread: ((value: unknown) => void) | null = null
        executionTargetsMock.mockReturnValueOnce(new Promise(resolve => { reread = resolve }))
        const reads = executionTargetsMock.mock.calls.length
        answer()
        await waitFor(() => expect(executionTargetsMock).toHaveBeenCalledTimes(reads + 1))
        await reseed()
        await waitFor(() => expect(host()).toHaveTextContent('Server Runtime'))
        reread!({ targets: [serverTarget, laptopTarget([{ id: 'native:1', version: '2.0.0', logged_in: true }])] })
        await settle()
        await expectSavedTarget(profile)
      })
    }

    it('a live picker rereads and selects what it installed', async () => {
      const answer = await startInstall()
      const reads = executionTargetsMock.mock.calls.length
      executionTargetsMock.mockResolvedValue({ targets: [serverTarget, laptopTarget([{ id: 'native:1', version: '2.0.0', logged_in: true }])] })
      answer()
      await waitFor(() => expect(screen.getByRole('button', { name: 'Runtime installation' })).toHaveTextContent('native:1'))
      expect(executionTargetsMock).toHaveBeenCalledTimes(reads + 1)
      expect(host()).toHaveTextContent('Laptop')
      expect(screen.getByRole('button', { name: 'Runtime' })).toHaveTextContent('Claude Code')
      await userEvent.click(screen.getByRole('button', { name: 'Save runtime profile' }))
      await waitFor(() => expect(updateRuntimeProfileMock).toHaveBeenCalledWith('a1', 'p1', expect.objectContaining({
        runtime_key: 'claude_code', backend_mode: 'runtime_native', execution_host_id: 'host-laptop', runtime_installation: 'native:1',
      }), undefined, expect.anything()))
    })
  })

  describe('an install whose receipt or reread answers after a newer choice in the same Host picker', () => {
    const managed = [{ id: 'managed:1.0.0', version: '1.0.0', logged_in: true }]
    const serverTarget = {
      host_id: 'host-server', host_name: 'Server Runtime', host_kind: 'server', host_online: true, locations: [], managed_workspace_available: true,
      runtimes: CATALOG.map(runtime => ({ runtime_key: runtime.runtime_key, display_name: runtime.display_name, installations: managed })),
    }
    // The Laptop has OpenCode but no Claude Code copy, and one Project Folder.
    const laptopTarget = (claudeCode: Array<{ id: string; version: string; logged_in: boolean }>) => ({
      host_id: 'host-laptop', host_name: 'Laptop', host_kind: 'remote', host_online: true, managed_workspace_available: true,
      locations: [{ id: 'loc-1', project_folder_id: 'folder-1', folder_name: 'Repo', display_path: '/repo', execution_ready: true }],
      runtimes: [
        { runtime_key: 'claude_code', display_name: 'Claude Code', installations: claudeCode },
        { runtime_key: 'opencode', display_name: 'OpenCode', installations: [{ id: 'native-oc:1', version: '1.0.0', logged_in: true }] },
      ],
    })
    const PROFILE = {
      id: 'p1', agent_id: 'a1', name: 'Native', runtime_key: 'opencode', runtime_config_json: {}, runtime_policy_json: {},
      backend_mode: 'runtime_native', model: null, provider_binding: null,
      enabled: true, is_default: true, execution_host_id: 'host-server', workspace_location_id: null,
      workspace_mode: 'managed', runtime_installation: 'managed:1.0.0', updated_at: 't1',
    }
    const host = () => screen.getByRole('button', { name: 'Execution host' })
    const runtime = () => screen.getByRole('button', { name: 'Runtime' })
    const folder = () => screen.getByRole('button', { name: 'Default Folder (optional)' })
    const settle = () => new Promise(resolve => setTimeout(resolve, 50))
    const choose = async (select: string, option: string) => {
      await waitFor(() => expect(screen.getByRole('button', { name: select })).toBeEnabled())
      await userEvent.click(screen.getByRole('button', { name: select }))
      await userEvent.click(await screen.findByRole('option', { name: option }))
    }
    const save = () => userEvent.click(screen.getByRole('button', { name: 'Save runtime profile' }))

    beforeEach(() => {
      installRuntimeMock.mockReset()
      listRuntimeProfilesMock.mockResolvedValue([PROFILE])
      executionTargetsMock.mockResolvedValue({ targets: [serverTarget, laptopTarget([])] })
    })

    /** The Laptop chosen, and an Install of Claude Code there that has not answered. */
    async function startInstall() {
      let answer: ((value: unknown) => void) | null = null
      installRuntimeMock.mockReturnValue(new Promise(resolve => { answer = resolve }))
      render(<MemoryRouter><AgentDetailPage /></MemoryRouter>)
      await openAdvancedRuntime()
      await waitFor(() => expect(host()).toHaveTextContent('Server Runtime · online'))
      await choose('Execution host', 'Laptop · online')
      expect(runtime()).toHaveTextContent('Claude Code')
      expect(folder()).toHaveTextContent('No default Folder')
      await userEvent.click(await screen.findByRole('button', { name: 'Install' }))
      await waitFor(() => expect(installRuntimeMock).toHaveBeenCalledWith('host-laptop', 'claude_code'))
      return () => answer!({ host_id: 'host-laptop', runtime_key: 'claude_code', ok: true, error: null, installation: 'native:1' })
    }

    /** Runtime → OpenCode on the Laptop, then the proxied backend, which Claude Code would reset. */
    async function chooseProxiedOpenCode() {
      await choose('Runtime', 'OpenCode')
      await choose('Model source', 'Prov (openai)')
    }
    async function expectProxiedOpenCode() {
      expect(host()).toHaveTextContent('Laptop')
      expect(runtime()).toHaveTextContent('OpenCode')
      expect(screen.getByRole('button', { name: 'Runtime installation' })).toHaveTextContent('native-oc:1')
      expect(screen.getByRole('button', { name: 'Model source' })).toHaveTextContent('Prov (openai)')
      expect(screen.queryByText(/the model service was removed/i)).toBeNull()
    }
    async function chooseFolder() { await choose('Default Folder (optional)', 'Use a Project Folder by default') }
    async function expectFolder() {
      expect(folder()).toHaveTextContent('Use a Project Folder by default')
      expect(screen.getByRole('button', { name: 'Execution Location' })).toHaveTextContent('Repo')
      expect(runtime()).toHaveTextContent('Claude Code')
      // Nothing was selected for this Folder: there is no Claude Code copy bound to it yet.
      await save()
      await settle()
      expect(updateRuntimeProfileMock).not.toHaveBeenCalled()
    }
    /** Away and back to Claude Code: the same runtime again, but a newer choice than the one the Install saw. */
    async function chooseRuntimeBack() {
      await choose('Runtime', 'OpenCode')
      await choose('Runtime', 'Claude Code')
    }
    async function expectNothingSelected() {
      expect(host()).toHaveTextContent('Laptop')
      expect(runtime()).toHaveTextContent('Claude Code')
      await save()
      await settle()
      expect(updateRuntimeProfileMock).not.toHaveBeenCalled()
    }

    const choices = [
      { name: 'a Runtime change', choose: chooseProxiedOpenCode, expect: expectProxiedOpenCode },
      { name: 'a workspace mode change', choose: chooseFolder, expect: expectFolder },
      { name: 'a Runtime change and back to the original', choose: chooseRuntimeBack, expect: expectNothingSelected },
    ]

    it('a receipt after a Host change leaves the newly chosen Host', async () => {
      const answer = await startInstall()
      await choose('Execution host', 'Server Runtime · online')
      answer()
      await settle()
      // The Server Runtime's first runtime is chosen with it; the Laptop's new copy is not.
      expect(host()).toHaveTextContent('Server Runtime')
      expect(runtime()).toHaveTextContent('Claude Code')
      await save()
      await waitFor(() => expect(updateRuntimeProfileMock).toHaveBeenCalledWith('a1', 'p1', expect.objectContaining({
        runtime_key: 'claude_code', execution_host_id: 'host-server', workspace_mode: 'managed', runtime_installation: 'managed:1.0.0',
      }), undefined, expect.anything()))
    })

    it('a receipt after a Host change and back to the original Host selects nothing', async () => {
      const answer = await startInstall()
      await choose('Execution host', 'Server Runtime · online')
      await choose('Execution host', 'Laptop · online')
      answer()
      await settle()
      await expectNothingSelected()
    })

    for (const choice of choices) {
      it(`a receipt after ${choice.name} selects nothing and keeps the newer choice`, async () => {
        const answer = await startInstall()
        await choice.choose()
        answer()
        await settle()
        await choice.expect()
      })

      it(`a reread that answers after ${choice.name} selects nothing and keeps the newer choice`, async () => {
        const answer = await startInstall()
        let reread: ((value: unknown) => void) | null = null
        executionTargetsMock.mockReturnValueOnce(new Promise(resolve => { reread = resolve }))
        const reads = executionTargetsMock.mock.calls.length
        answer()
        await waitFor(() => expect(executionTargetsMock).toHaveBeenCalledTimes(reads + 1))
        await choice.choose()
        reread!({ targets: [serverTarget, laptopTarget([{ id: 'native:1', version: '2.0.0', logged_in: true }])] })
        await settle()
        await choice.expect()
      })
    }

    // The refreshed list now has the copy, but nothing bound it: it must not look chosen.
    const awayAndBack = [
      { name: 'a Host change and back', choose: async () => { await choose('Execution host', 'Server Runtime · online'); await choose('Execution host', 'Laptop · online') } },
      { name: 'a Runtime change and back', choose: chooseRuntimeBack },
    ]
    for (const choice of awayAndBack) {
      it(`after ${choice.name}, the refreshed copy is listed unselected and saves once chosen`, async () => {
        const answer = await startInstall()
        await choice.choose()
        executionTargetsMock.mockResolvedValue({ targets: [serverTarget, laptopTarget([{ id: 'native:1', version: '2.0.0', logged_in: true }])] })
        answer()
        const installation = await screen.findByRole('button', { name: 'Runtime installation' })
        expect(installation).toHaveTextContent('Choose an installation')
        expect(installation).not.toHaveTextContent('native:1')
        await save()
        await settle()
        expect(updateRuntimeProfileMock).not.toHaveBeenCalled()
        await choose('Runtime installation', 'native:1 · 2.0.0 · logged in')
        expect(installation).toHaveTextContent('native:1')
        await save()
        await waitFor(() => expect(updateRuntimeProfileMock).toHaveBeenCalledWith('a1', 'p1', expect.objectContaining({
          runtime_key: 'claude_code', execution_host_id: 'host-laptop', workspace_mode: 'managed', runtime_installation: 'native:1',
        }), undefined, expect.anything()))
      })
    }

    it('without a newer choice the installed copy is still selected', async () => {
      const answer = await startInstall()
      executionTargetsMock.mockResolvedValue({ targets: [serverTarget, laptopTarget([{ id: 'native:1', version: '2.0.0', logged_in: true }])] })
      answer()
      await waitFor(() => expect(screen.getByRole('button', { name: 'Runtime installation' })).toHaveTextContent('native:1'))
      await save()
      await waitFor(() => expect(updateRuntimeProfileMock).toHaveBeenCalledWith('a1', 'p1', expect.objectContaining({
        runtime_key: 'claude_code', execution_host_id: 'host-laptop', workspace_mode: 'managed', runtime_installation: 'native:1',
      }), undefined, expect.anything()))
    })
  })
})

/** A 409 as the operation core sends it: `metadata.code` names a moved basis; without it, a rule. */
function refusal(message: string, code?: string) {
  return Object.assign(new Error(message), { status: 409, code: 'operation_conflict', payload: { error: { code: 'operation_conflict', message, metadata: code ? { code } : {} } } })
}
function basisChanged(message: string) {
  return refusal(message, 'agent_write_basis_changed')
}
