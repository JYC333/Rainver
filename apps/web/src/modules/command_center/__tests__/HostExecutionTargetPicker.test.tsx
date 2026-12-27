import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import React from 'react'
import { renderToString } from 'react-dom/server'
import HostExecutionTargetPicker, { type HostExecutionSelection } from '../HostExecutionTargetPicker'

const mockedApi = vi.hoisted(() => ({
  executionTargets: vi.fn(),
  listRuntimeDefinitions: vi.fn(),
  installRuntime: vi.fn(),
  loginStream: vi.fn(),
  loginInput: vi.fn(),
  serverRuntimeProvisioning: vi.fn(),
}))

vi.mock('../LoginTerminalView', () => import('../../../test/loginTerminalStandIn'))

vi.mock('../../../api/client', () => ({
  hostsApi: {
    executionTargets: mockedApi.executionTargets,
    listRuntimeDefinitions: mockedApi.listRuntimeDefinitions,
    installRuntime: mockedApi.installRuntime,
    loginStream: mockedApi.loginStream,
    loginInput: mockedApi.loginInput,
    serverRuntimeProvisioning: mockedApi.serverRuntimeProvisioning,
  },
}))

const viewer = vi.hoisted(() => ({ admin: true }))
vi.mock('../../../contexts/AuthContext', () => ({ useIsInstanceAdmin: () => viewer.admin }))
vi.mock('../../../core/spaceNav', () => ({
  SpaceLink: ({ to, children, ...rest }: { to: string; children: React.ReactNode }) => <a href={to} {...rest}>{children}</a>,
}))

function Harness({ initialValue = null, optionalDefaultFolder = false }: { initialValue?: HostExecutionSelection | null; optionalDefaultFolder?: boolean }) {
  const [value, setValue] = React.useState<HostExecutionSelection | null>(initialValue)
  return <HostExecutionTargetPicker projectId="project-1" value={value} onChange={setValue} optionalDefaultFolder={optionalDefaultFolder} />
}

function provisioning(overrides: Record<string, unknown> = {}) {
  return {
    host_id: 'server-host',
    runtime_key: 'opencode',
    installation: {
      state: 'ready', desired_version: '1.0.0', installed_version: '1.0.0',
      active_version: '1.0.0', error: null, attempts: 0, ...overrides,
    },
    native_account: { installation_id: 'managed:1.0.0', logged_in: true, accounts: null },
  }
}

const SERVER_TARGET = {
  host_id: 'server-host', host_name: 'Server Runtime', host_kind: 'server', host_online: true,
  managed_workspace_available: true, locations: [],
  runtimes: [{ runtime_key: 'opencode', display_name: 'OpenCode', installations: [{ id: 'managed:1.0.0', version: '1.0.0', logged_in: true }] }],
}

type Targets = { targets: Array<{ runtimes: Array<{ installations: object[] }> }> }

/** The same targets once every copy on them is signed in. */
function signedInTargets({ targets }: Targets): Targets {
  return { targets: targets.map(target => ({ ...target, runtimes: target.runtimes.map(runtime => ({ ...runtime, installations: runtime.installations.map(copy => ({ ...copy, logged_in: true })) })) })) }
}

/** The Host list is closed until its targets are read. */
async function openHosts(): Promise<void> {
  await waitFor(() => expect(screen.getByLabelText('Execution host')).toBeEnabled())
  fireEvent.click(screen.getByLabelText('Execution host'))
}

function renderServerPicker(backendMode: 'runtime_native' | 'model_provider' = 'model_provider') {
  return render(<HostExecutionTargetPicker
    projectId={null}
    backendMode={backendMode}
    value={{ host_id: 'server-host', workspace_location_id: null, workspace_mode: 'managed', runtime_key: 'opencode', installation: 'managed:1.0.0' }}
    onChange={() => undefined}
  />)
}

describe('HostExecutionTargetPicker', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mockedApi.executionTargets.mockResolvedValue({
      targets: [{
        host_id: 'host-1',
        host_name: 'Workstation',
        host_kind: 'remote',
        host_online: true,
        locations: [{
          id: 'location-1',
          project_folder_id: 'folder-1',
          folder_name: 'Financial System',
          display_path: '/workspace/financial-system',
          execution_ready: true,
        }],
        runtimes: [{
          runtime_key: 'claude_code',
          display_name: 'Claude Code',
          installations: [{ id: 'own', version: '1.0.0', logged_in: false }],
        }],
        managed_workspace_available: true,
      }],
    })
    mockedApi.listRuntimeDefinitions.mockResolvedValue({ items: [{
      runtime_key: 'claude_code',
      display_name: 'Claude Code',
      command: 'claude',
      capability_probe: 'claude',
      remote_eligible: true,
      supports_runtime_native: true,
      supports_model_provider: false,
    }] })
    mockedApi.loginStream.mockImplementation(async function* () {
      yield { type: 'hint', text: 'Sign in in the terminal.' }
    })
    mockedApi.serverRuntimeProvisioning.mockResolvedValue(provisioning())
  })

  it('hides the Location select entirely in managed mode', async () => {
    mockedApi.executionTargets.mockResolvedValueOnce({
      targets: [{
        host_id: 'host-1', host_name: 'Workstation', host_kind: 'remote', host_online: true,
        managed_workspace_available: true, locations: [],
        runtimes: [{ runtime_key: 'claude_code', display_name: 'Claude Code', installations: [{ id: 'own', version: '1.0.0', logged_in: true }] }],
      }],
    })
    mockedApi.listRuntimeDefinitions.mockResolvedValueOnce({ items: [] })
    render(<HostExecutionTargetPicker projectId="" value={null} onChange={() => undefined} />)
    await openHosts()
    fireEvent.click(screen.getByRole('option', { name: 'Workstation · online' }))
    expect(await screen.findByLabelText('Workspace mode')).toHaveTextContent('Managed workspace on this host')
    expect(screen.queryByLabelText('Execution Location')).not.toBeInTheDocument()
  })

  it('says why no host is offered: no Project yet, or no directory registered for it', async () => {
    const { rerender } = render(<HostExecutionTargetPicker projectId="" value={null} onChange={() => undefined} />)
    expect(screen.getByText(/Space-level managed workspace/)).toBeInTheDocument()
    expect(mockedApi.executionTargets).toHaveBeenCalledWith(null)

    mockedApi.executionTargets.mockResolvedValueOnce({ targets: [] })
    mockedApi.listRuntimeDefinitions.mockResolvedValueOnce({ items: [] })
    rerender(<HostExecutionTargetPicker projectId="project-2" value={null} onChange={() => undefined} />)
    expect(await screen.findByText(/has a directory registered for this Project/)).toBeInTheDocument()
  })

  it('selects a Project Location and exposes the host copy login flow', async () => {
    render(<Harness />)

    await openHosts()
    fireEvent.click(screen.getByRole('option', { name: 'Workstation · online' }))

    await waitFor(() => expect(screen.getByLabelText('Execution Location')).toHaveTextContent('Financial System'))
    expect(screen.getByText('Account not signed in')).toBeInTheDocument()
    expect(screen.getByText(/Models reported by ACP may still work without an account/)).toBeInTheDocument()
    // Signing in happens where this host's real login methods are offered;
    // the picker starts no login of its own.
    // To the selected Host, at its Runtimes, where its sign-in lives.
    expect(screen.getByRole('link', { name: /Sign in from Command Center/ })).toHaveAttribute('href', expect.stringMatching(/^\/command-center\?host=[^&]+&section=runtime$/))
    expect(screen.queryByRole('button', { name: 'Login' })).not.toBeInTheDocument()
    expect(mockedApi.loginStream).not.toHaveBeenCalled()
  })

  it('sends a person to sign in without leaving the draft, and reads the copy again when they come back', async () => {
    render(<Harness />)
    await openHosts()
    fireEvent.click(screen.getByRole('option', { name: 'Workstation · online' }))
    const link = await screen.findByRole('link', { name: /Sign in from Command Center \(opens in a new tab\)/ })
    expect(link).toHaveAttribute('target', '_blank')
    mockedApi.executionTargets.mockResolvedValueOnce(signedInTargets(await mockedApi.executionTargets.mock.results.at(-1)!.value))
    fireEvent.focus(window)
    await waitFor(() => expect(screen.queryByText('Account not signed in')).toBeNull())
    expect(screen.getByLabelText('Execution host')).toHaveTextContent('Workstation · online')
    expect(screen.getByLabelText('Execution Location')).toHaveTextContent('Financial System')
    // Nothing left to fix: coming back again asks nothing, from the moment the note is gone.
    const reads = mockedApi.executionTargets.mock.calls.length
    fireEvent.focus(window)
    expect(mockedApi.executionTargets.mock.calls).toHaveLength(reads)
  })

  it('stops asking in the same commit that takes the note away', async () => {
    render(<Harness optionalDefaultFolder />)
    await openHosts()
    fireEvent.click(screen.getByRole('option', { name: 'Workstation · online' }))
    expect(await screen.findByText('Account not signed in')).toBeInTheDocument()
    const signedIn = signedInTargets(await mockedApi.executionTargets.mock.results.at(-1)!.value)
    let answer!: (value: unknown) => void
    mockedApi.executionTargets.mockReturnValueOnce(new Promise(resolve => { answer = resolve }))
    fireEvent.focus(window)
    const reads = mockedApi.executionTargets.mock.calls.length
    // A focus event in the very task the DOM changed in, before React runs any later effect.
    await new Promise<void>(resolve => {
      const observer = new MutationObserver(() => {
        if (screen.queryByText('Account not signed in')) return
        observer.disconnect()
        window.dispatchEvent(new Event('focus'))
        resolve()
      })
      observer.observe(document.body, { childList: true, subtree: true })
      answer(signedIn)
    })
    expect(mockedApi.executionTargets.mock.calls).toHaveLength(reads)
  })

  it('never lets an earlier return overwrite what a later one read', async () => {
    render(<Harness optionalDefaultFolder />)
    await openHosts()
    fireEvent.click(screen.getByRole('option', { name: 'Workstation · online' }))
    expect(await screen.findByText('Account not signed in')).toBeInTheDocument()
    const before = await mockedApi.executionTargets.mock.results.at(-1)!.value as Targets
    const answers: Array<(value: unknown) => void> = []
    mockedApi.executionTargets.mockImplementation(() => new Promise(resolve => { answers.push(resolve) }))
    fireEvent.focus(window)
    fireEvent.focus(window)
    expect(answers).toHaveLength(2)
    // Still signed out, so both reads are current: only their order tells which is newer.
    await act(async () => { answers[1]!({ targets: before.targets.map(target => ({ ...target, host_online: false })) }) })
    expect(screen.getByLabelText('Execution host')).toHaveTextContent('Workstation · offline')
    await act(async () => { answers[0]!(before) })
    expect(screen.getByLabelText('Execution host')).toHaveTextContent('Workstation · offline')
  })

  it("drops a read sent for the Project it no longer shows, and keeps loading the new one's", async () => {
    const answers: Array<(value: unknown) => void> = []
    mockedApi.executionTargets.mockImplementation(() => new Promise(resolve => { answers.push(resolve) }))
    const host = (name: string) => ({ targets: [{ host_id: name, host_name: name, host_kind: 'remote', host_online: true, managed_workspace_available: true, locations: [], runtimes: [] }] })
    const { rerender } = render(<HostExecutionTargetPicker projectId="project-1" value={null} onChange={() => undefined} />)
    rerender(<HostExecutionTargetPicker projectId="project-2" value={null} onChange={() => undefined} />)
    expect(answers).toHaveLength(2)
    await act(async () => { answers[0]!(host('First')) })
    expect(screen.getByLabelText('Execution host')).toBeDisabled()
    await act(async () => { answers[1]!(host('Second')) })
    fireEvent.click(screen.getByLabelText('Execution host'))
    expect(screen.getByRole('option', { name: 'Second · online' })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'First · online' })).toBeNull()
  })

  it('starts without a default Folder and lets the Profile choose one', async () => {
    render(<Harness optionalDefaultFolder />)
    await openHosts()
    fireEvent.click(await screen.findByRole('option', { name: /Workstation/ }))
    const workspace = await screen.findByLabelText('Default Folder (optional)')
    expect(workspace).toHaveTextContent('No default Folder')
    expect(screen.queryByLabelText('Execution Location')).toBeNull()
    fireEvent.click(workspace)
    fireEvent.click(await screen.findByRole('option', { name: 'Use a Project Folder by default' }))
    expect(await screen.findByLabelText('Execution Location')).toHaveTextContent('Financial System')
  })

  it('does not require a native login for a ModelProvider-backed Server Profile', async () => {
    mockedApi.executionTargets.mockResolvedValueOnce({
      targets: [{
        host_id: 'server-host', host_name: 'Server Runtime', host_kind: 'server', host_online: true,
        managed_workspace_available: true, locations: [],
        runtimes: [{ runtime_key: 'opencode', display_name: 'OpenCode', installations: [{ id: 'managed:1.0.0', version: '1.0.0', logged_in: false }] }],
      }],
    })
    mockedApi.listRuntimeDefinitions.mockResolvedValueOnce({ items: [] })
    render(<HostExecutionTargetPicker
      projectId={null}
      backendMode="model_provider"
      value={{ host_id: 'server-host', workspace_location_id: null, workspace_mode: 'managed', runtime_key: 'opencode', installation: 'managed:1.0.0' }}
      onChange={() => undefined}
    />)

    expect(await screen.findByLabelText('Runtime installation')).toHaveTextContent('managed:1.0.0')
    expect(screen.queryByText('Account not signed in')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Login' })).not.toBeInTheDocument()
  })

  it('offers Install when a paired host reports no copy of the chosen runtime', async () => {
    // The composer is where someone discovers the runtime is missing, so the
    // install has to be reachable from here rather than only from the Hosts page.
    mockedApi.executionTargets.mockResolvedValueOnce({
      targets: [{
        host_id: 'host-1', host_name: 'Workstation', host_kind: 'remote', host_online: true,
        managed_workspace_available: true, locations: [], runtimes: [],
      }],
    })
    mockedApi.installRuntime.mockResolvedValue({ ok: true, installation: 'managed:1.0.0', error: null })
    render(<Harness />)
    await openHosts()
    fireEvent.click(screen.getByRole('option', { name: 'Workstation · online' }))

    expect(await screen.findByText('No copy of this runtime is installed on this host.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Install' }))
    await waitFor(() => expect(mockedApi.installRuntime).toHaveBeenCalledWith('host-1', 'claude_code'))
  })

  it('keeps the Install path reachable when switching from a bound target to a host with no copy', async () => {
    // Choosing a host that has no copy emits `onChange(null)` — an incomplete
    // selection. A parent holding a previously bound value then re-renders
    // with `value = null`, and the draft sync must not read that as "clear the
    // host you just picked": doing so unmounted the Install block and put the
    // Server Runtime back in the host select, leaving no way to install.
    mockedApi.executionTargets.mockResolvedValue({
      targets: [
        {
          host_id: 'server-host', host_name: 'Server Runtime', host_kind: 'server', host_online: true,
          managed_workspace_available: true, locations: [],
          runtimes: [{ runtime_key: 'claude_code', display_name: 'Claude Code', installations: [{ id: 'managed:1.0.0', version: '1.0.0', logged_in: true }] }],
        },
        {
          host_id: 'host-b', host_name: 'Laptop', host_kind: 'remote', host_online: true,
          managed_workspace_available: true, locations: [], runtimes: [],
        },
      ],
    })
    mockedApi.installRuntime.mockResolvedValue({ ok: true, installation: 'managed:1.0.0', error: null })
    render(<Harness initialValue={{
      host_id: 'server-host', workspace_location_id: null, workspace_mode: 'managed',
      runtime_key: 'claude_code', installation: 'managed:1.0.0',
    }} />)

    await openHosts()
    fireEvent.click(screen.getByRole('option', { name: 'Laptop · online' }))

    expect(await screen.findByLabelText('Execution host')).toHaveTextContent('Laptop · online')
    expect(await screen.findByText('No copy of this runtime is installed on this host.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Install' }))
    await waitFor(() => expect(mockedApi.installRuntime).toHaveBeenCalledWith('host-b', 'claude_code'))
  })

  it('says the Server Runtime is still installing rather than that a login is needed', async () => {
    // While Rainver's provisioner is still working,
    // an Agent surface shows installing/failed/incompatible — never a login
    // prompt for a copy that does not exist yet.
    mockedApi.executionTargets.mockResolvedValue({ targets: [SERVER_TARGET] })
    mockedApi.serverRuntimeProvisioning.mockResolvedValue(provisioning({
      state: 'installing', installed_version: null, active_version: null,
    }))
    renderServerPicker()

    const note = await screen.findByTestId('server-runtime-provisioning')
    expect(note).toHaveTextContent('installing')
    expect(note).toHaveTextContent(/Rainver is installing the Server Runtime.s OpenCode copy \(1\.0\.0\)/)
    expect(screen.queryByText('Account not signed in')).toBeNull()
  })

  it('shows a failed Server Runtime provisioning with its error and where to retry', async () => {
    mockedApi.executionTargets.mockResolvedValue({ targets: [SERVER_TARGET] })
    mockedApi.serverRuntimeProvisioning.mockResolvedValue(provisioning({
      state: 'failed', installed_version: null, active_version: null,
      error: 'npm registry unreachable', attempts: 3,
    }))
    renderServerPicker()

    const note = await screen.findByTestId('server-runtime-provisioning')
    expect(note).toHaveTextContent('failed')
    expect(note).toHaveTextContent('npm registry unreachable')
    const retry = within(note).getByRole('link', { name: /retry provisioning/i })
    expect(retry).toHaveAttribute('href', '/command-center?host=server-host&section=runtime')
    expect(retry).toHaveAttribute('target', '_blank')
    mockedApi.serverRuntimeProvisioning.mockResolvedValue(provisioning())
    fireEvent.focus(window)
    await waitFor(() => expect(screen.queryByTestId('server-runtime-provisioning')).toBeNull())
  })

  it('sends a viewer who cannot manage the instance to an administrator instead of a page that would refuse them', async () => {
    viewer.admin = false
    try {
      mockedApi.executionTargets.mockResolvedValue({ targets: [{ ...SERVER_TARGET, runtimes: SERVER_TARGET.runtimes.map(runtime => ({ ...runtime, installations: runtime.installations.map(copy => ({ ...copy, logged_in: false })) })) }] })
      mockedApi.serverRuntimeProvisioning.mockResolvedValue(provisioning({ state: 'failed', active_version: null, error: 'npm registry unreachable' }))
      renderServerPicker('runtime_native')
      expect(await screen.findByText('Ask an instance administrator to check it.')).toBeInTheDocument()
      expect(await screen.findByText('Ask an instance administrator to sign in on this Host.')).toBeInTheDocument()
      expect(screen.queryByRole('link')).toBeNull()
    } finally { viewer.admin = true }
  })

  it('shows the CLI version that runs, and never asks to sign in where a login cannot reach an Agent', async () => {
    mockedApi.executionTargets.mockResolvedValue({ targets: [{ ...SERVER_TARGET, runtimes: SERVER_TARGET.runtimes.map(runtime => ({ ...runtime, installations: runtime.installations.map(copy => ({ ...copy, runtime_version: 'opencode 2.5.1', logged_in: null, login_unshareable: true })) })) }] })
    renderServerPicker('runtime_native')
    await waitFor(() => expect(screen.getByLabelText('Runtime installation')).toHaveTextContent('managed:1.0.0 · 2.5.1 · accounts not shared with Agents'))
    expect(screen.queryByText('Account not signed in')).toBeNull()
  })

  it('stays quiet when the pinned Server Runtime copy is healthy', async () => {
    mockedApi.executionTargets.mockResolvedValue({ targets: [SERVER_TARGET] })
    renderServerPicker()

    expect(await screen.findByLabelText('Runtime installation')).toHaveTextContent('managed:1.0.0')
    expect(screen.queryByTestId('server-runtime-provisioning')).toBeNull()
  })

  it("says a paired Host routes only its owner's own Runs, up to medium risk", async () => {
    // ROUTING.md "Effective trust": the owner's own Run on their paired Host
    // is `medium`, another member's stays at the `low` baseline, and nothing
    // reaches `high`. Do not offer the Host without saying so. The Profile
    // saves and then dies `route_no_candidate`.
    render(<Harness />)
    await openHosts()
    fireEvent.click(screen.getByRole('option', { name: 'Workstation · online' }))

    const note = await screen.findByText(/On a paired Host only its owner’s own work routes/)
    expect(note).toHaveTextContent(/up to medium risk/)
    expect(note).toHaveTextContent(/Use the Server Runtime for other members’ work and for high or critical risk Agents/)
  })

  it('does not put the paired-Host trust warning on the Server Runtime', async () => {
    mockedApi.executionTargets.mockResolvedValue({ targets: [SERVER_TARGET] })
    renderServerPicker()

    expect(await screen.findByLabelText('Runtime installation')).toHaveTextContent('managed:1.0.0')
    expect(screen.queryByText(/On a paired Host only its owner’s own work routes/)).toBeNull()
  })

  it('offers a managed workspace without a Project Location', async () => {
    function SpaceLevel() {
      const [value, setValue] = React.useState<HostExecutionSelection | null>(null)
      return <HostExecutionTargetPicker projectId={null} value={value} onChange={setValue} />
    }
    render(<SpaceLevel />)
    await openHosts()
    fireEvent.click(screen.getByRole('option', { name: 'Workstation · online' }))
    fireEvent.change(await screen.findByLabelText('Workspace mode'), { target: { value: 'managed' } })
    expect(await screen.findByLabelText('Runtime installation')).toHaveTextContent('own')
  })

  it('calls a saved Host "not in your list" only after the list loaded, never while it loads or after it failed', async () => {
    const saved: HostExecutionSelection = { host_id: 'other-host', workspace_location_id: null, workspace_mode: 'managed', runtime_key: 'opencode', installation: 'managed:1' }
    let answer: (value: unknown) => void = () => {}
    mockedApi.executionTargets.mockReturnValueOnce(new Promise(resolve => { answer = resolve }))
    mockedApi.listRuntimeDefinitions.mockResolvedValue({ items: [] })
    render(<Harness initialValue={saved} />)
    const host = await screen.findByRole('button', { name: 'Execution host' })
    expect(host).toHaveTextContent('Saved execution host')
    expect(host).not.toHaveTextContent('not in your available list')
    answer({ targets: [] })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Execution host' })).toHaveTextContent('Saved execution host (not in your available list)'))
  })

  it('names a saved Host neutrally when the target list failed to load', async () => {
    const saved: HostExecutionSelection = { host_id: 'host-1', workspace_location_id: null, workspace_mode: 'managed', runtime_key: 'opencode', installation: 'managed:1' }
    mockedApi.executionTargets.mockRejectedValue(new Error('targets unavailable'))
    mockedApi.listRuntimeDefinitions.mockResolvedValue({ items: [] })
    render(<Harness initialValue={saved} />)
    expect(await screen.findByText('targets unavailable')).toBeInTheDocument()
    const host = screen.getByRole('button', { name: 'Execution host' })
    expect(host).toHaveTextContent('Saved execution host')
    expect(host).not.toHaveTextContent('not in your available list')
  })

  it('says nothing is unlisted or unavailable in its first frame, before the target list is read, without a Project too', () => {
    const saved: HostExecutionSelection = { host_id: 'other-host', workspace_location_id: null, workspace_mode: 'managed', runtime_key: 'opencode', installation: 'managed:1' }
    // The first frame is what renders before any effect (the list read) runs.
    const html = renderToString(<HostExecutionTargetPicker projectId={null} value={saved} onChange={() => undefined} />)
    expect(html).toContain('Saved execution host')
    expect(html).not.toContain('not in your available list')
    expect(html).not.toContain('not available yet')
  })

  describe('added CLI accounts', () => {
    const WORK = 'own~aaaaaaaaaa', GONE = 'own~cccccccccc'
    const copies = (state: object = {}) => [
      { id: WORK, version: '2.1.0', logged_in: true, native_account: { id: 'aaaaaaaaaa', label: 'Work', disabled: false, ...state } },
      { id: 'own', version: '2.1.0', logged_in: true },
    ]
    const targets = (state?: object) => ({ targets: [{ host_id: 'host-1', host_name: 'Workstation', host_kind: 'remote', host_online: true, managed_workspace_available: true, locations: [],
      runtimes: [{ runtime_key: 'claude_code', display_name: 'Claude Code', installations: copies(state) }] }] })
    const chosen = (installation: string): HostExecutionSelection => ({ host_id: 'host-1', workspace_location_id: null, workspace_mode: 'managed', runtime_key: 'claude_code', installation })
    const show = (installation: string | null, backendMode: 'runtime_native' | 'model_provider' = 'runtime_native', onChange = vi.fn()) => {
      mockedApi.listRuntimeDefinitions.mockResolvedValue({ items: [] })
      render(<HostExecutionTargetPicker projectId={null} backendMode={backendMode} value={installation ? chosen(installation) : null} onChange={onChange} />)
      return onChange
    }
    const open = async () => { const field = await screen.findByLabelText('Runtime installation'); fireEvent.click(field); return screen.getAllByRole('option').map(option => option.textContent) }

    it('offers an account by its name, and starts from the copy\'s own login until one is chosen', async () => {
      mockedApi.executionTargets.mockResolvedValue(targets())
      const onChange = show(null)
      await openHosts()
      fireEvent.click(screen.getByRole('option', { name: 'Workstation · online' }))
      expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ installation: 'own' }))
      expect(await open()).toEqual(expect.arrayContaining([expect.stringContaining('own · Work'), expect.stringMatching(/^own · 2/)]))
      fireEvent.click(screen.getByRole('option', { name: /own · Work/ }))
      expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ installation: WORK }))
    })

    it('keeps an unusable or removed account as the choice and says so', async () => {
      mockedApi.executionTargets.mockResolvedValue(targets({ disabled: true }))
      const onChange = show(WORK)
      expect(await screen.findByText('The chosen account cannot be used')).toBeInTheDocument()
      expect(screen.getByRole('link', { name: /Manage accounts/ })).toHaveAttribute('href', expect.stringContaining('own%7Eaaaaaaaaaa'))
      expect(screen.getByLabelText('Runtime installation')).toHaveTextContent('own · Work')
      expect(onChange).not.toHaveBeenCalled()
    })
    it('names a removed account as not reported', async () => {
      mockedApi.executionTargets.mockResolvedValue(targets())
      const onChange = show(GONE)
      expect(await screen.findByLabelText('Runtime installation')).toHaveTextContent('own · account cccc')
      expect(onChange).not.toHaveBeenCalled()
    })

    it('does not offer accounts to an Agent a Provider pays for', async () => {
      mockedApi.executionTargets.mockResolvedValue(targets())
      show('own', 'model_provider')
      expect(await open()).toEqual([expect.stringMatching(/^own/)])
    })
  })
})
