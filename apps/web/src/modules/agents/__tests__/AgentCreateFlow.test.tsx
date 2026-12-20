import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import AgentFormPage from '../AgentFormPage'
import { ApiRequestError } from '../../../api/transport'

// Creating an Agent with its model source: what is sent, where it goes, and
// what a lost or refused answer leaves behind.

const api = vi.hoisted(() => ({
  create: vi.fn(), createFromRole: vi.fn(), preset: vi.fn(), check: vi.fn(), start: vi.fn(), get: vi.fn(), stop: vi.fn(),
  usable: vi.fn(), models: vi.fn(), targets: vi.fn(),
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() } }))
vi.mock('../../../api/client', async importOriginal => ({
  ...await importOriginal<typeof import('../../../api/client')>(),
  agentRolesApi: {
    list: async () => [{ id: 'reader', key: 'reader', name: 'Reader', description: null, source_plugin_id: null }],
    get: async () => ({ id: 'reader', key: 'reader', name: 'Reader', description: null, current_version_id: null }),
    getVersion: async () => ({}), createAgent: api.createFromRole,
  },
  agentsApi: { create: api.create, getSpaceRuntimeDefaultTarget: api.preset, checkRuntimeTrial: api.check, startRuntimeTrial: api.start, getRuntimeTrial: api.get, stopRuntimeTrial: api.stop },
  projectsApi: { list: async () => ({ items: [{ id: 'project-1', name: 'Plan' }, { id: 'project-2', name: 'Other' }], total: 2, limit: 100, offset: 0 }) },
  providersApi: { usable: api.usable, models: api.models, vendors: async () => [{ id: 'minimax', protocol: 'openai_completions' }], presets: async () => [] },
  hostsApi: {
    executionTargets: api.targets, serverRuntimeProvisioning: async () => { throw new Error('none') },
    listRuntimeDefinitions: async () => ({ items: [
      { runtime_key: 'opencode', display_name: 'OpenCode', remote_eligible: true, supports_model_provider: true, provider_api: 'vendor' },
      { runtime_key: 'codex_cli', display_name: 'Codex CLI', remote_eligible: true, supports_model_provider: true, provider_api: 'openai_compatible' },
      { runtime_key: 'antigravity', display_name: 'Antigravity', remote_eligible: true, supports_model_provider: false, provider_api: null },
    ] }),
  },
}))
vi.mock('../../../api/systemResources', () => ({ listSystemResourceOptions: async () => ({ skills: [], data_packs: [] }) }))
vi.mock('../../../contexts/AuthContext', () => ({ useIsInstanceAdmin: () => false }))
const space = vi.hoisted(() => ({ active: 'team' }))
vi.mock('../../../contexts/SpaceContext', () => ({
  useSpace: () => ({
    activeSpaceId: space.active, preferredSpaceId: space.active, personalSpaceId: 'mine', spacesLoading: false, spacesError: null,
    spaces: [{ id: 'team', name: 'Team', role: 'member' }, { id: 'mine', name: 'Mine', role: 'owner' }],
  }),
}))

const service = (id: string, name: string) => ({
  id, name, provider_type: 'minimax', base_url: 'x', deployment: 'cloud', openai_compatible_base_url: 'x', claude_compatible_base_url: 'x',
  default_model: 'M2', available_models: ['M2', 'M1'], enabled: true, grant_enabled: true, manageable: true,
})
const SERVER = { host_id: 'server', host_name: 'server', host_kind: 'server', host_online: true, managed_workspace_available: true, locations: [],
  runtimes: [{ runtime_key: 'opencode', display_name: 'OpenCode', installations: [{ id: 'managed:2.0.1', version: '2.0.1', logged_in: null, login_unshareable: true, native_model_count: 1 }] }] }
const LAPTOP = { host_id: 'laptop', host_name: 'Laptop', host_kind: 'remote', host_online: true, managed_workspace_available: true, locations: [],
  runtimes: [
    { runtime_key: 'codex_cli', display_name: 'Codex CLI', installations: [{ id: 'own', version: '1.0', logged_in: true }] },
    { runtime_key: 'antigravity', display_name: 'Antigravity', installations: [{ id: 'own', version: '1.0', logged_in: false }] },
  ] }
const CHECK = { fingerprint: 'f1', ready: true, items: [{ stage: 'host', status: 'ok', reason: null }], cost: 'service_key', native_models: [],
  source: { host_id: 'server', host_name: 'server', host_kind: 'server', runtime_key: 'opencode', runtime_name: 'OpenCode', runtime_version: '2.0.1', service_name: 'MiniMax', service_owned: true, model: 'M2' } }

let go: ReturnType<typeof useNavigate>
function Where() {
  const location = useLocation()
  go = useNavigate()
  return <span data-testid="where" hidden>{location.pathname + location.search}</span>
}
function open(search = '') {
  return render(
    <MemoryRouter initialEntries={[`/spaces/team/agents/new${search}`]}>
      <Where />
      <Routes>
        <Route path="/spaces/:spaceId/agents/new" element={<AgentFormPage />} />
        <Route path="/spaces/:spaceId/agents/roles/:roleId/use" element={<AgentFormPage />} />
        <Route path="*" element={<p>elsewhere</p>} />
      </Routes>
    </MemoryRouter>,
  )
}
const where = () => screen.getByTestId('where').textContent
const named = (name = 'Writer') => fireEvent.change(screen.getByLabelText('Name'), { target: { value: name } })
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
async function pick(label: string, option: string | RegExp) {
  const control = await screen.findByRole('button', { name: label })
  await waitFor(() => expect(control).toBeEnabled())
  fireEvent.click(control)
  fireEvent.click(await screen.findByRole('option', { name: option }))
}
async function chooseOwn() {
  await screen.findByText(/^On server with OpenCode/)
  fireEvent.click(screen.getByRole('radio', { name: /^Choose for this Agent/ }))
  await screen.findByTestId('model-source')
}
/** What the server says the default is bound to right now. */
const target = (patch: object = {}) => ({ state: 'ready', runtime_key: 'opencode', execution_host_id: 'server', runtime_installation: 'managed:2.0.1', model_provider_id: null, model_name: null, ...patch })
const MINE = { model_provider_id: 'mini', model_name: 'M2' }
/** The default has been read: before that nothing is created with it. */
const defaultRead = () => screen.findByText(/^On server with OpenCode/)
const refused = (status: number, code = 'refused') => new ApiRequestError('Not allowed.', status, code)

beforeEach(() => {
  vi.resetAllMocks()
  space.active = 'team'
  api.preset.mockImplementation(async ({ spaceId }) => spaceId === 'mine'
    ? target(MINE) : target())
  api.usable.mockImplementation(async (options = {}) => options.spaceId === 'mine' ? [service('mini', 'MiniMax')] : [service('shared', 'Shared')])
  api.models.mockResolvedValue({ models: ['M2', 'M1'], source: 'live' })
  api.targets.mockResolvedValue({ targets: [SERVER, LAPTOP] })
  api.check.mockResolvedValue(CHECK)
  api.create.mockResolvedValue({ id: 'agent-1', space_id: 'mine' })
  api.createFromRole.mockResolvedValue({ id: 'agent-2', space_id: 'mine' })
})

describe('the source an Agent is created with', () => {
  it('shows the default of the Space the Agent is placed in, not of the one on screen, and creates with it', async () => {
    open()
    expect(screen.getByTestId('new-agent-placement')).toHaveTextContent('Created in your Personal Space, "Mine"')
    expect(await screen.findByText('On server with OpenCode: MiniMax · M2.')).toBeInTheDocument()
    expect(api.preset).toHaveBeenCalledWith({ spaceId: 'mine' })
    expect(api.preset).not.toHaveBeenCalledWith({ spaceId: 'team' })
    // The default is tried as it would run, without an Agent.
    await waitFor(() => expect(api.check).toHaveBeenCalledWith({ spaceId: 'mine', projectId: null }, {
      execution_host_id: 'server', runtime_key: 'opencode', runtime_installation: 'managed:2.0.1', model_provider_id: 'mini', model: 'M2',
    }, expect.anything()))
    named()
    press('Create and start chatting')
    await waitFor(() => expect(where()).toBe('/spaces/mine/agents/agent-1/chat'))
    expect(api.create).toHaveBeenCalledTimes(1)
    // It names the default that was shown and could be tried, so the server can refuse another one.
    expect(api.create.mock.calls[0]![0]).not.toHaveProperty('runtime')
    const { state: _state, ...shown } = target(MINE)
    expect(api.create.mock.calls[0]![0].expected_default_runtime).toEqual(shown)
  })

  it.each([
    ['preparing', /installing or upgrading OpenCode on server/],
    ['failed', /Installing OpenCode on server failed/],
    ['not_installed', /OpenCode is not installed on server/],
  ])('neither tries nor creates with a default that is %s, though the Host still reports an older copy', async (state, said) => {
    api.preset.mockResolvedValue(target({ ...MINE, state, runtime_installation: null }))
    open()
    expect(await screen.findByText(said)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Send the trial message' })).not.toBeInTheDocument()
    expect(api.check).not.toHaveBeenCalled()
    named()
    press('Create and start chatting')
    expect(await screen.findByRole('alert')).toHaveTextContent(said)
    expect(api.create).not.toHaveBeenCalled()
    // The way on that is offered: a source of its own, which names exactly one installed copy.
    fireEvent.click(screen.getByRole('radio', { name: /^Choose for this Agent/ }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Model' })).toHaveTextContent('M2'))
    press('Create agent')
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1))
    expect(api.create.mock.calls[0]![0]).toMatchObject({ runtime: { runtime_installation: 'managed:2.0.1' } })
    expect(api.create.mock.calls[0]![0]).not.toHaveProperty('expected_default_runtime')
  })

  it('notices by itself that the default became ready, and then tries and creates with that copy', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      api.preset.mockResolvedValue(target({ ...MINE, state: 'preparing', runtime_installation: null }))
      open()
      await screen.findByText(/installing or upgrading OpenCode/)
      api.preset.mockResolvedValue(target({ ...MINE, runtime_installation: 'managed:2.1.0' }))
      api.targets.mockResolvedValue({ targets: [{ ...SERVER, runtimes: [{ ...SERVER.runtimes[0]!, installations: [{ ...SERVER.runtimes[0]!.installations[0]!, id: 'managed:2.1.0', version: '2.1.0' }] }] }] })
      await act(() => vi.advanceTimersByTimeAsync(5000))
      await waitFor(() => expect(api.check).toHaveBeenCalledWith({ spaceId: 'mine', projectId: null }, expect.objectContaining({ runtime_installation: 'managed:2.1.0', model: 'M2' }), expect.anything()))
      named()
      press('Create agent')
      await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1))
      expect(api.create.mock.calls[0]![0].expected_default_runtime.runtime_installation).toBe('managed:2.1.0')
    } finally { vi.useRealTimers() }
  })

  it('shows the new default when it changed before the press arrived, and creates only on another press', async () => {
    open()
    await screen.findByText('On server with OpenCode: MiniMax · M2.')
    named('Kept')
    api.create.mockRejectedValueOnce(refused(409, 'space_runtime_default_changed'))
    api.preset.mockResolvedValue(target({ ...MINE, model_name: 'M1' }))
    press('Create agent')
    expect(await screen.findByText(/The default changed while this page was open, so no Agent was created/)).toBeInTheDocument()
    expect(await screen.findByText('On server with OpenCode: MiniMax · M1.')).toBeInTheDocument()
    expect(screen.getByLabelText('Name')).toHaveValue('Kept')
    expect(api.create).toHaveBeenCalledTimes(1)
    press('Create agent')
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(2))
    expect(api.create.mock.calls[1]![0].expected_default_runtime.model_name).toBe('M1')
  })

  it('says why when an upgrade began after the default was read', async () => {
    open()
    await screen.findByText('On server with OpenCode: MiniMax · M2.')
    named()
    api.create.mockRejectedValueOnce(refused(409, 'space_runtime_default_not_ready'))
    api.preset.mockResolvedValue(target({ ...MINE, state: 'preparing', runtime_installation: null }))
    press('Create agent')
    expect(await screen.findByText(/is being installed or upgraded, so no Agent was created/)).toBeInTheDocument()
    expect(await screen.findByText(/installing or upgrading OpenCode on server/)).toBeInTheDocument()
  })

  it('starts a choice of its own from the default and sends exactly what was chosen and tried', async () => {
    open()
    await chooseOwn()
    await pick('Model', 'M1')
    await waitFor(() => expect(api.check).toHaveBeenLastCalledWith({ spaceId: 'mine', projectId: null }, expect.objectContaining({ model_provider_id: 'mini', model: 'M1' }), expect.anything()))
    named()
    press('Create agent')
    await waitFor(() => expect(where()).toBe('/spaces/mine/agents/agent-1'))
    expect(api.create.mock.calls[0]![0].runtime).toEqual({
      runtime_key: 'opencode', execution_host_id: 'server', runtime_installation: 'managed:2.0.1', model_provider_id: 'mini', model_name: 'M1',
    })
  })

  it('brings the copy signed in on the Host page, with its own account', async () => {
    open('?host=laptop&runtime=codex_cli&installation=own')
    expect(await screen.findByText('Set to the copy you chose on Laptop.')).toBeInTheDocument()
    expect(screen.getByText('Codex CLI 1.0 on Laptop')).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Model source' })).toHaveTextContent('signed in')
    named()
    press('Create agent')
    await waitFor(() => expect(api.create).toHaveBeenCalled())
    expect(api.create.mock.calls[0]![0].runtime).toEqual({
      runtime_key: 'codex_cli', execution_host_id: 'laptop', runtime_installation: 'own', model_provider_id: null, model_name: null,
    })
  })

  it('takes back a service the new Space does not have instead of sending it there or falling to an account', async () => {
    api.create.mockResolvedValue({ id: 'agent-1', space_id: 'team' })
    open()
    await chooseOwn()
    await pick('Project (optional)', 'Plan')
    expect(screen.getByTestId('new-agent-placement')).toHaveTextContent('Created in "Team"')
    expect(await screen.findByText(/does not have the service you chose/)).toBeInTheDocument()
    named()
    press('Create agent')
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose a model service and a model first')
    expect(api.create).not.toHaveBeenCalled()

    await pick('Model source', /^Shared/)
    expect(api.models).toHaveBeenLastCalledWith('shared', true, { spaceId: 'team' })
    await waitFor(() => expect(api.check).toHaveBeenLastCalledWith({ spaceId: 'team', projectId: 'project-1' }, expect.objectContaining({ model_provider_id: 'shared' }), expect.anything()))
    // A Project's Agent is talked to in that Project, whose Space it is in.
    press('Create and start chatting')
    await waitFor(() => expect(where()).toBe('/spaces/team/projects/project-1/agents/agent-1/chat'))
    expect(api.create.mock.calls[0]![0]).toMatchObject({ project_id: 'project-1', runtime: { model_provider_id: 'shared', model_name: 'M2' } })
  })

  it('does not create from a default that needs repair, but does from another choice', async () => {
    api.preset.mockResolvedValue(target({ model_provider_id: 'gone', model_name: 'M2', state: 'needs_repair' }))
    open()
    expect(await screen.findByText(/names a service that can no longer be used/)).toBeInTheDocument()
    named()
    press('Create agent')
    expect(await screen.findByRole('alert')).toHaveTextContent('can no longer be used')
    expect(api.create).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('radio', { name: /^Choose for this Agent/ }))
    await pick('Model source', /^MiniMax/)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Model' })).toHaveTextContent('M2'))
    press('Create agent')
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1))
  })

  it('keeps the source, the Project and the way back when a Role is chosen', async () => {
    api.createFromRole.mockResolvedValue({ id: 'agent-2', space_id: 'team' })
    open(`?${new URLSearchParams({ project: 'project-1', return_to: '/projects/project-1/agents' })}`)
    await chooseOwn()
    await pick('Model source', /^Shared/)
    fireEvent.click(await screen.findByRole('button', { name: /^Reader/ }))
    expect(await screen.findByRole('heading', { name: 'New agent: Reader' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: /^Choose for this Agent/ })).toBeChecked()
    // It goes back to the Project, so it does not offer a conversation from here.
    expect(screen.queryByRole('button', { name: 'Create and start chatting' })).not.toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Model' })).toHaveTextContent('M2'))
    press('Create agent')
    await waitFor(() => expect(where()).toBe('/spaces/team/projects/project-1/agents?created_agent=agent-2'))
    expect(api.createFromRole).toHaveBeenCalledWith('reader', expect.objectContaining({ project_id: 'project-1', runtime: expect.objectContaining({ model_provider_id: 'shared' }) }), expect.any(String), { spaceId: 'team' })
  })

  describe('the way back', () => {
    const BACK = `?${new URLSearchParams({ project: 'project-1', return_to: '/projects/project-1/rooms?room=r-1&view=members' })}`

    it('goes to the Room it was opened from with the Project it was opened with', async () => {
      api.create.mockResolvedValue({ id: 'agent-1', space_id: 'team' })
      open(BACK)
      await defaultRead()
      named()
      press('Create agent')
      await waitFor(() => expect(where()).toBe('/spaces/team/projects/project-1/rooms?room=r-1&view=members&created_agent=agent-1'))
    })

    it.each([
      ['no Project', 'No Project — personal Agent', '/spaces/mine/agents/agent-1/chat', 'mine'],
      ['another Project', 'Other', '/spaces/team/projects/project-2/agents/agent-1/chat', 'team'],
    ])('is not taken for an Agent that now has %s, which is talked to instead', async (_name, option, destination, spaceId) => {
      api.create.mockResolvedValue({ id: 'agent-1', space_id: spaceId })
      open(BACK)
      await defaultRead()
      expect(screen.queryByRole('button', { name: 'Create and start chatting' })).not.toBeInTheDocument()
      await pick('Project (optional)', option)
      await defaultRead()
      // Giving up still leads back to where this was opened.
      expect(screen.getByRole('link', { name: 'Cancel' })).toHaveAttribute('href', '/spaces/team/projects/project-1/rooms?room=r-1&view=members')
      named()
      press('Create and start chatting')
      await waitFor(() => expect(where()).toBe(destination))
    })

    it('comes back with the Project when it is chosen again', async () => {
      api.create.mockResolvedValue({ id: 'agent-1', space_id: 'team' })
      open(BACK)
      await pick('Project (optional)', 'Other')
      await pick('Project (optional)', 'Plan')
      await defaultRead()
      named()
      press('Create agent')
      await waitFor(() => expect(where()).toContain('/projects/project-1/rooms'))
    })

    it('is not taken once its Space was left, by creating or by cancelling', async () => {
      open(BACK)
      await defaultRead()
      space.active = 'mine'
      act(() => { go(`/spaces/mine/agents/new${BACK}`) })
      await screen.findByText(/Created in your Personal Space/)
      await defaultRead()
      expect(screen.getByRole('link', { name: 'Cancel' })).toHaveAttribute('href', '/my-agents')
      named()
      press('Create agent')
      await waitFor(() => expect(where()).toBe('/spaces/mine/agents/agent-1'))
    })

    it('follows what was sent, not the Space on screen, when a lost answer is asked for again', async () => {
      api.create.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValue({ id: 'agent-1', space_id: 'team' })
      open(BACK)
      await defaultRead()
      named()
      press('Create agent')
      await screen.findByRole('button', { name: 'Ask again' })
      space.active = 'mine'
      act(() => { go(`/spaces/mine/agents/new${BACK}`) })
      press('Ask again')
      await waitFor(() => expect(where()).toBe('/spaces/team/projects/project-1/rooms?room=r-1&view=members&created_agent=agent-1'))
      // The key belongs to the Space it was first sent in: the same command is asked there, not where the person is now.
      expect(api.create.mock.calls[1]).toEqual(api.create.mock.calls[0])
      expect(api.create.mock.calls[1]![2]).toEqual({ spaceId: 'team' })
    })

    it('does not lead a lost answer for a personal Agent into the Project it was opened from', async () => {
      api.create.mockRejectedValueOnce(new TypeError('Failed to fetch'))
      open(BACK)
      await pick('Project (optional)', 'No Project — personal Agent')
      await defaultRead()
      named()
      press('Create agent')
      fireEvent.click(await screen.findByRole('button', { name: 'Ask again' }))
      await waitFor(() => expect(where()).toBe('/spaces/mine/agents/agent-1'))
    })
  })

  it('stops a trial that still runs when the Agent moves to another Space, where it was started', async () => {
    api.start.mockResolvedValue({ id: 't', state: 'running', fingerprint: 'f1' })
    api.get.mockResolvedValue({ id: 't', state: 'running', fingerprint: 'f1' })
    open('?project=project-1')
    const trial = await screen.findByRole('button', { name: 'Send the trial message' })
    await waitFor(() => expect(trial).toBeEnabled())
    fireEvent.click(trial)
    await screen.findByText('Waiting for the model to answer…')
    await pick('Project (optional)', 'Other')
    expect(api.stop).not.toHaveBeenCalled()
    await pick('Project (optional)', 'No Project — personal Agent')
    await waitFor(() => expect(api.stop).toHaveBeenCalledExactlyOnceWith({ spaceId: 'team', projectId: 'project-1' }, 't', { holder: api.start.mock.calls[0]![3] }))
    expect(screen.queryByText('Waiting for the model to answer…')).not.toBeInTheDocument()
  })

  it('names no Project of a Space that was left', async () => {
    open('?project=project-1')
    expect(screen.getByTestId('new-agent-placement')).toHaveTextContent('Created in "Team"')
    space.active = 'mine'
    act(() => { go('/spaces/mine/agents/new?project=project-1') })
    expect(await screen.findByText(/Created in your Personal Space/)).toBeInTheDocument()
  })
})

describe('creating once and losing nothing', () => {
  it('creates on a press only: not on Enter, a trial or any other control, and not twice', async () => {
    let answer!: (value: unknown) => void
    api.create.mockReturnValue(new Promise(resolve => { answer = resolve }))
    api.start.mockResolvedValue({ id: 't', state: 'running', fingerprint: 'f1' })
    api.get.mockReturnValue(new Promise(() => {}))
    open()
    named()
    const form = screen.getByLabelText('Name').closest('form')!
    fireEvent.submit(form)
    const trial = await screen.findByRole('button', { name: 'Send the trial message' })
    await waitFor(() => expect(trial).toBeEnabled())
    fireEvent.click(trial)
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await screen.findByText('Waiting for the model to answer…')
    expect(api.start).toHaveBeenCalledTimes(1)
    expect(api.create).not.toHaveBeenCalled()
    // Nothing inside may submit by itself.
    for (const button of within(form).getAllByRole('button')) expect(button).toHaveAttribute('type', 'button')

    press('Create agent')
    press('Create and start chatting')
    expect(screen.getByLabelText('Name')).toBeDisabled()
    expect(api.create).toHaveBeenCalledTimes(1)
    await act(async () => answer({ id: 'agent-1', space_id: 'mine' }))
    expect(where()).toBe('/spaces/mine/agents/agent-1')
  })

  it('creates nothing on a default not read yet, and stops saying so once it is', async () => {
    let answer!: (value: unknown) => void
    api.preset.mockReturnValue(new Promise(resolve => { answer = resolve }))
    open()
    named()
    press('Create agent')
    expect(await screen.findByRole('alert')).toHaveTextContent('Reading the default')
    await act(async () => answer(target(MINE)))
    await defaultRead()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(api.create).not.toHaveBeenCalled()
    press('Create agent')
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1))
  })

  it('asks for a name before anything is sent', async () => {
    open()
    press('Create agent')
    expect(api.create).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Name')).toBeInvalid()
  })

  it('keeps the draft after a refusal and sends the next press as a new command', async () => {
    api.create.mockRejectedValueOnce(refused(422))
    open()
    await defaultRead()
    named('Kept')
    press('Create agent')
    expect(await screen.findByRole('alert')).toHaveTextContent('The Agent was not created: Not allowed. Nothing you entered was lost.')
    expect(screen.getByLabelText('Name')).toHaveValue('Kept')
    expect(screen.getByLabelText('Name')).toBeEnabled()
    press('Create agent')
    await waitFor(() => expect(where()).toBe('/spaces/mine/agents/agent-1'))
    expect(api.create.mock.calls[1]![1]).not.toBe(api.create.mock.calls[0]![1])
  })

  it.each([
    ['a broken connection', new TypeError('Failed to fetch')],
    ['a failed server', refused(502)],
    ['an attempt still running', refused(409, 'idempotency_in_progress')],
  ])('locks the form after %s and settles it with the very same command', async (_name, error) => {
    api.create.mockRejectedValueOnce(error).mockRejectedValueOnce(error)
    open()
    await defaultRead()
    named('Once')
    press('Create and start chatting')
    expect(await screen.findByText(/it is not known whether the Agent was created/)).toBeInTheDocument()
    expect(screen.getByLabelText('Name')).toBeDisabled()
    expect(screen.getByLabelText('Name')).toHaveValue('Once')
    expect(screen.queryByRole('button', { name: 'Create agent' })).not.toBeInTheDocument()
    press('Ask again')
    expect(await screen.findByRole('button', { name: 'Ask again' })).toBeInTheDocument()
    press('Ask again')
    await waitFor(() => expect(where()).toBe('/spaces/mine/agents/agent-1/chat'))
    expect(api.create).toHaveBeenCalledTimes(3)
    expect(new Set(api.create.mock.calls.map(([body, key]) => JSON.stringify([body, key]))).size).toBe(1)
  })

  it('goes to the Agent its receipt names when only reading it back failed', async () => {
    api.create.mockRejectedValue(Object.assign(refused(500), { commandSaved: true, receipt: { agent_id: 'agent-9', space_id: 'mine' } }))
    open()
    await defaultRead()
    named()
    press('Create and start chatting')
    await waitFor(() => expect(where()).toBe('/spaces/mine/agents/agent-9/chat'))
    expect(api.create).toHaveBeenCalledTimes(1)
  })
})
