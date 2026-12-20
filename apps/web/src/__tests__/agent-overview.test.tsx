import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { AgentOut, AgentRuntimeProfileOut, AgentVersionOut } from '../types/api'
import type { AgentDefinitionWriteOut } from '../api/agents'
import { clearTabResidue } from '../lib/sessionResidue'

const mocks = vi.hoisted(() => ({
  agentId: 'a1',
  userId: 'u1',
  navigate: vi.fn(),
  restoreVersion: vi.fn(),
  listVersions: vi.fn(),
  get: vi.fn(),
  updateConfig: vi.fn(),
  listRuntimeProfiles: vi.fn(),
  updateRuntimeProfile: vi.fn(),
  createRuntimeProfile: vi.fn(),
  runtimeDefinitions: vi.fn(),
  saveConversationSessionConfig: vi.fn(),
  models: vi.fn(),
  roleGet: vi.fn(),
  hostsList: vi.fn(),
  update: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
  commandReceipt: vi.fn(),
  transportGet: vi.fn(),
}))

// Only the real API wrapper a test opts into (through `vi.importActual`) reaches these two.
vi.mock('../api/operations', async (orig) => ({ ...(await orig<typeof import('../api/operations')>()), commandReceipt: mocks.commandReceipt }))
vi.mock('../api/transport', async (orig) => ({ ...(await orig<typeof import('../api/transport')>()), get: mocks.transportGet }))
vi.mock('../api/systemResources', () => ({ listSystemResources: vi.fn(async () => ({ skills: [], data_packs: [] })) }))

vi.mock('sonner', () => ({ toast: mocks.toast }))

vi.mock('../api/client', () => ({
  notesCollectionsApi: { list: vi.fn(async () => [{ id:'folder', name:'Papers' }]) },
  agentsApi: {
    checkRuntimeTrial: () => new Promise(() => {}),
    get: mocks.get,
    update: mocks.update,
    updateConfig: mocks.updateConfig,
    listVersions: mocks.listVersions,
    listRunsForAgent: vi.fn(async () => []),
    listRuntimeProfiles: mocks.listRuntimeProfiles,
    updateRuntimeProfile: mocks.updateRuntimeProfile,
    createRuntimeProfile: mocks.createRuntimeProfile,
    saveConversationSessionConfig: mocks.saveConversationSessionConfig,
    listProposals: vi.fn(async () => []),
    restoreVersion: mocks.restoreVersion,
  },
  agentRolesApi: { get: mocks.roleGet },
  hostsApi: {
    list: mocks.hostsList,
    listRuntimeDefinitions: mocks.runtimeDefinitions,
    executionTargets: vi.fn(async () => ({ targets: [] })),
  },
  providersApi: { models: mocks.models, usable: vi.fn(async () => []) },
}))
vi.mock('../contexts/SpaceContext', () => ({
  useSpace: () => ({ activeSpaceId: 's1', userId: mocks.userId, spaces: [{ id: 's1', name: 'Space One', type: 'team', role: 'member' }] }),
}))
vi.mock('../core/spaceNav', () => ({
  useSpaceNavigate: () => mocks.navigate,
  SpaceLink: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={typeof to === 'string' ? to : '#'}>{children}</a>,
}))
vi.mock('../modules/agents/ConfigCards', () => ({
  InputsView: () => null, OutputsView: () => null, ScheduleView: () => null, SafetyView: () => null,
}))
vi.mock('../modules/agents/AssistantSettingsPanel', () => ({
  default: ({ projectId }: { projectId: string | null }) => <div data-testid="assistant-preferences" data-project={projectId ?? 'space'} />,
}))
vi.mock('../components/ContentAccessControl', () => ({ ContentAccessControl: () => <div data-testid="access-control" /> }))
vi.mock('../modules/providers/ProviderSelector', () => ({ default: () => <div data-testid="provider-selector" /> }))
vi.mock('react-router-dom', async (orig) => ({
  ...(await orig<typeof import('react-router-dom')>()),
  useParams: () => ({ agentId: mocks.agentId }),
}))

import { MemoryRouter } from 'react-router-dom'
import AgentDetailPage from '../modules/agents/AgentDetailPage'
import AgentDefaultModelCard from '../modules/agents/AgentDefaultModelCard'

function renderPage(entry = '/agents/a1') {
  return render(<MemoryRouter initialEntries={[entry]}><AgentDetailPage /></MemoryRouter>)
}

const GUIDE = 'Read the inbox first.\n\n  Keep this indented line.\n\nThen summarize.'
const VERSION = {
  id: 'v1', agent_id: 'a1', space_id: 's1', version_label: 'v3', system_prompt: GUIDE, prompt_provenance_json: null,
  context_policy_json: {}, memory_policy_json: {}, tool_policy_json: {}, output_policy_json: {}, schedule_config_json: {}, created_at: '',
} as unknown as AgentVersionOut

function agent(overrides: Partial<AgentOut> = {}): AgentOut {
  return {
    id: 'a1', space_id: 's1', project_id: null, created_by_user_id: 'u1', name: 'Inbox Helper',
    description: 'Sorts my inbox', visibility: 'private', access_level: 'full', role_instruction: null,
    status: 'active', agent_kind: 'standard', current_version_id: 'v1',
    source_role_id: null, source_role_version_id: null, model: null, runtime_key: 'opencode',
    system_prompt: GUIDE, created_at: '', updated_at: '', can_manage: true, can_configure_runtime: true, ...overrides,
  }
}

function profile(overrides: Partial<AgentRuntimeProfileOut> = {}): AgentRuntimeProfileOut {
  return {
    id: 'p1', space_id: 's1', agent_id: 'a1', name: 'Default', runtime_key: 'opencode', backend_mode: 'model_provider',
    execution_host_id: 'host-server', workspace_location_id: null, workspace_mode: 'managed', runtime_installation: 'managed:1',
    model: { provider_id: 'prov-1', provider_name: 'Acme', provider_type: 'openai', model: 'model-a' },
    provider_binding: { state: 'bound', provider_id: 'prov-1', model: 'model-a' },
    runtime_config_json: { keep: true }, runtime_policy_json: {}, enabled: true, is_default: true, created_at: '', updated_at: '',
    ...overrides,
  } as AgentRuntimeProfileOut
}

describe('AgentDetailPage — Overview', () => {
  beforeEach(() => {
    Object.values(mocks).forEach(mock => { if (typeof mock === 'function') mock.mockReset() })
    Object.values(mocks.toast).forEach(mock => mock.mockReset())
    mocks.agentId = 'a1'
    mocks.userId = 'u1'
    mocks.hostsList.mockResolvedValue({ items: [] })
    mocks.get.mockResolvedValue(agent())
    mocks.listVersions.mockResolvedValue([VERSION])
    mocks.updateConfig.mockResolvedValue(agent())
    mocks.updateRuntimeProfile.mockResolvedValue(profile())
    mocks.listRuntimeProfiles.mockResolvedValue([])
    mocks.models.mockResolvedValue({ models: ['model-a', 'model-b'] })
    mocks.roleGet.mockResolvedValue({ name: 'Activity Reflector' })
    mocks.runtimeDefinitions.mockResolvedValue({ items: [] })
  })

  it('opens on Overview with only Overview and Advanced settings as main tabs, and shows the whole guide as written', async () => {
    renderPage()
    const main = await screen.findByRole('tab', { name: 'Overview' })
    expect(main).toHaveAttribute('aria-selected', 'true')
    expect(within(main.parentElement!).getAllByRole('tab').map(tab => tab.textContent)).toEqual(['Overview', 'Advanced settings'])
    expect(screen.getByText('Sorts my inbox')).toBeInTheDocument()
    expect(screen.getByText('Created directly, not from a role.')).toBeInTheDocument()
    expect(screen.getByText((_, node) => node?.textContent === GUIDE && node.tagName === 'DIV')).toBeInTheDocument()
  })

  it('loads the same Agent afresh after changing accounts and ignores the old response', async () => {
    let finishOld!: (value: AgentOut) => void
    mocks.get.mockReturnValueOnce(new Promise(resolve => { finishOld = resolve }))
    const { rerender } = renderPage()
    expect(mocks.get).toHaveBeenCalledTimes(1)

    mocks.userId = 'u2'
    mocks.get.mockResolvedValue(agent({ name: 'Current account Agent' }))
    rerender(<MemoryRouter initialEntries={['/agents/a1']}><AgentDetailPage /></MemoryRouter>)
    await screen.findByRole('heading', { name: /Current account Agent/ })

    await act(async () => finishOld(agent({ name: 'Previous account Agent' })))
    expect(screen.queryByText('Previous account Agent')).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /Current account Agent/ })).toBeInTheDocument()
  })

  it('saves the work guide as one free text exactly as written, without touching name or description', async () => {
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Edit work guide' }))
    const box = screen.getByRole('textbox', { name: 'Work guide' })
    await userEvent.type(box, '\n\nNew last paragraph.')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mocks.updateConfig).toHaveBeenCalledWith('a1', { system_prompt: `${GUIDE}\n\nNew last paragraph.` }, undefined, expect.any(Function)))
  })

  it('saves name and description without resending the work guide', async () => {
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    await userEvent.clear(screen.getByRole('textbox', { name: 'Description' }))
    await userEvent.type(screen.getByRole('textbox', { name: 'Description' }), 'Sorts mail')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mocks.updateConfig).toHaveBeenCalledWith('a1', { name: 'Inbox Helper', description: 'Sorts mail' }, undefined, expect.any(Function)))
  })

  it('names the source role by its readable name', async () => {
    mocks.get.mockResolvedValue(agent({ source_role_id: 'memory_reflector', source_role_version_id: 'rv1' }))
    renderPage()
    expect(await screen.findByRole('link', { name: 'Activity Reflector' })).toHaveAttribute('href', '/agents/roles/memory_reflector')
  })

  it('switches only the model of the actual default profile, never a previewed one or a conversation setting', async () => {
    mocks.listRuntimeProfiles.mockResolvedValue([
      profile({ id: 'p2', name: 'Preview', is_default: false, provider_binding: { state: 'bound', provider_id: 'prov-2', model: 'other' } }),
      profile(),
    ])
    renderPage()
    const select = await screen.findByRole('button', { name: 'Default model' })
    expect(select).toHaveTextContent('model-a')
    expect(mocks.models).toHaveBeenCalledWith('prov-1')
    await userEvent.click(select)
    await userEvent.click(await screen.findByRole('option', { name: 'model-b' }))
    await waitFor(() => expect(mocks.updateRuntimeProfile).toHaveBeenCalledWith('a1', 'p1', { model_name: 'model-b', expected: { is_default: true, backend_mode: 'model_provider', model_provider_id: 'prov-1', model_name: 'model-a' } }, undefined, expect.any(Function)))
    expect(mocks.updateRuntimeProfile).toHaveBeenCalledTimes(1)
    expect(mocks.saveConversationSessionConfig).not.toHaveBeenCalled()
  })

  it('takes a typed model name when the provider lists no models', async () => {
    mocks.listRuntimeProfiles.mockResolvedValue([profile()])
    mocks.models.mockResolvedValue({ models: [] })
    renderPage()
    expect(await screen.findByText('This provider lists no models. Enter a model name.')).toBeInTheDocument()
    const input = screen.getByRole('textbox', { name: 'Default model' })
    expect(screen.getByRole('button', { name: 'Switch' })).toBeDisabled()
    await userEvent.clear(input)
    await userEvent.type(input, 'model-z')
    await userEvent.click(screen.getByRole('button', { name: 'Switch' }))
    await waitFor(() => expect(mocks.updateRuntimeProfile).toHaveBeenCalledWith('a1', 'p1', { model_name: 'model-z', expected: { is_default: true, backend_mode: 'model_provider', model_provider_id: 'prov-1', model_name: 'model-a' } }, undefined, expect.any(Function)))
  })

  it('says there is no default profile and opens Runtime environment instead of guessing one', async () => {
    mocks.listRuntimeProfiles.mockResolvedValue([profile({ is_default: false })])
    renderPage()
    expect(await screen.findByText(/no default runtime profile is set/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Default model' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Open runtime environment' }))
    expect(await screen.findByRole('tab', { name: 'Runtime environment' })).toHaveAttribute('aria-selected', 'true')
    expect(mocks.updateRuntimeProfile).not.toHaveBeenCalled()
  })

  it('offers a stopped Agent with no Profile no way to a Profile it cannot create, and keeps the way to an existing one', async () => {
    mocks.get.mockResolvedValue(agent({ status: 'disabled' }))
    const empty = renderPage()
    expect(await screen.findByText(/stopped and has no runtime profile\. restore it to add one/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Open runtime environment' })).toBeNull()
    empty.unmount()

    // Stopped with a Profile (none default): the entry leads to editing that Profile.
    mocks.listRuntimeProfiles.mockResolvedValue([profile({ is_default: false })])
    const existing = renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Open runtime environment' }))
    expect(await screen.findByRole('tab', { name: 'Runtime environment' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByRole('button', { name: 'New profile' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Save runtime profile' })).toBeInTheDocument()
    existing.unmount()

    // Restored with no Profile: the entry is back and Runtime environment composes the first one.
    mocks.listRuntimeProfiles.mockResolvedValue([])
    mocks.get.mockResolvedValue(agent({ status: 'active' }))
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Open runtime environment' }))
    expect(await screen.findByRole('button', { name: 'Save runtime profile' })).toBeInTheDocument()
    expect(screen.queryByText(/restore it to add/i)).toBeNull()
  })

  it('treats a detail without the Runtime Profile right as read-only, whatever it says about the definition', async () => {
    mocks.listRuntimeProfiles.mockResolvedValue([profile()])
    mocks.get.mockResolvedValue(agent({ can_manage: true, can_configure_runtime: undefined }))
    renderPage()
    expect(await screen.findByText('Current model: model-a')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Default model' })).toBeNull()
    expect(mocks.models).not.toHaveBeenCalled()
  })

  it('offers no Profile-level model for a runtime-native default', async () => {
    mocks.listRuntimeProfiles.mockResolvedValue([profile({ backend_mode: 'runtime_native', model: null, provider_binding: { state: 'unbound', provider_id: null, model: null } })])
    renderPage()
    expect(await screen.findByText(/uses the runtime’s own account/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Default model' })).toBeNull()
    expect(mocks.models).not.toHaveBeenCalled()
  })

  it('shows a viewer who does not manage it the current model without a catalog read, and an empty guide as empty', async () => {
    mocks.get.mockResolvedValue(agent({ can_manage: false, can_configure_runtime: false, created_by_user_id: 'u2', system_prompt: null }))
    mocks.listRuntimeProfiles.mockResolvedValue([profile()])
    renderPage()
    expect(await screen.findByText('Current model: model-a')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Default model' })).toBeNull()
    expect(screen.queryByText(/enter a model name/i)).toBeNull()
    expect(mocks.models).not.toHaveBeenCalled()
    expect(screen.getByText(/view only: you cannot change its runtime profiles/i)).toBeInTheDocument()
    expect(screen.getByText('No work guide yet.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Write work guide' })).toBeDisabled()
  })

  it('tells a viewer whose access withholds the guide that none is shown to them', async () => {
    mocks.get.mockResolvedValue(agent({ can_manage: false, can_configure_runtime: false, created_by_user_id: 'u2', system_prompt: null, system_prompt_withheld: true }))
    renderPage()
    expect(await screen.findByText('No work guide is shown to you.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /work guide/i })).toBeNull()
  })

  it('keeps leading indentation and trailing blank lines, clears explicitly, and does not save a blank or unchanged guide', async () => {
    const indented = '    Indented start\n\nLast line\n\n'
    mocks.get.mockResolvedValue(agent({ system_prompt: indented }))
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Edit work guide' }))
    const box = screen.getByRole('textbox', { name: 'Work guide' })
    expect(box).toHaveValue(indented)
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    await userEvent.clear(box)
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mocks.updateConfig).toHaveBeenCalledWith('a1', { system_prompt: null }, undefined, expect.any(Function)))
  })

  it('does not offer to save a whitespace-only guide when none was set, or an unchanged identity', async () => {
    mocks.get.mockResolvedValue(agent({ system_prompt: null }))
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Write work guide' }))
    await userEvent.type(screen.getByRole('textbox', { name: 'Work guide' }), '   ')
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), '  ')
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    expect(mocks.updateConfig).not.toHaveBeenCalled()
  })

  it('reloads and asks to choose again when the default Profile changed elsewhere, without a second write', async () => {
    mocks.listRuntimeProfiles
      .mockResolvedValueOnce([profile()])
      .mockResolvedValue([profile({ is_default: false }), profile({ id: 'p9', name: 'Now default', provider_binding: { state: 'bound', provider_id: 'prov-1', model: 'model-a' } })])
    mocks.updateRuntimeProfile.mockRejectedValue(basisChanged('This Profile is no longer the default'))
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Default model' }))
    await userEvent.click(await screen.findByRole('option', { name: 'model-b' }))
    expect(await screen.findByText(/Now default/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Default model' })).toHaveTextContent('model-a')
    expect(mocks.updateRuntimeProfile).toHaveBeenCalledTimes(1)
    expect(mocks.listRuntimeProfiles).toHaveBeenCalledTimes(2)
  })

  it('reports a failed Profile read with a retry instead of claiming there is no default', async () => {
    mocks.listRuntimeProfiles.mockRejectedValueOnce(new Error('offline')).mockResolvedValue([profile()])
    renderPage()
    expect(await screen.findByText(/runtime profiles could not be loaded/i)).toBeInTheDocument()
    expect(screen.queryByText(/no default runtime profile is set/i)).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('button', { name: 'Default model' })).toHaveTextContent('model-a')
    expect(screen.queryByText(/runtime profiles could not be loaded/i)).toBeNull()
  })

  it('keeps the last confirmed Profile when the refresh after a save fails', async () => {
    mocks.listRuntimeProfiles.mockResolvedValueOnce([profile()]).mockRejectedValue(new Error('offline'))
    mocks.updateRuntimeProfile.mockResolvedValue(profile({ provider_binding: { state: 'bound', provider_id: 'prov-1', model: 'model-b' } }))
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Default model' }))
    await userEvent.click(await screen.findByRole('option', { name: 'model-b' }))
    expect(await screen.findByText(/could not be refreshed/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Default model' })).toHaveTextContent('model-b')
    expect(screen.queryByText(/no default runtime profile is set/i)).toBeNull()
  })

  it('opens the old ?tab=runs link as the person\'s work without loading the detail page', async () => {
    render(<MemoryRouter initialEntries={['/agents/a1?tab=runs']}><AgentDetailPage /></MemoryRouter>)
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/agent-work', { replace: true }))
    expect(mocks.get).not.toHaveBeenCalled()
  })

  it('lets only the Assistant\'s configurer switch its model; a Project reader sees it read-only', async () => {
    mocks.listRuntimeProfiles.mockResolvedValue([profile()])
    mocks.get.mockResolvedValue(agent({ agent_kind: 'system_assistant', created_by_user_id: undefined, can_manage: false, can_configure_runtime: false }))
    const reader = renderPage()
    expect(await screen.findByText('Current model: model-a')).toBeInTheDocument()
    // The page says why it is read-only, as it does for another person's Agent.
    expect(screen.getAllByRole('note').some(node => /view only: you cannot change its runtime profiles/i.test(node.textContent ?? ''))).toBe(true)
    await userEvent.click(screen.getByRole('tab', { name: 'Advanced settings' }))
    await userEvent.click(await screen.findByRole('tab', { name: 'Tools & permissions' }))
    // Tool policy is version configuration: nobody edits a managed Assistant's here.
    expect(await screen.findByRole('button', { name: 'Save tool settings' })).toBeDisabled()
    reader.unmount()

    mocks.get.mockResolvedValue(agent({ agent_kind: 'system_assistant', created_by_user_id: undefined, can_manage: false, can_configure_runtime: true }))
    renderPage()
    expect(await screen.findByRole('button', { name: 'Default model' })).toBeEnabled()
  })

  it('marks the managed Assistant guide as system-managed and keeps its preferences under Advanced settings', async () => {
    mocks.get.mockResolvedValue(agent({ agent_kind: 'system_assistant', can_manage: false, can_configure_runtime: false }))
    renderPage()
    expect(await screen.findByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText(/the assistant’s core work guide is maintained by the system/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /work guide/i })).toBeNull()
    expect(screen.getByRole('button', { name: 'Edit' })).toBeDisabled()
    await userEvent.click(screen.getByRole('tab', { name: 'Advanced settings' }))
    await userEvent.click(await screen.findByRole('tab', { name: 'Assistant preferences' }))
    expect(await screen.findByTestId('assistant-preferences')).toBeInTheDocument()
  })
  it('reports a committed model switch whose read back failed as saved with a stale view, not as a failed write', async () => {
    mocks.listRuntimeProfiles.mockResolvedValueOnce([profile()]).mockRejectedValue(new Error('offline'))
    mocks.updateRuntimeProfile.mockRejectedValue(Object.assign(new Error('read failed'), { commandSaved: true }))
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Default model' }))
    await userEvent.click(await screen.findByRole('option', { name: 'model-b' }))
    await waitFor(() => expect(mocks.toast.warning).toHaveBeenCalledWith(expect.stringMatching(/switched to model-b, but/i)))
    expect(mocks.toast.error).not.toHaveBeenCalled()
    expect(await screen.findByText(/Runtime profile saved, but it could not be read back/i)).toBeInTheDocument()
    // The chosen model stays on screen; nothing invites a second write until it is read back.
    expect(screen.getByRole('button', { name: 'Default model' })).toHaveTextContent('model-b')
    expect(screen.getByRole('button', { name: 'Default model' })).toBeDisabled()
    expect(mocks.updateRuntimeProfile).toHaveBeenCalledTimes(1)
  })

  it('drops a typed model when the default Profile is rebound to another Provider or backend mode', async () => {
    mocks.models.mockResolvedValue({ models: [] })
    const props = { agentId: 'a1', editable: true, saveProfile: async () => 'saved' as const, onRetry: async () => {}, onOpenRuntime: () => {} }
    const view = render(<AgentDefaultModelCard {...props} profiles={[profile()]} />)
    const input = await screen.findByRole('textbox', { name: 'Default model' })
    await userEvent.clear(input)
    await userEvent.type(input, 'typed-for-acme')
    expect(screen.getByRole('button', { name: 'Switch' })).toBeEnabled()
    // Same model name, another Provider: the draft typed against Acme is gone.
    view.rerender(<AgentDefaultModelCard {...props} profiles={[profile({ model: { provider_id: 'prov-2', provider_name: 'Other', provider_type: 'openai', model: 'model-a' }, provider_binding: { state: 'bound', provider_id: 'prov-2', model: 'model-a' } })]} />)
    expect(await screen.findByRole('textbox', { name: 'Default model' })).toHaveValue('model-a')
    expect(screen.getByRole('button', { name: 'Switch' })).toBeDisabled()
    await userEvent.type(screen.getByRole('textbox', { name: 'Default model' }), '-x')
    view.rerender(<AgentDefaultModelCard {...props} profiles={[profile({ backend_mode: 'runtime_native', provider_binding: { state: 'none', provider_id: null, model: null } as never })]} />)
    expect(screen.queryByRole('textbox', { name: 'Default model' })).toBeNull()
    expect(mocks.updateRuntimeProfile).not.toHaveBeenCalled()
  })

  it('closes the guide editor once the save committed even when the read back failed, without a second write', async () => {
    mocks.updateConfig.mockRejectedValue(Object.assign(new Error('read failed'), { commandSaved: true }))
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Edit work guide' }))
    await userEvent.type(screen.getByRole('textbox', { name: 'Work guide' }), ' More.')
    // The command's own read back failed, and so does the reload.
    mocks.listVersions.mockRejectedValue(new Error('offline'))
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mocks.toast.warning).toHaveBeenCalledWith('Saved, but the latest version could not be reloaded.'))
    expect(mocks.toast.error).not.toHaveBeenCalled()
    expect(screen.queryByRole('textbox', { name: 'Work guide' })).toBeNull()
    expect(mocks.updateConfig).toHaveBeenCalledTimes(1)
  })

  it('keeps edits available and says version history failed when only the version read fails', async () => {
    mocks.listVersions.mockRejectedValueOnce(new Error('offline')).mockResolvedValue([VERSION])
    mocks.listRuntimeProfiles.mockResolvedValue([profile()])
    renderPage()
    expect(await screen.findByRole('button', { name: 'Edit work guide' })).toBeEnabled()
    await userEvent.click(screen.getByRole('tab', { name: 'Advanced settings' }))
    const alert = (await screen.findAllByRole('alert')).find(node => /Version history could not be loaded/.test(node.textContent ?? ''))!
    expect(alert).toBeTruthy()
    // Runtime Profiles do not depend on the version read.
    expect(screen.getByText('Runtime Profiles')).toBeInTheDocument()
    expect(screen.queryByText('This Agent has no current version configured.')).toBeNull()
    await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByText(/Version history could not be loaded/)).toBeNull())
  })

  it('names a Host the viewer cannot see generically, without a raw id or a guessed offline state', async () => {
    mocks.listRuntimeProfiles.mockResolvedValue([profile({ execution_host_id: 'c0ffee00-host-guid' })])
    renderPage()
    const heading = await screen.findByRole('heading', { level: 1 })
    await waitFor(() => expect(heading).toHaveTextContent('Execution host'))
    expect(heading).not.toHaveTextContent('c0ffee00-host-guid')
    expect(heading).not.toHaveTextContent(/offline/i)
    await userEvent.click(screen.getByRole('tab', { name: 'Advanced settings' }))
    expect(await screen.findByTestId('provider-selector')).toBeInTheDocument()
    expect(screen.queryByText(/prov-1/)).toBeNull()
    // The Runtime environment's Host picker names it generically too, without guessing a state.
    const picker = await screen.findByTestId('host-execution-target-picker')
    await waitFor(() => expect(within(picker).getByRole('button', { name: 'Execution host' })).toHaveTextContent('Saved execution host (not in your available list)'))
    expect(picker).not.toHaveTextContent('c0ffee00-host-guid')
    expect(picker).not.toHaveTextContent(/unavailable/i)
  })

  it('offers a managed Assistant no direct chat or Access, its Runtime environment without a version, and its own Project\'s preferences', async () => {
    mocks.get.mockResolvedValue(agent({ agent_kind: 'system_assistant', project_id: 'proj-7', created_by_user_id: undefined, can_manage: false, can_configure_runtime: true }))
    // A version read that fails (not one that denies access) leaves Runtime environment usable.
    mocks.listVersions.mockRejectedValue(Object.assign(new Error('unavailable'), { status: 503 }))
    mocks.listRuntimeProfiles.mockResolvedValue([profile()])
    renderPage()
    expect(await screen.findByRole('tab', { name: 'Overview' })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /open chat/i })).toBeNull()
    expect(screen.queryByTestId('access-control')).toBeNull()
    await userEvent.click(screen.getByRole('tab', { name: 'Advanced settings' }))
    expect(await screen.findByText('Runtime Profiles')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'New profile' })).toBeEnabled()
    await userEvent.click(screen.getByRole('tab', { name: 'Assistant preferences' }))
    expect(await screen.findByTestId('assistant-preferences')).toHaveAttribute('data-project', 'proj-7')
  })

  it('still offers direct chat and Access for an ordinary Agent', async () => {
    renderPage()
    expect(await screen.findByRole('link', { name: /open chat/i })).toHaveAttribute('href', '/agents/a1/chat')
    expect(screen.getByTestId('access-control')).toBeInTheDocument()
  })

  it('never shows a guide in version history after the detail starts withholding it and the version refresh fails', async () => {
    renderPage()
    await userEvent.click(await screen.findByRole('tab', { name: 'Advanced settings' }))
    await userEvent.click(await screen.findByRole('tab', { name: 'Version history' }))
    await userEvent.click(await screen.findByRole('button', { name: 'View config' }))
    expect(screen.getByText(/Read the inbox first/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Hide' }))
    // Access is narrowed elsewhere: the next refresh withholds the guide, and the version read fails.
    mocks.get.mockResolvedValue(agent({ can_manage: false, can_configure_runtime: false, created_by_user_id: 'u2', system_prompt: null, system_prompt_withheld: true }))
    mocks.listVersions.mockRejectedValue(new Error('offline'))
    await userEvent.click(screen.getByRole('tab', { name: 'Tools & permissions' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Save tool settings' }))
    await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2))
    await userEvent.click(screen.getByRole('tab', { name: 'Version history' }))
    await userEvent.click(await screen.findByRole('button', { name: 'View config' }))
    expect(screen.getByText(/"system_prompt": null/)).toBeInTheDocument()
    expect(document.body).not.toHaveTextContent('Read the inbox first')
  })

  it('drops versions older than a new current version when the version refresh fails, so no setting is saved from them', async () => {
    renderPage()
    await userEvent.click(await screen.findByRole('tab', { name: 'Advanced settings' }))
    await userEvent.click(await screen.findByRole('tab', { name: 'Tools & permissions' }))
    mocks.get.mockResolvedValue(agent({ current_version_id: 'v2' }))
    mocks.listVersions.mockRejectedValue(new Error('offline'))
    await userEvent.click(await screen.findByRole('button', { name: 'Save tool settings' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save tool settings' })).toBeNull())
    expect(screen.getAllByText(/Version history could not be loaded/).length).toBeGreaterThan(0)
    await userEvent.click(screen.getByRole('tab', { name: 'Version history' }))
    expect(screen.queryByRole('button', { name: 'View config' })).toBeNull()
    expect(mocks.updateConfig).toHaveBeenCalledTimes(1)
  })

  it('reports a committed tool-policy save whose own read back failed as saved once the reload reads it, without a second version', async () => {
    mocks.updateConfig.mockRejectedValue(Object.assign(new Error('read failed'), { commandSaved: true }))
    renderPage()
    await userEvent.click(await screen.findByRole('tab', { name: 'Advanced settings' }))
    await userEvent.click(await screen.findByRole('tab', { name: 'Tools & permissions' }))
    // The committed save appended v2; the reload shows it.
    mocks.get.mockResolvedValue(agent({ current_version_id: 'v2' }))
    mocks.listVersions.mockResolvedValue([{ ...VERSION, id: 'v2', version_label: 'v4' }, VERSION])
    await userEvent.click(await screen.findByRole('button', { name: 'Save tool settings' }))
    await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledTimes(1))
    expect(mocks.toast.warning).not.toHaveBeenCalled()
    expect(mocks.toast.error).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Save tool settings' })).toBeEnabled()
    expect(mocks.updateConfig).toHaveBeenCalledTimes(1)
  })

  it('keeps every definition write closed across tabs while a committed save is not read back, until a read-only Retry reads it', async () => {
    mocks.updateConfig.mockRejectedValue(Object.assign(new Error('read failed'), { commandSaved: true }))
    mocks.listVersions.mockResolvedValue([VERSION, { ...VERSION, id: 'v0', version_label: 'v2' }])
    renderPage()
    await userEvent.click(await screen.findByRole('tab', { name: 'Advanced settings' }))
    await userEvent.click(await screen.findByRole('tab', { name: 'Tools & permissions' }))
    mocks.get.mockRejectedValue(new Error('offline'))
    await userEvent.click(await screen.findByRole('button', { name: 'Save tool settings' }))
    await waitFor(() => expect(mocks.toast.warning).toHaveBeenCalledWith('Saved, but the latest version could not be reloaded.'))
    expect(screen.getByRole('button', { name: 'Save tool settings' })).toBeDisabled()
    await userEvent.click(screen.getByRole('tab', { name: 'Schedule' }))
    expect(await screen.findByRole('button', { name: 'Save schedule' })).toBeDisabled()
    await userEvent.click(screen.getByRole('tab', { name: 'Version history' }))
    expect(await screen.findByRole('button', { name: 'Restore' })).toBeDisabled()
    // The Overview editors stay closed too; the notice is above both tabs.
    await userEvent.click(screen.getByRole('tab', { name: 'Overview' }))
    expect(screen.getByRole('button', { name: 'Edit work guide' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Edit' })).toBeDisabled()
    const alert = screen.getAllByRole('alert').find(node => /could not be read back yet/.test(node.textContent ?? ''))!
    // A Retry that still cannot read says so and keeps the writes closed.
    await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith('offline'))
    expect(screen.getByRole('button', { name: 'Edit work guide' })).toBeDisabled()
    // A read that still names the version the save was built on has not read it back.
    mocks.get.mockResolvedValue(agent())
    await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith('Some settings still could not be loaded. Try again.'))
    expect(screen.getByRole('button', { name: 'Edit work guide' })).toBeDisabled()
    // The read that shows the version the save appended confirms it.
    mocks.get.mockResolvedValue(agent({ current_version_id: 'v2' }))
    mocks.listVersions.mockResolvedValue([{ ...VERSION, id: 'v2', version_label: 'v4' }, VERSION, { ...VERSION, id: 'v0', version_label: 'v2' }])
    await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit work guide' })).toBeEnabled())
    expect(mocks.updateConfig).toHaveBeenCalledTimes(1)
    expect(mocks.restoreVersion).not.toHaveBeenCalled()
  })

  it('keeps an updated Profile whose read back failed selected and closed across tabs: no second save, New profile or switch', async () => {
    const native = { backend_mode: 'runtime_native' as const, model: null, provider_binding: { state: 'unbound' as const, provider_id: null, model: null } }
    mocks.listRuntimeProfiles.mockResolvedValue([profile(native), profile({ ...native, id: 'p2', name: 'Second', is_default: false })])
    mocks.updateRuntimeProfile.mockRejectedValue(Object.assign(new Error('read failed'), { commandSaved: true }))
    renderPage()
    await userEvent.click(await screen.findByRole('tab', { name: 'Advanced settings' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Profile' }))
    await userEvent.click(await screen.findByRole('option', { name: /Second/ }))
    // The detail itself cannot be reread now.
    mocks.get.mockRejectedValue(new Error('offline'))
    await userEvent.click(screen.getByRole('button', { name: 'Save runtime profile' }))
    await waitFor(() => expect(mocks.toast.warning).toHaveBeenCalledWith('Runtime profile saved, but it could not be read back. Retry loading before saving again.'))
    expect(mocks.toast.success).not.toHaveBeenCalled()
    const closed = () => {
      expect(screen.getByRole('button', { name: 'Save runtime profile' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'New profile' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Profile' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Profile' })).toHaveTextContent('Second')
    }
    closed()
    // Leaving the Runtime section (or the tab) and coming back does not reopen it.
    await userEvent.click(screen.getByRole('tab', { name: 'Overview' }))
    expect(screen.getByText(/Runtime profile saved, but it could not be read back/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('tab', { name: 'Advanced settings' }))
    closed()
    mocks.get.mockResolvedValue(agent())
    const alert = screen.getAllByRole('alert').find(node => /could not be read back/.test(node.textContent ?? ''))!
    await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save runtime profile' })).toBeEnabled())
    expect(screen.getByRole('button', { name: 'Profile' })).toHaveTextContent('Second')
    expect(mocks.updateRuntimeProfile).toHaveBeenCalledTimes(1)
  })

  it('projects a version list that read successfully at the access the same detail read computed', async () => {
    renderPage()
    await userEvent.click(await screen.findByRole('tab', { name: 'Advanced settings' }))
    await userEvent.click(await screen.findByRole('tab', { name: 'Tools & permissions' }))
    // Access narrows between the two reads: the detail withholds the guide, the list still carries it.
    mocks.get.mockResolvedValue(agent({ can_manage: false, can_configure_runtime: false, created_by_user_id: 'u2', system_prompt: null, system_prompt_withheld: true }))
    await userEvent.click(await screen.findByRole('button', { name: 'Save tool settings' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save tool settings' })).toBeDisabled())
    await userEvent.click(screen.getByRole('tab', { name: 'Version history' }))
    await userEvent.click(await screen.findByRole('button', { name: 'View config' }))
    expect(screen.getByText(/"system_prompt": null/)).toBeInTheDocument()
    expect(document.body).not.toHaveTextContent('Read the inbox first')
  })

  it('closes an open guide or identity editor and drops its draft as soon as access narrows', async () => {
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Edit work guide' }))
    await userEvent.type(screen.getByRole('textbox', { name: 'Work guide' }), ' Draft.')
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
    await userEvent.clear(screen.getByRole('textbox', { name: 'Name' }))
    await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), 'Renamed')
    mocks.get.mockResolvedValue(agent({ name: 'Renamed', can_manage: false, can_configure_runtime: false, created_by_user_id: 'u2', system_prompt: null, system_prompt_withheld: true }))
    await userEvent.click(screen.getAllByRole('button', { name: 'Save' })[0])
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Work guide' })).toBeNull())
    expect(screen.queryByRole('textbox', { name: 'Name' })).toBeNull()
    expect(document.body).not.toHaveTextContent('Read the inbox first')
    expect(document.body).not.toHaveTextContent('Draft.')
    expect(screen.getByText('No work guide is shown to you.')).toBeInTheDocument()
    expect(mocks.updateConfig).toHaveBeenCalledTimes(1)
  })

  it('saves only the scoped note grant and the revision the owner saw', async () => {
    mocks.get.mockResolvedValue(agent({note_grant:{mode:'write',folder_id:null,revision:4}}))
    mocks.update.mockResolvedValue(agent({note_grant:{mode:'read',folder_id:'folder',revision:5}}))
    renderPage()
    await userEvent.click(await screen.findByRole('tab', { name: 'Advanced settings' }))
    await userEvent.click(await screen.findByRole('tab', { name: 'Tools & permissions' }))
    await userEvent.click(await screen.findByRole('button', {name:'Private notes in direct chats'}))
    await userEvent.click(await screen.findByRole('option', {name:'Read only'}))
    await userEvent.click(screen.getByRole('button', {name:'Folder'}))
    await userEvent.click(await screen.findByRole('option', {name:'Papers'}))
    await userEvent.click(screen.getByRole('button', {name:'Save access'}))
    expect(mocks.update).toHaveBeenCalledWith('a1',{note_grant:{mode:'read',folder_id:'folder',revision:4}},undefined,expect.any(Function))
  })

  it('edits Tools and Schedule only from the exact current version and sends that version as the basis', async () => {
    // The detail names v2; the version list that answered still ends at v1.
    mocks.get.mockResolvedValue(agent({ current_version_id: 'v2' }))
    renderPage()
    await userEvent.click(await screen.findByRole('tab', { name: 'Advanced settings' }))
    await userEvent.click(await screen.findByRole('tab', { name: 'Tools & permissions' }))
    expect(screen.queryByRole('button', { name: 'Save tool settings' })).toBeNull()
    expect(screen.getAllByText(/Version history could not be loaded/).length).toBeGreaterThan(0)
    await userEvent.click(screen.getByRole('tab', { name: 'Schedule' }))
    expect(screen.queryByRole('button', { name: 'Save schedule' })).toBeNull()
    // Once the list holds v2, the save names v2 as what it was built on.
    mocks.listVersions.mockResolvedValue([{ ...VERSION, id: 'v2', version_label: 'v4' }, VERSION])
    await userEvent.click(screen.getAllByRole('button', { name: 'Retry' })[0])
    await userEvent.click(await screen.findByRole('button', { name: 'Save schedule' }))
    await waitFor(() => expect(mocks.updateConfig).toHaveBeenCalledTimes(1))
    expect(mocks.updateConfig.mock.calls[0][1]).toMatchObject({ expected_current_version_id: 'v2' })
  })

  it('reports a Tools save refused because the version moved, writes nothing more and rereads', async () => {
    mocks.updateConfig.mockRejectedValue(basisChanged('conflict'))
    renderPage()
    await userEvent.click(await screen.findByRole('tab', { name: 'Advanced settings' }))
    await userEvent.click(await screen.findByRole('tab', { name: 'Tools & permissions' }))
    const reads = mocks.get.mock.calls.length
    await userEvent.click(await screen.findByRole('button', { name: 'Save tool settings' }))
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith(expect.stringMatching(/changed elsewhere, so nothing was saved/)))
    await waitFor(() => expect(mocks.get.mock.calls.length).toBe(reads + 1))
    expect(mocks.updateConfig.mock.calls[0][1]).toMatchObject({ expected_current_version_id: 'v1' })
    expect(mocks.toast.success).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Save tool settings' })).toBeEnabled()
  })

  it('keeps a definition write closed while its conflict reread is pending, then behind a Retry that reopens it on the version read back', async () => {
    mocks.updateConfig.mockRejectedValueOnce(basisChanged('conflict'))
    renderPage()
    await userEvent.click(await screen.findByRole('tab', { name: 'Advanced settings' }))
    await userEvent.click(await screen.findByRole('tab', { name: 'Tools & permissions' }))
    const save = await screen.findByRole('button', { name: 'Save tool settings' })
    // The reread's detail GET is held open; the version list already holds v2.
    let failRead: (error: Error) => void = () => {}
    mocks.get.mockImplementationOnce(() => new Promise<AgentOut>((_resolve, reject) => { failRead = reject }))
    mocks.listVersions.mockResolvedValue([{ ...VERSION, id: 'v2', version_label: 'v4' }, VERSION])
    const reads = mocks.get.mock.calls.length
    await userEvent.click(save)
    await waitFor(() => expect(mocks.updateConfig).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(mocks.get.mock.calls.length).toBe(reads + 1))
    // While the reread is pending, no definition write (another tab's, or a
    // remounted one's) can go out on the old basis a second time.
    await userEvent.click(screen.getByRole('tab', { name: 'Schedule' }))
    const schedule = await screen.findByRole('button', { name: 'Save schedule' })
    expect(schedule).toBeDisabled()
    await userEvent.click(schedule)
    await userEvent.click(screen.getByRole('tab', { name: 'Tools & permissions' }))
    expect(await screen.findByRole('button', { name: 'Save tool settings' })).toBeDisabled()
    await userEvent.click(screen.getByRole('button', { name: 'Save tool settings' }))
    expect(mocks.updateConfig).toHaveBeenCalledTimes(1)
    // The reread fails: the same lock turns stale (no open moment), behind a Retry.
    mocks.get.mockRejectedValue(new Error('detail unavailable'))
    failRead(new Error('detail unavailable'))
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith(expect.stringMatching(/latest values could not be loaded/)))
    const alert = await waitFor(() => {
      const found = screen.getAllByRole('alert').find(node => /latest values could not be loaded/.test(node.textContent ?? ''))
      expect(found).toBeDefined()
      return found!
    })
    expect(screen.getByRole('button', { name: 'Save tool settings' })).toBeDisabled()
    // A Retry that reads the new current version reopens the write on it.
    mocks.get.mockResolvedValue(agent({ current_version_id: 'v2' }))
    await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save tool settings' })).toBeEnabled())
    expect(screen.queryAllByRole('alert').some(node => /latest values could not be loaded/.test(node.textContent ?? ''))).toBe(false)
    await userEvent.click(screen.getByRole('button', { name: 'Save tool settings' }))
    await waitFor(() => expect(mocks.updateConfig).toHaveBeenCalledTimes(2))
    expect(mocks.updateConfig.mock.calls[1][1]).toMatchObject({ expected_current_version_id: 'v2' })
  })

  it('never shows the previous Agent after the route moves to one whose detail cannot be read', async () => {
    const view = renderPage()
    expect(await screen.findByRole('button', { name: 'Edit work guide' })).toBeInTheDocument()
    expect(document.body).toHaveTextContent('Inbox Helper')
    mocks.get.mockImplementation(async (id: string) => { throw Object.assign(new Error(`down ${id}`), { status: 503 }) })
    mocks.agentId = 'a2'
    view.rerender(<MemoryRouter initialEntries={['/agents/a2']}><AgentDetailPage /></MemoryRouter>)
    expect(await screen.findByText('This Agent could not be loaded: down a2')).toBeInTheDocument()
    expect(document.body).not.toHaveTextContent('Inbox Helper')
    expect(screen.queryByRole('button', { name: 'Edit work guide' })).toBeNull()
    expect(mocks.toast.error).not.toHaveBeenCalled()
    // Retry reads the Agent on the route, and only it.
    mocks.get.mockResolvedValue(agent({ id: 'a2', name: 'Second Agent' }))
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('heading', { name: /Second Agent/ })).toBeInTheDocument()
    expect(mocks.get).toHaveBeenLastCalledWith('a2')
  })

  it('drops a late answer for the previous Agent and says "not found" for a missing one', async () => {
    let releaseA1: (value: AgentOut) => void = () => {}
    mocks.get.mockImplementation((id: string) => id === 'a1'
      ? new Promise<AgentOut>(resolve => { releaseA1 = resolve })
      : Promise.reject(Object.assign(new Error('Not found'), { status: 404 })))
    const view = renderPage()
    await waitFor(() => expect(mocks.get).toHaveBeenCalledWith('a1'))
    mocks.agentId = 'a2'
    view.rerender(<MemoryRouter initialEntries={['/agents/a2']}><AgentDetailPage /></MemoryRouter>)
    expect(await screen.findByText('This Agent was not found, or you cannot view it.')).toBeInTheDocument()
    await act(async () => { releaseA1(agent()) })
    expect(document.body).not.toHaveTextContent('Inbox Helper')
    expect(screen.getByText('This Agent was not found, or you cannot view it.')).toBeInTheDocument()
  })

  it('claims no Host for a Profile being composed, and names an unlisted Host generically', async () => {
    mocks.listRuntimeProfiles.mockResolvedValue([profile()])
    renderPage()
    await userEvent.click(await screen.findByRole('tab', { name: 'Advanced settings' }))
    // Header and Runtime card both name the unlisted Host generically.
    await waitFor(() => expect(screen.getAllByText('Execution host')).toHaveLength(2))
    expect(document.body).not.toHaveTextContent('Execution Host')
    await userEvent.click(screen.getByRole('button', { name: 'New profile' }))
    expect(screen.getAllByText('Execution host')).toHaveLength(1)
    expect(document.body).not.toHaveTextContent('Server Runtime')
  })

  it('warns once when a guide save committed and both its read back and the reload failed', async () => {
    mocks.updateConfig.mockRejectedValue(Object.assign(new Error('read failed'), { commandSaved: true }))
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Edit work guide' }))
    mocks.get.mockRejectedValue(new Error('offline'))
    await userEvent.type(screen.getByRole('textbox', { name: 'Work guide' }), ' More.')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mocks.toast.warning).toHaveBeenCalled())
    expect(mocks.toast.warning).toHaveBeenCalledTimes(1)
  })

  it('keeps a created Profile whose read back failed as created: Save stays closed until it is read, never a second create', async () => {
    mocks.listRuntimeProfiles.mockResolvedValueOnce([profile()]).mockRejectedValueOnce(new Error('offline'))
    mocks.createRuntimeProfile.mockRejectedValue(Object.assign(new Error('read failed'), { commandSaved: true, receipt: { profile_id: 'p-new' } }))
    renderPage()
    await userEvent.click(await screen.findByRole('tab', { name: 'Advanced settings' }))
    await userEvent.click(await screen.findByRole('button', { name: 'New profile' }))
    await userEvent.click(screen.getByRole('button', { name: 'Save runtime profile' }))
    await waitFor(() => expect(mocks.toast.warning).toHaveBeenCalledWith('Runtime profile saved, but it could not be read back. Retry loading before saving again.'))
    expect(mocks.toast.error).not.toHaveBeenCalled()
    // Nothing is composed for it (no defaults, no Host), and its place in the picker is kept.
    expect(screen.queryByRole('button', { name: 'Save runtime profile' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Profile' })).toHaveTextContent('Saved profile (not read back yet)')
    expect(screen.getByRole('button', { name: 'New profile' })).toBeDisabled()
    // Leaving the tab and coming back neither reopens the form nor resets it to a new Profile.
    await userEvent.click(screen.getByRole('tab', { name: 'Overview' }))
    await userEvent.click(screen.getByRole('tab', { name: 'Advanced settings' }))
    expect(screen.queryByRole('button', { name: 'Save runtime profile' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Profile' })).toHaveTextContent('Saved profile (not read back yet)')
    const alert = screen.getAllByRole('alert').find(node => /could not be read back/.test(node.textContent ?? ''))!
    mocks.listRuntimeProfiles.mockResolvedValue([profile(), profile({ id: 'p-new', name: 'New runtime profile', is_default: false })])
    await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save runtime profile' })).toBeEnabled())
    expect(screen.getByRole('button', { name: 'Profile' })).toHaveTextContent('New runtime profile')
    expect(mocks.createRuntimeProfile).toHaveBeenCalledTimes(1)
  })

  it('does not compose a first default Profile when the Profile read failed', async () => {
    mocks.listRuntimeProfiles.mockRejectedValue(new Error('offline'))
    renderPage()
    await userEvent.click(await screen.findByRole('tab', { name: 'Advanced settings' }))
    expect(await screen.findByText('Runtime Profiles could not be loaded. Retry before creating or changing one.')).toBeInTheDocument()
    // No composer, so no default name, runtime or Host is claimed for a Profile that may exist.
    expect(screen.queryByRole('button', { name: 'Save runtime profile' })).toBeNull()
    expect(screen.queryByTestId('host-execution-target-picker')).toBeNull()
  })

  it('offers no Provider catalog to a viewer who cannot change the Runtime Profile', async () => {
    mocks.runtimeDefinitions.mockResolvedValue({ items: [{ runtime_key: 'opencode', display_name: 'OpenCode', supports_model_provider: true, provider_api: 'openai_compatible' }] })
    mocks.listRuntimeProfiles.mockResolvedValue([profile()])
    mocks.get.mockResolvedValue(agent({ can_manage: false, can_configure_runtime: false, created_by_user_id: 'u2' }))
    const reader = renderPage()
    await userEvent.click(await screen.findByRole('tab', { name: 'Advanced settings' }))
    expect(await screen.findByText('Saved provider binding: Acme · model-a')).toBeInTheDocument()
    expect(screen.queryByTestId('provider-selector')).toBeNull()
    reader.unmount()
    mocks.get.mockResolvedValue(agent())
    renderPage()
    await userEvent.click(await screen.findByRole('tab', { name: 'Advanced settings' }))
    expect(await screen.findByTestId('provider-selector')).toBeInTheDocument()
  })

  it('offers Reset context only where direct chat exists: not for a stopped Agent or a managed Assistant', async () => {
    mocks.hostsList.mockResolvedValue({ items: [{ id: 'h-mine', name: 'My laptop', owner_user_id: 'u1', status: 'online', kind: 'remote' }] })
    mocks.listRuntimeProfiles.mockResolvedValue([profile({ execution_host_id: 'h-mine' })])
    const active = renderPage()
    expect(await screen.findByRole('button', { name: 'Reset context' })).toBeInTheDocument()
    active.unmount()
    mocks.get.mockResolvedValue(agent({ status: 'disabled' }))
    const stopped = renderPage()
    expect(await screen.findByRole('tab', { name: 'Overview' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reset context' })).toBeNull()
    stopped.unmount()
    mocks.get.mockResolvedValue(agent({ agent_kind: 'system_assistant', project_id: 'proj-7', created_by_user_id: undefined, can_manage: false, can_configure_runtime: true }))
    renderPage()
    expect(await screen.findByRole('tab', { name: 'Overview' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reset context' })).toBeNull()
  })

  it('really drops a draft typed for one Provider, so it does not return when the Profile goes back (A → B → A)', async () => {
    mocks.models.mockResolvedValue({ models: [] })
    const props = { agentId: 'a1', editable: true, saveProfile: async () => 'saved' as const, onRetry: async () => {}, onOpenRuntime: () => {} }
    const view = render(<AgentDefaultModelCard {...props} profiles={[profile()]} />)
    const input = await screen.findByRole('textbox', { name: 'Default model' })
    await userEvent.clear(input)
    await userEvent.type(input, 'typed-for-acme')
    view.rerender(<AgentDefaultModelCard {...props} profiles={[profile({ provider_binding: { state: 'bound', provider_id: 'prov-2', model: 'model-a' } })]} />)
    expect(await screen.findByRole('textbox', { name: 'Default model' })).toHaveValue('model-a')
    view.rerender(<AgentDefaultModelCard {...props} profiles={[profile()]} />)
    expect(await screen.findByRole('textbox', { name: 'Default model' })).toHaveValue('model-a')
    expect(screen.getByRole('button', { name: 'Switch' })).toBeDisabled()
    // Same with the current model itself moving away and back.
    await userEvent.type(screen.getByRole('textbox', { name: 'Default model' }), '-draft')
    view.rerender(<AgentDefaultModelCard {...props} profiles={[profile({ provider_binding: { state: 'bound', provider_id: 'prov-1', model: 'model-b' } })]} />)
    view.rerender(<AgentDefaultModelCard {...props} profiles={[profile()]} />)
    expect(await screen.findByRole('textbox', { name: 'Default model' })).toHaveValue('model-a')
    expect(mocks.updateRuntimeProfile).not.toHaveBeenCalled()
  })

  // ── Write lanes, entries and access withdrawal ─────────────────────────────

  it('drops the detail, drafts and pending write as soon as a read proves access was withdrawn', async () => {
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Edit work guide' }))
    await userEvent.type(screen.getByRole('textbox', { name: 'Work guide' }), ' Draft.')
    mocks.updateConfig.mockResolvedValue(agent({ current_version_id: 'v2' }))
    mocks.get.mockRejectedValue(Object.assign(new Error('Agent not found'), { status: 404 }))
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('This Agent was not found, or you cannot view it.')).toBeInTheDocument()
    expect(document.body).not.toHaveTextContent('Inbox Helper')
    expect(document.body).not.toHaveTextContent('Read the inbox first')
    expect(document.body).not.toHaveTextContent('Draft.')
    expect(screen.queryByRole('tab', { name: 'Overview' })).toBeNull()
    // The write belonged to the access that ended: it reports nothing afterwards.
    expect(mocks.toast.success).not.toHaveBeenCalled()
    expect(mocks.toast.warning).not.toHaveBeenCalled()
  })

  it('resolves parallel reads that disagree about access to the narrower answer', async () => {
    mocks.listRuntimeProfiles.mockResolvedValue([profile()])
    renderPage()
    await userEvent.click(await screen.findByRole('tab', { name: 'Advanced settings' }))
    await userEvent.click(await screen.findByRole('tab', { name: 'Tools & permissions' }))
    // The detail still answers, but its version list now refuses this viewer.
    mocks.updateConfig.mockResolvedValue(agent({ current_version_id: 'v2' }))
    mocks.listVersions.mockRejectedValue(Object.assign(new Error('Forbidden'), { status: 403 }))
    await userEvent.click(await screen.findByRole('button', { name: 'Save tool settings' }))
    expect(await screen.findByText('This Agent was not found, or you cannot view it.')).toBeInTheDocument()
    expect(document.body).not.toHaveTextContent('Inbox Helper')
    expect(screen.queryByText('Runtime Profiles')).toBeNull()
  })

  it('closes a Profile write from before its command is sent, across a tab switch, so a remounted form cannot create twice', async () => {
    mocks.listRuntimeProfiles.mockResolvedValue([profile()])
    let answer: (value: AgentRuntimeProfileOut) => void = () => {}
    mocks.createRuntimeProfile.mockReturnValue(new Promise(resolve => { answer = resolve }))
    renderPage()
    await userEvent.click(await screen.findByRole('tab', { name: 'Advanced settings' }))
    await userEvent.click(await screen.findByRole('button', { name: 'New profile' }))
    await userEvent.click(screen.getByRole('button', { name: 'Save runtime profile' }))
    await userEvent.click(screen.getByRole('tab', { name: 'Overview' }))
    await userEvent.click(screen.getByRole('tab', { name: 'Advanced settings' }))
    expect(screen.getByRole('button', { name: 'New profile' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Save runtime profile' })).toBeDisabled()
    await userEvent.click(screen.getByRole('button', { name: 'Save runtime profile' }))
    const created = profile({ id: 'p-new', name: 'New runtime profile', is_default: false })
    mocks.listRuntimeProfiles.mockResolvedValue([profile(), created])
    answer(created)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save runtime profile' })).toBeEnabled())
    expect(mocks.createRuntimeProfile).toHaveBeenCalledTimes(1)
    expect(mocks.toast.success).toHaveBeenCalledWith('Runtime profile saved')
    await userEvent.click(screen.getByRole('button', { name: 'Profile' }))
    expect(await screen.findByRole('option', { name: /New runtime profile/ })).toBeInTheDocument()
  })

  it('closes every version restore, not just the row being restored, while one is in flight', async () => {
    mocks.listVersions.mockResolvedValue([VERSION, { ...VERSION, id: 'v0', version_label: 'v2' }, { ...VERSION, id: 'v-1', version_label: 'v1' }])
    mocks.restoreVersion.mockReturnValue(new Promise(() => {}))
    renderPage()
    await userEvent.click(await screen.findByRole('tab', { name: 'Advanced settings' }))
    await userEvent.click(await screen.findByRole('tab', { name: 'Version history' }))
    const [first, second] = await screen.findAllByRole('button', { name: 'Restore' })
    await userEvent.click(first)
    expect(second).toBeDisabled()
    await userEvent.click(second)
    await userEvent.click(screen.getByRole('tab', { name: 'Overview' }))
    expect(screen.getByRole('button', { name: 'Edit work guide' })).toBeDisabled()
    expect(mocks.restoreVersion).toHaveBeenCalledTimes(1)
  })

  it('keeps a created Profile closed while a successful Profile read does not contain it', async () => {
    mocks.listRuntimeProfiles.mockResolvedValue([profile()])
    mocks.createRuntimeProfile.mockRejectedValue(Object.assign(new Error('read failed'), { commandSaved: true, receipt: { profile_id: 'p-new' } }))
    renderPage()
    await userEvent.click(await screen.findByRole('tab', { name: 'Advanced settings' }))
    await userEvent.click(await screen.findByRole('button', { name: 'New profile' }))
    await userEvent.click(screen.getByRole('button', { name: 'Save runtime profile' }))
    // The reload succeeded, but without the Profile the receipt names: not read back.
    await waitFor(() => expect(mocks.toast.warning).toHaveBeenCalledWith('Runtime profile saved, but it could not be read back. Retry loading before saving again.'))
    expect(screen.getByRole('button', { name: 'New profile' })).toBeDisabled()
    const alert = screen.getAllByRole('alert').find(node => /could not be read back/.test(node.textContent ?? ''))!
    await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith('Some settings still could not be loaded. Try again.'))
    expect(screen.getByRole('button', { name: 'New profile' })).toBeDisabled()
    mocks.listRuntimeProfiles.mockResolvedValue([profile(), profile({ id: 'p-new', name: 'New runtime profile', is_default: false })])
    await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'New profile' })).toBeEnabled())
    expect(mocks.createRuntimeProfile).toHaveBeenCalledTimes(1)
  })

  it('lets a newer read take over a slow save read back: confirmed once, never locked afterwards', async () => {
    let releaseSlow: (value: AgentOut) => void = () => {}
    mocks.get
      .mockResolvedValueOnce(agent())
      .mockImplementationOnce(() => new Promise<AgentOut>(resolve => { releaseSlow = resolve }))
      .mockResolvedValue(agent({ name: 'Renamed', current_version_id: 'v2' }))
    mocks.listVersions.mockRejectedValueOnce(Object.assign(new Error('unavailable'), { status: 503 }))
      .mockResolvedValue([{ ...VERSION, id: 'v2', version_label: 'v4' }, VERSION])
    mocks.updateConfig.mockResolvedValue(agent({ name: 'Renamed', current_version_id: 'v2' }))
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    await userEvent.clear(screen.getByRole('textbox', { name: 'Name' }))
    await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), 'Renamed')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2))
    // While the save's own reload hangs, the version Retry reads newer state and lands first.
    await userEvent.click(screen.getByRole('tab', { name: 'Advanced settings' }))
    const banner = screen.getAllByRole('alert').find(node => /Version history could not be loaded/.test(node.textContent ?? ''))!
    await userEvent.click(within(banner).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledWith('Name and description saved'))
    // The slow read lands late and is dropped; it neither warns nor locks.
    await act(async () => { releaseSlow(agent()) })
    expect(mocks.toast.warning).not.toHaveBeenCalled()
    expect(mocks.toast.success).toHaveBeenCalledTimes(1)
    await userEvent.click(screen.getByRole('tab', { name: 'Overview' }))
    expect(screen.getByRole('button', { name: 'Edit' })).toBeEnabled()
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Renamed')
  })

  it('isolates each visit: a save started on A before A → B → A reports, locks and rereads nothing on the new A', async () => {
    let answer: (value: AgentOut) => void = () => {}
    mocks.updateConfig.mockReturnValueOnce(new Promise<AgentOut>(resolve => { answer = resolve }))
    mocks.get.mockImplementation(async (id: string) => id === 'a2' ? agent({ id: 'a2', name: 'Second Agent' }) : agent())
    const view = renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Edit work guide' }))
    await userEvent.type(screen.getByRole('textbox', { name: 'Work guide' }), ' More.')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    mocks.agentId = 'a2'
    view.rerender(<MemoryRouter initialEntries={['/agents/a2']}><AgentDetailPage /></MemoryRouter>)
    expect(await screen.findByRole('heading', { name: /Second Agent/ })).toBeInTheDocument()
    mocks.agentId = 'a1'
    view.rerender(<MemoryRouter initialEntries={['/agents/a1']}><AgentDetailPage /></MemoryRouter>)
    expect(await screen.findByRole('heading', { name: /Inbox Helper/ })).toBeInTheDocument()
    // The new visit to A is open, whatever the earlier visit's write is doing.
    expect(screen.getByRole('button', { name: 'Edit work guide' })).toBeEnabled()
    const reads = mocks.get.mock.calls.length
    await act(async () => { answer(agent({ current_version_id: 'v2' })) })
    expect(mocks.toast.success).not.toHaveBeenCalled()
    expect(mocks.toast.warning).not.toHaveBeenCalled()
    expect(mocks.toast.error).not.toHaveBeenCalled()
    expect(mocks.get.mock.calls.length).toBe(reads)
    expect(screen.getByRole('button', { name: 'Edit work guide' })).toBeEnabled()
    expect(screen.queryByText(/could not be read back yet/)).toBeNull()
  })

  it('judges a Retry by what it was for: a Profile read back succeeds even while versions still fail', async () => {
    mocks.listVersions.mockRejectedValue(Object.assign(new Error('unavailable'), { status: 503 }))
    mocks.listRuntimeProfiles.mockResolvedValueOnce([profile()]).mockRejectedValueOnce(new Error('offline'))
    mocks.updateRuntimeProfile.mockRejectedValue(Object.assign(new Error('read failed'), { commandSaved: true }))
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Default model' }))
    await userEvent.click(await screen.findByRole('option', { name: 'model-b' }))
    await waitFor(() => expect(mocks.toast.warning).toHaveBeenCalledTimes(1))
    mocks.listRuntimeProfiles.mockResolvedValue([profile({ provider_binding: { state: 'bound', provider_id: 'prov-1', model: 'model-b' } })])
    const alert = screen.getAllByRole('alert').find(node => /could not be read back/.test(node.textContent ?? ''))!
    await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByText(/Runtime profile saved, but it could not be read back/)).toBeNull())
    expect(mocks.toast.error).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Default model' })).toHaveTextContent('model-b')
  })

  it('keeps the model a committed switch wrote on screen across a tab switch while it is not read back', async () => {
    mocks.listRuntimeProfiles.mockResolvedValueOnce([profile()]).mockRejectedValue(new Error('offline'))
    mocks.updateRuntimeProfile.mockRejectedValue(Object.assign(new Error('read failed'), { commandSaved: true }))
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Default model' }))
    await userEvent.click(await screen.findByRole('option', { name: 'model-b' }))
    await waitFor(() => expect(mocks.toast.warning).toHaveBeenCalledTimes(1))
    await userEvent.click(screen.getByRole('tab', { name: 'Advanced settings' }))
    await userEvent.click(screen.getByRole('tab', { name: 'Overview' }))
    expect(await screen.findByRole('button', { name: 'Default model' })).toHaveTextContent('model-b')
    expect(screen.getByRole('button', { name: 'Default model' })).toBeDisabled()
  })

  it('keeps the last Host list when a refresh of it fails', async () => {
    mocks.hostsList.mockResolvedValueOnce({ items: [{ id: 'h-mine', name: 'My laptop', owner_user_id: 'u1', status: 'online', kind: 'remote' }] })
      .mockRejectedValue(new Error('hosts down'))
    mocks.listVersions.mockRejectedValue(Object.assign(new Error('unavailable'), { status: 503 }))
    mocks.listRuntimeProfiles.mockResolvedValue([profile({ execution_host_id: 'h-mine' })])
    renderPage()
    const heading = await screen.findByRole('heading', { level: 1 })
    await waitFor(() => expect(heading).toHaveTextContent('My laptop'))
    await userEvent.click(screen.getByRole('tab', { name: 'Advanced settings' }))
    const banner = screen.getAllByRole('alert').find(node => /Version history could not be loaded/.test(node.textContent ?? ''))!
    await userEvent.click(within(banner).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(mocks.hostsList).toHaveBeenCalledTimes(2))
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('My laptop')
    expect(screen.getByRole('button', { name: 'Reset context' })).toBeInTheDocument()
  })

  it('drops a typed model when the viewer loses the right to switch it, so it does not return with that right', async () => {
    mocks.models.mockResolvedValue({ models: [] })
    const props = { agentId: 'a1', saveProfile: async () => 'saved' as const, onRetry: async () => {}, onOpenRuntime: () => {} }
    const view = render(<AgentDefaultModelCard {...props} editable profiles={[profile()]} />)
    await userEvent.clear(await screen.findByRole('textbox', { name: 'Default model' }))
    await userEvent.type(screen.getByRole('textbox', { name: 'Default model' }), 'typed-draft')
    view.rerender(<AgentDefaultModelCard {...props} editable={false} profiles={[profile()]} />)
    view.rerender(<AgentDefaultModelCard {...props} editable profiles={[profile()]} />)
    expect(await screen.findByRole('textbox', { name: 'Default model' })).toHaveValue('model-a')
  })

  it('clears the page as soon as one read is refused, without waiting for a slow Host list', async () => {
    mocks.hostsList.mockReturnValue(new Promise(() => {}))
    mocks.listVersions.mockRejectedValue(Object.assign(new Error('Forbidden'), { status: 403 }))
    renderPage()
    expect(await screen.findByText('This Agent was not found, or you cannot view it.')).toBeInTheDocument()
    expect(document.body).not.toHaveTextContent('Inbox Helper')
  })

  it('treats a refusal beside a failed detail read as withdrawn access, not as a retryable failure', async () => {
    renderPage()
    expect(await screen.findByRole('heading', { name: /Inbox Helper/ })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Edit work guide' }))
    await userEvent.type(screen.getByRole('textbox', { name: 'Work guide' }), ' Draft.')
    mocks.updateConfig.mockResolvedValue({ ...agent({ current_version_id: 'v2' }), created_version_id: 'v2' })
    // The detail fails first (which alone would end the read); the refusal answers after it.
    mocks.get.mockRejectedValue(Object.assign(new Error('unavailable'), { status: 503 }))
    mocks.listVersions.mockImplementation(() => new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('Forbidden'), { status: 403 })), 10)))
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('This Agent was not found, or you cannot view it.')).toBeInTheDocument()
    expect(document.body).not.toHaveTextContent('Draft.')
    // No "could not load" Retry for an Agent this viewer may no longer read.
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(screen.queryByText(/could not be loaded/)).toBeNull()
    expect(mocks.toast.success).not.toHaveBeenCalled()
  })

  it('clears the page when a committed command’s own read back is refused, even while the page’s own reads still answer', async () => {
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Edit work guide' }))
    await userEvent.type(screen.getByRole('textbox', { name: 'Work guide' }), ' Draft.')
    mocks.updateConfig.mockRejectedValue(Object.assign(new Error('Forbidden'), { status: 403, commandSaved: true }))
    const reads = mocks.get.mock.calls.length
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('This Agent was not found, or you cannot view it.')).toBeInTheDocument()
    expect(document.body).not.toHaveTextContent('Draft.')
    // Withdrawn access is not "saved but not read back", and nothing is read under it.
    expect(mocks.toast.warning).not.toHaveBeenCalled()
    expect(mocks.toast.error).not.toHaveBeenCalled()
    expect(mocks.get.mock.calls.length).toBe(reads)
  })

  it('reports and rereads nothing once the page is left for another route while a save is in flight', async () => {
    let answer: (value: AgentDefinitionWriteOut) => void = () => {}
    let fail: (error: unknown) => void = () => {}
    mocks.updateConfig
      .mockReturnValueOnce(new Promise<AgentDefinitionWriteOut>(resolve => { answer = resolve }))
      .mockReturnValueOnce(new Promise<AgentDefinitionWriteOut>((_, reject) => { fail = reject }))
    const leave = async () => {
      const view = renderPage()
      await userEvent.click(await screen.findByRole('button', { name: 'Edit work guide' }))
      await userEvent.type(screen.getByRole('textbox', { name: 'Work guide' }), ' More.')
      await userEvent.click(screen.getByRole('button', { name: 'Save' }))
      // My Agents (or a chat, or Work history) replaces the detail page.
      view.rerender(<MemoryRouter initialEntries={['/my-agents']}><p>My agents</p></MemoryRouter>)
      expect(screen.getByText('My agents')).toBeInTheDocument()
      return view
    }
    const first = await leave()
    const reads = mocks.get.mock.calls.length
    await act(async () => { answer({ ...agent({ current_version_id: 'v2' }), created_version_id: 'v2' }) })
    first.unmount()
    await leave()
    await act(async () => { fail(Object.assign(new Error('Server error'), { status: 500 })) })
    expect(mocks.toast.success).not.toHaveBeenCalled()
    expect(mocks.toast.warning).not.toHaveBeenCalled()
    expect(mocks.toast.error).not.toHaveBeenCalled()
    // The late success read nothing back for the page that was left.
    expect(mocks.get.mock.calls.length).toBe(reads + 1)
  })

  it('confirms a definition save by the version its own receipt created, not by whatever is current later', async () => {
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Edit work guide' }))
    await userEvent.type(screen.getByRole('textbox', { name: 'Work guide' }), ' More.')
    // Another write moved the Agent to v3 before this command's read back; its own version v2 is not listed yet.
    mocks.updateConfig.mockResolvedValue({ ...agent({ current_version_id: 'v3' }), created_version_id: 'v2' })
    const v3 = { ...VERSION, id: 'v3' } as AgentVersionOut
    mocks.get.mockResolvedValue(agent({ current_version_id: 'v3' }))
    mocks.listVersions.mockResolvedValue([VERSION, v3])
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mocks.toast.warning).toHaveBeenCalledTimes(1))
    expect(mocks.toast.success).not.toHaveBeenCalled()
    // A later read that lists the command's own version confirms it.
    mocks.listVersions.mockResolvedValue([VERSION, { ...VERSION, id: 'v2' } as AgentVersionOut, v3])
    const alert = screen.getAllByRole('alert').find(node => /could not be read back/.test(node.textContent ?? ''))!
    await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByText(/could not be read back/)).toBeNull())
    expect(mocks.toast.error).not.toHaveBeenCalled()
  })

  it('judges a Stop Retry by the detail alone: a version list that still fails is not a failed Retry', async () => {
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Stop' }))
    mocks.update.mockRejectedValue(Object.assign(new Error('read failed'), { commandSaved: true }))
    mocks.get.mockRejectedValueOnce(Object.assign(new Error('unavailable'), { status: 503 }))
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Stop' }))
    await waitFor(() => expect(mocks.toast.warning).toHaveBeenCalledTimes(1))
    mocks.get.mockResolvedValue(agent({ status: 'disabled' }))
    mocks.listVersions.mockRejectedValue(Object.assign(new Error('unavailable'), { status: 503 }))
    const alert = screen.getAllByRole('alert').find(node => /could not be read back/.test(node.textContent ?? ''))!
    const retry = within(alert).getByRole('button', { name: 'Retry' })
    await userEvent.click(retry)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Restore' })).toBeEnabled())
    expect(mocks.toast.error).not.toHaveBeenCalled()
    expect(mocks.update).toHaveBeenCalledTimes(1)
  })

  it('keeps a read-only Retry busy until its read answers, so one click is one read', async () => {
    mocks.listVersions.mockRejectedValue(Object.assign(new Error('unavailable'), { status: 503 }))
    renderPage()
    await userEvent.click(await screen.findByRole('tab', { name: 'Advanced settings' }))
    let answer: (value: AgentOut) => void = () => {}
    mocks.get.mockReturnValueOnce(new Promise<AgentOut>(resolve => { answer = resolve }))
    const banner = screen.getAllByRole('alert').find(node => /Version history could not be loaded/.test(node.textContent ?? ''))!
    const retry = within(banner).getByRole('button', { name: 'Retry' })
    await userEvent.click(retry)
    expect(retry).toBeDisabled()
    const reads = mocks.get.mock.calls.length
    await userEvent.click(retry)
    expect(mocks.get.mock.calls.length).toBe(reads)
    answer(agent())
    await waitFor(() => expect(within(screen.getAllByRole('alert').find(node => /Version history could not be loaded/.test(node.textContent ?? ''))!).getByRole('button', { name: 'Retry' })).toBeEnabled())
  })

  it('withdraws access when an earlier read of this visit is refused while a newer read waits on a slow Host list', async () => {
    mocks.listVersions.mockRejectedValue(Object.assign(new Error('unavailable'), { status: 503 }))
    renderPage()
    await userEvent.click(await screen.findByRole('tab', { name: 'Advanced settings' }))
    // Read A: a Retry whose version list answers late.
    let refuse: (error: unknown) => void = () => {}
    mocks.listVersions.mockReturnValueOnce(new Promise((_, reject) => { refuse = reject }))
    const banner = screen.getAllByRole('alert').find(node => /Version history could not be loaded/.test(node.textContent ?? ''))!
    await userEvent.click(within(banner).getByRole('button', { name: 'Retry' }))
    // Read B takes over (a save's reload) and waits on a Host list that never answers.
    mocks.hostsList.mockReturnValue(new Promise(() => {}))
    mocks.listVersions.mockResolvedValue([VERSION])
    mocks.updateConfig.mockResolvedValue({ ...agent({ current_version_id: 'v2' }), created_version_id: 'v2' })
    await userEvent.click(screen.getByRole('tab', { name: 'Overview' }))
    await userEvent.click(screen.getByRole('button', { name: 'Edit work guide' }))
    await userEvent.type(screen.getByRole('textbox', { name: 'Work guide' }), ' Draft.')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mocks.updateConfig).toHaveBeenCalledTimes(1))
    refuse(Object.assign(new Error('Forbidden'), { status: 403 }))
    expect(await screen.findByText('This Agent was not found, or you cannot view it.')).toBeInTheDocument()
    expect(document.body).not.toHaveTextContent('Inbox Helper')
    expect(mocks.toast.success).not.toHaveBeenCalled()
  })

  it.each(['leaving the page', 'ending the session'])('skips a command read back after %s', async boundary => {
    const actual = await vi.importActual<typeof import('../api/agents')>('../api/agents')
    mocks.updateConfig.mockImplementation(actual.agentsApi.updateConfig)
    const save = async () => {
      const view = renderPage()
      await userEvent.click(await screen.findByRole('button', { name: 'Edit work guide' }))
      await userEvent.type(screen.getByRole('textbox', { name: 'Work guide' }), ' More.')
      let receipt: (value: unknown) => void = () => {}
      mocks.commandReceipt.mockReturnValueOnce(new Promise(resolve => { receipt = resolve }))
      const priorCalls = mocks.commandReceipt.mock.calls.length
      await userEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(mocks.commandReceipt).toHaveBeenCalledTimes(priorCalls + 1))
      return { view, receipt }
    }
    // Staying on the page, the receipt is followed by its read back.
    mocks.transportGet.mockResolvedValue(agent({ current_version_id: 'v2' }))
    const stay = await save()
    stay.receipt({ id: 'a1', agent_id: 'a1', space_id: 's1', created_version_id: 'v2' })
    await waitFor(() => expect(mocks.transportGet).toHaveBeenCalledWith('/agents/a1', { spaceId: 's1' }))
    stay.view.unmount()
    mocks.transportGet.mockClear()
    Object.values(mocks.toast).forEach(mock => mock.mockClear())
    const left = await save()
    if (boundary === 'leaving the page') left.view.rerender(<MemoryRouter initialEntries={['/my-agents']}><p>My agents</p></MemoryRouter>)
    else clearTabResidue()
    await act(async () => left.receipt({ id: 'a1', agent_id: 'a1', space_id: 's1', created_version_id: 'v3' }))
    expect(mocks.transportGet).not.toHaveBeenCalled()
    expect(mocks.toast.success).not.toHaveBeenCalled()
    expect(mocks.toast.warning).not.toHaveBeenCalled()
    expect(mocks.toast.error).not.toHaveBeenCalled()
  })
})

/** A 409 whose `expected` basis moved, as the operation core sends it. */
function basisChanged(message: string) {
  return Object.assign(new Error(message), { status: 409, code: 'operation_conflict', payload: { error: { code: 'operation_conflict', message, metadata: { code: 'agent_write_basis_changed' } } } })
}
