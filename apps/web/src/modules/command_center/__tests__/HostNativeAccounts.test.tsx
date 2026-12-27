import { MemoryRouter } from 'react-router-dom'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Host, HostRuntimeDefinitionOption } from '../../../types/api'
import { hostsApi } from '../../../api/client'
import HostAgents from '../HostAgents'

vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => ({ activeSpaceId: 'space-1' }) }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))
vi.mock('../LoginTerminalView', () => import('../../../test/loginTerminalStandIn'))
vi.mock('../../../api/client', async importOriginal => {
  const original = await importOriginal<typeof import('../../../api/client')>()
  return { ...original, hostsApi: { ...original.hostsApi, toolOperations: vi.fn(async () => ({ items: [] })), usage: vi.fn(async () => ({ items: [] })),
    addNativeAccount: vi.fn(), updateNativeAccount: vi.fn(), removeNativeAccount: vi.fn(), loginStream: vi.fn() } }
})

const A = 'own~aaaaaaaaaa', B = 'own~bbbbbbbbbb'
const adapter = (runtime_key: string, display_name: string) => ({ runtime_key, display_name, command: runtime_key, remote_eligible: true, supports_runtime_native: true, supports_model_provider: true, latest_own_version: '2.2.0' }) as unknown as HostRuntimeDefinitionOption
const ADAPTERS = [adapter('claude_code', 'Claude Code'), adapter('opencode', 'OpenCode'), adapter('acp_antigravity_acp', 'Antigravity')]
const copy = (id: string, over: object = {}) => ({ id, version: '2.1.0', logged_in: true, options: null, ...over })
const account = (id: string, label: string, over: object = {}, state: object = {}) => copy(id, { native_account: { id: id.split('~')[1], label, disabled: false, ...state }, ...over })
const host = (over: object = {}) => ({ id: 'h1', name: 'Laptop', kind: 'remote', status: 'online', capabilities_json: { runtimes: [], guided_login: 1,
  native_accounts: { protocol: 1, supported: true, runtimes: ['claude_code', 'codex_cli'] },
  installations: { claude_code: [copy('own'), account(A, 'Work'), account(B, 'Home', { logged_in: false })], opencode: [copy('own')], acp_antigravity_acp: [copy('own')] }, ...over } }) as unknown as Host
const show = (value: Host, manageable = true) => render(<MemoryRouter><HostAgents host={value} adapters={ADAPTERS} isInstanceAdmin={false} manageable={manageable} onChanged={vi.fn()} /></MemoryRouter>)
const row = (label: string) => within(screen.getByText(label).closest('li')!)
const done = { host_id: 'h1', runtime_key: 'claude_code', ok: true, error: null, installation: A }

describe('added CLI accounts on a Host', () => {
  beforeEach(() => { vi.mocked(hostsApi.addNativeAccount).mockReset().mockResolvedValue(done); vi.mocked(hostsApi.updateNativeAccount).mockReset().mockResolvedValue(done); vi.mocked(hostsApi.removeNativeAccount).mockReset().mockResolvedValue(done) })

  it('lists each account under its copy with its own login, and never as another copy', () => {
    show(host())
    expect(row('Work').getByText('Signed in')).toBeInTheDocument()
    expect(row('Home').getByText('Not signed in')).toBeInTheDocument()
    expect(row('Home').getByRole('button', { name: 'Log in Home of Claude Code on Laptop' })).toHaveTextContent('Log in')
    expect(row('Work').getByRole('link', { name: /Work/ })).toHaveAttribute('href', expect.stringContaining('own%7Eaaaaaaaaaa'))
    // Neither account counts as a managed copy: that one can still be added, and nothing offers to uninstall an account.
    expect(screen.getByRole('button', { name: 'Add a managed copy of Claude Code on Laptop' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Remove own/ })).toBeNull()
  })

  it('adds a named account and shows the Host\'s refusal where it was asked', async () => {
    const user = userEvent.setup({ delay: null })
    show(host())
    await user.click(screen.getByRole('button', { name: 'Add an account to own of Claude Code on Laptop' }))
    const dialog = within(screen.getByRole('dialog'))
    const submit = dialog.getByRole('button', { name: 'Add account' })
    expect(submit).toBeDisabled()
    await user.type(dialog.getByLabelText('Account name'), 'work')
    expect(dialog.getByRole('alert')).toHaveTextContent('already has this name')
    expect(submit).toBeDisabled()
    await user.clear(dialog.getByLabelText('Account name'))
    await user.type(dialog.getByLabelText('Account name'), 'Client')
    vi.mocked(hostsApi.addNativeAccount).mockRejectedValueOnce(new Error('The Host is busy'))
    await user.click(submit)
    expect(await dialog.findByRole('alert')).toHaveTextContent('The Host is busy')
    await user.click(submit)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(hostsApi.addNativeAccount).toHaveBeenLastCalledWith('h1', 'claude_code', 'own', 'Client')
  })

  it('disables, renames and removes from the account menu, asking before a login is deleted', async () => {
    const user = userEvent.setup({ delay: null })
    show(host())
    const choose = async (item: string) => { await user.click(row('Work').getByRole('button', { name: /More for account Work/ })); await user.click(await screen.findByRole('menuitem', { name: item })) }
    await choose('Disable')
    expect(hostsApi.updateNativeAccount).toHaveBeenCalledWith('h1', 'claude_code', A, { disabled: true })
    await choose('Rename')
    const field = screen.getByLabelText('Account name')
    await user.clear(field); await user.type(field, 'Office{Enter}')
    await waitFor(() => expect(hostsApi.updateNativeAccount).toHaveBeenLastCalledWith('h1', 'claude_code', A, { label: 'Office' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await choose('Remove')
    expect(screen.getByRole('dialog')).toHaveTextContent('they are not moved to one')
    expect(hostsApi.removeNativeAccount).not.toHaveBeenCalled()
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(hostsApi.removeNativeAccount).toHaveBeenCalledWith('h1', 'claude_code', A))
  })

  it('signs in to the account itself with the guided login', async () => {
    vi.mocked(hostsApi.loginStream).mockImplementation(async function* () { yield { type: 'prompt', prompt: { kind: 'authorize', url: 'https://claude.ai/oauth/authorize?code=true', accepts_code: true, loopback_url: null, problem: null } } as never; await new Promise(() => undefined) })
    const user = userEvent.setup({ delay: null })
    show(host())
    await user.click(row('Home').getByRole('button', { name: /^Log in Home/ }))
    expect(screen.getByRole('dialog')).toHaveTextContent('own · Home')
    await waitFor(() => expect(hostsApi.loginStream).toHaveBeenCalledWith('h1', 'claude_code', B, expect.objectContaining({ kind: 'guided' }), expect.anything()))
  })

  const methods = { config_options: [], session_available: true, auth_methods: [
    { id: 'oauth-personal', name: 'Continue with Google', description: null, type: 'agent', args: [], env: {} },
    { id: 'terminal-login', name: 'Log in from the terminal', description: null, type: 'terminal', args: ['--login'], env: {} }] }
  const antigravity = (over: object = {}) => host({ native_accounts: { protocol: 1, supported: true, runtimes: ['acp_antigravity_acp'] },
    installations: { acp_antigravity_acp: [copy('own', { options: methods }), account(A, 'YJ', { options: methods, logged_in: false })] }, ...over })

  it('signs in to Antigravity with buttons, and its terminal stays one press away', async () => {
    vi.mocked(hostsApi.loginStream).mockReset().mockImplementation(async function* () { await new Promise(() => undefined) })
    const user = userEvent.setup({ delay: null })
    show(antigravity({ antigravity_guided_login: 1 }))
    await user.click(row('YJ').getByRole('button', { name: /^Log in YJ/ }))
    // The vendor's own Google method needs a browser on the Host's screen; the guided one stands in for it.
    expect(screen.queryByRole('button', { name: /Continue with Google/ })).toBeNull()
    await user.click(screen.getByRole('button', { name: /^Sign in with Google/ }))
    await waitFor(() => expect(hostsApi.loginStream).toHaveBeenLastCalledWith('h1', 'acp_antigravity_acp', A, expect.objectContaining({ kind: 'guided' }), expect.anything()))
    await user.click(screen.getByRole('button', { name: 'Use the terminal' }))
    await waitFor(() => expect(hostsApi.loginStream).toHaveBeenLastCalledWith('h1', 'acp_antigravity_acp', A, { kind: 'acp', methodId: 'terminal-login' }, expect.anything()))
  })

  it('asks for a newer Host before it offers that, and leaves the CLI\'s own methods', async () => {
    const user = userEvent.setup({ delay: null })
    show(antigravity())
    await user.click(row('YJ').getByRole('button', { name: /^Log in YJ/ }))
    expect(screen.queryByRole('button', { name: /^Sign in with Google/ })).toBeNull()
    expect(screen.getByText(/Update rainver-host on Laptop/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Continue with Google/ })).toBeInTheDocument()
  })

  it('says why an account cannot be used and does not offer it to an Agent', () => {
    show(host({ installations: { claude_code: [copy('own'), account(A, 'Work', {}, { disabled: true }), account(B, 'Home', { logged_in: false }, { identity_mismatch: true })] } }))
    expect(row('Work').getByText('Disabled')).toBeInTheDocument()
    expect(row('Home').getByText(/signed in as someone else/)).toBeInTheDocument()
    expect(row('Home').getByRole('button', { name: /^Log out Home/ })).toBeInTheDocument()
    expect(row('Work').queryByRole('link')).toBeNull()
    expect(row('Home').queryByRole('link')).toBeNull()
  })

  it('tells a login it cannot identify from a different account, and offers to sign in again', () => {
    show(host({ installations: { claude_code: [copy('own'), account(B, 'Home', { logged_in: false }, { identity_unconfirmed: true })] } }))
    expect(row('Home').getByText('Account not confirmed')).toBeInTheDocument()
    expect(row('Home').getByText(/cannot read which vendor account/)).toBeInTheDocument()
    expect(row('Home').queryByText(/someone else/)).toBeNull()
    expect(row('Home').getByRole('button', { name: /^Log in Home/ })).toBeInTheDocument()
    expect(row('Home').getByRole('button', { name: /^Log out Home/ })).toBeInTheDocument()
    expect(row('Home').queryByRole('link')).toBeNull()
  })

  it('explains the CLIs and Hosts that cannot keep accounts apart', () => {
    const { unmount } = show(host({ native_accounts: { protocol: 1, supported: true, runtimes: ['claude_code'], not_isolated: ['acp_antigravity_acp'] } }))
    expect(screen.queryByRole('button', { name: /Add an account to own of (OpenCode|Antigravity)/ })).toBeNull()
    expect(screen.getByText(/keeps its accounts together with its own sessions/)).toBeInTheDocument()
    expect(screen.getByText(/It is not confirmed that this CLI/)).toBeInTheDocument()
    unmount()
    show(host({ native_accounts: undefined, installations: { claude_code: [copy('own')] } }))
    expect(screen.getByText('Update this Host to keep several accounts for this CLI.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Add an account/ })).toBeNull()
  })

  it('offers Antigravity accounts where the Host can keep them apart, with the copy\'s own logout', () => {
    const terminal = { config_options: [], session_available: true, auth_methods: [{ id: 'terminal-login', name: 'Google', description: null, type: 'terminal', args: ['--login'], env: {} }] }
    const installations = { acp_antigravity_acp: [copy('own', { options: terminal, logout_available: true }), account(A, 'Work', { options: terminal, logout_available: true })] }
    const native = { protocol: 1, supported: true, runtimes: ['acp_antigravity_acp'] }
    const { unmount } = show(host({ native_accounts: native, installations }))
    expect(screen.getByRole('button', { name: 'Add an account to own of Antigravity on Laptop' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Log out own of Antigravity on Laptop' })).toBeInTheDocument()
    expect(row('Work').getByRole('button', { name: /^Log out Work/ })).toBeInTheDocument()
    expect(row('Work').getByRole('link', { name: /Work/ })).toBeInTheDocument()
    expect(row('Work').getByRole('button', { name: /^Log in Work/ })).toBeInTheDocument()
    unmount()
    // Somebody else's login: the Host names no login method until it is logged out.
    const replaced = show(host({ native_accounts: native, installations: { acp_antigravity_acp: [installations.acp_antigravity_acp[0], account(A, 'Work', { options: null, logout_available: true, logged_in: false }, { identity_mismatch: true })] } }))
    expect(row('Work').queryByRole('button', { name: /^Log in Work/ })).toBeNull()
    expect(row('Work').getByRole('button', { name: /^Log out Work/ })).toBeInTheDocument()
    replaced.unmount()
    // The Host has a shared keyring by now: the account stays, stopped, and can be taken away.
    show(host({ native_accounts: { ...native, runtimes: [], not_isolated: ['acp_antigravity_acp'] }, installations: { acp_antigravity_acp: [installations.acp_antigravity_acp[0], account(A, 'Work', { options: terminal, logout_available: true, logged_in: false }, { identity_unconfirmed: true })] } }))
    expect(screen.queryByRole('button', { name: /Add an account/ })).toBeNull()
    expect(row('Work').getByText(/no other account is used in its place/)).toBeInTheDocument()
    expect(row('Work').queryByRole('link')).toBeNull()
    expect(row('Work').queryByRole('button', { name: /^Log in Work/ })).toBeNull()
    expect(row('Work').getByRole('button', { name: /^Log out Work/ })).toBeInTheDocument()
    expect(row('Work').getByRole('button', { name: /More for account Work/ })).toBeInTheDocument()
  })

  it('shows a member what exists without any control', () => {
    show(host(), false)
    expect(row('Work').getByText('Signed in')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /account|Log in|Log out/i })).toBeNull()
  })
})
