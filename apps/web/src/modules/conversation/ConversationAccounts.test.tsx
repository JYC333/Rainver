import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import type { ConversationAgentAccounts } from '@rainver/protocol'
import { agentsApi, hostsApi, providersApi, roomsApi } from '../../api/client'
import { MemoryRouter } from 'react-router-dom'
import { AgentAccountSetting } from './ConversationAccountChoice'
import { ConversationUsage } from './ConversationUsage'
import i18n from '../../i18n'
import { ApiRequestError } from '../../api/transport'

vi.mock('../../api/client', () => ({
  agentsApi: { saveConversationAccountChoice: vi.fn(), saveConversationIdleSummary: vi.fn() }, roomsApi: { compactAgentContext: vi.fn() },
  hostsApi: { refreshUsage: vi.fn(async () => ({})) }, providersApi: { refreshPlanUsage: vi.fn() },
}))
vi.mock('../../contexts/SpaceContext', () => ({ useSpace: () => ({ spaceId: 'space-1', activeSpaceId: 'space-1' }) }))
const option = (account: string, label: string | null, over = {}) => ({ account, installation: 'own', label, problem: null, in_use: false, windows: [], ...over })
const window = (id: string, group: string, utilization: number) => ({ id, label: id, group, utilization, resets: null, checked_at: new Date().toISOString() })
const entry = {
  agent_id: 'a', host_id: 'h', host_name: 'Laptop', runtime_key: 'acp_antigravity_acp', runtime_name: 'Antigravity', copy: 'own', choice: null, source: 'agent', cli_choice: null, cli_source: 'agent',
  accounts: [option('default', null, { in_use: true, windows: [window('gemini-weekly', 'native', 96), window('3p-weekly', 'third_party', 20)] }),
    option('aaaaaaaaaa', 'YJ', { windows: [window('gemini-5h', 'native', 3), window('gemini-weekly', 'native', 12)] }), option('bbbbbbbbbb', 'Old', { problem: 'signed_out' })],
  idle_summary: { enabled: false, min_tokens: 200_000 }, idle_summary_source: 'default', idle_summary_available: true, can_summarize: true, can_refresh: true,
} as ConversationAgentAccounts
const changed = vi.fn()
const onOpenAgent = vi.fn()
function open(over: Partial<ConversationAgentAccounts> = {}, others: ConversationAgentAccounts[] = []) {
  // The login the Agent last ran on is the same account; the panel must not list it a second time.
  const login = { login_key: 'l', account_label: 'Antigravity · Laptop', agent_ids: ['a'], window: null, checked_at: null }
  render(<MemoryRouter><ConversationUsage quota={{ warn_pct: 70, reserve_pct: 90, holds: [], logins: [login], agent_accounts: [{ ...entry, ...over }, ...others] }} selectedAgents={['a']} agents={[{ id: 'a', name: 'Ada' }, { id: 'b', name: 'Bea' }]}
    conversation={{ roomId: 'r', sessionId: 's', onOpenAgent }} scope={{}} userId="u" onRefresh={changed} /></MemoryRouter>)
  expect(screen.getAllByRole('button')).toHaveLength(1)
  fireEvent.click(screen.getByRole('button'))
}
beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
})

const other = (over: Partial<ConversationAgentAccounts> = {}) => ({ ...entry, agent_id: 'b', ...over }) as ConversationAgentAccounts
const choose = () => screen.findByRole('button', { name: 'Account for Antigravity' })

it('shows each account once, with the Agents that use it, whoever shares it', async () => {
  open({}, [other({ source: 'conversation', choice: { mode: 'fixed', account: 'default' } })])
  expect(await screen.findByRole('button', { name: 'Usage and accounts: Antigravity · Default login · Gemini · Weekly window: 96% used', hidden: true })).toHaveTextContent('96%Default login')
  expect(screen.queryByText('Antigravity · Laptop')).toBeNull()
  expect(screen.getAllByRole('region')).toHaveLength(1)
  expect(screen.getAllByRole('button', { name: 'Default login' })).toHaveLength(1)
  expect(screen.getByRole('button', { name: 'Ada' })).toBeVisible()
  expect(screen.getAllByText(/Not in use/)).toHaveLength(2)
  fireEvent.click(screen.getAllByRole('button', { name: 'Refresh account', hidden: true })[0]!)
  await waitFor(() => expect(hostsApi.refreshUsage).toHaveBeenCalledWith('h', 'acp_antigravity_acp', 'own', undefined, {}))
  // The way to one Agent's own accounts.
  fireEvent.click(screen.getByRole('button', { name: 'Bea · Set separately' }))
  expect(onOpenAgent).toHaveBeenCalledWith('b')
})

it('shows a plan once with everyone who spends it, and a CLI linked to it on no card of its own', async () => {
  vi.mocked(providersApi.refreshPlanUsage).mockResolvedValue({ provider_id: 'p1', checked_at: new Date().toISOString(),
    windows: [{ id: 'session-0', label: '5h', used_pct: 37, resets_at: new Date(Date.now() + 3600_000).toISOString() }] })
  const minimax = other({ runtime_key: 'acp_minimax_code', runtime_name: 'MiniMax Code', can_refresh: false, accounts: [option('default', null, { in_use: true })] as never })
  const view = (plan_sources: unknown[], entry = minimax) => <MemoryRouter><ConversationUsage quota={{ warn_pct: 70, reserve_pct: 90, holds: [], logins: [], agent_accounts: [entry], plan_sources } as never}
    selectedAgents={['b']} agents={[{ id: 'b', name: 'Bea' }, { id: 'c', name: 'Opencode' }]} conversation={{ roomId: 'r', sessionId: 's' }} scope={{ spaceId: 'space-1' }} userId="u" onRefresh={changed} /></MemoryRouter>
  const { rerender } = render(view([{ key: 'provider:p1', state: 'available', provider_id: 'p1', label: 'MiniMax', agent_ids: ['b', 'c'], via: ['cli_link', 'model_provider'] }]))
  fireEvent.click(await screen.findByRole('button', { name: /37% used/ }))
  expect((await screen.findAllByRole('region')).map(region => region.getAttribute('aria-label'))).toEqual(['MiniMax'])
  expect(screen.getByRole('group', { name: 'Used by' })).toHaveTextContent('Bea (MiniMax Code)Opencode')
  // What the CLI's own card held is still here.
  fireEvent.click(screen.getByText('Long conversations · MiniMax Code'))
  fireEvent.click(screen.getByRole('button', { name: 'Compact now' }))
  await waitFor(() => expect(roomsApi.compactAgentContext).toHaveBeenCalledWith('r', 'b', 's', { spaceId: 'space-1' }))
  expect(screen.getByRole('button', { name: 'Refresh plan' })).toBeVisible()
  expect(screen.queryByText('No current reading')).toBeNull()
  // With accounts to choose among, the CLI keeps its card and only names the plan there.
  rerender(view([{ key: 'provider:p1', state: 'available', provider_id: 'p1', label: 'MiniMax', agent_ids: ['b'], via: ['cli_link'] }],
    { ...minimax, accounts: [...minimax.accounts, option('aaaaaaaaaa', 'YJ')] } as never))
  expect(screen.getAllByRole('region').map(region => region.getAttribute('aria-label')).sort()).toEqual(['MiniMax', 'MiniMax Code'])
  expect(screen.getByText('API plan · MiniMax')).toBeVisible()
  // Without a link the CLI's card says what is missing and where to set it.
  rerender(view([{ key: 'copy:1', state: 'unlinked', provider_id: null, label: 'MiniMax Code · Laptop', agent_ids: ['b'], via: [] }]))
  expect(screen.getAllByRole('region').map(region => region.getAttribute('aria-label'))).toEqual(['MiniMax Code'])
  expect(screen.getByText(/has no quota reader/)).toBeVisible()
  expect(screen.getByRole('link', { name: 'Manage on the Usage page' })).toHaveAttribute('href', '/spaces/space-1/usage')
})

it('keeps the two copies of a CLI apart and says which is which', async () => {
  // Known apart even before the managed copy has reported its accounts.
  open({}, [other({ copy: 'managed', accounts: [] })])
  expect((await screen.findAllByRole('region')).map(region => region.getAttribute('aria-label'))).toEqual(["Antigravity · This computer's own", 'Antigravity · Managed by Rainver'])
})

it('uses one ticked account alone and chooses among several, once saved', async () => {
  open()
  fireEvent.click(await choose())
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  expect(screen.getByRole('checkbox', { name: /Old/ })).toBeDisabled()
  fireEvent.click(screen.getByRole('checkbox', { name: /YJ/ }))
  expect(screen.getByText(/Always uses “YJ”/)).toBeVisible()
  expect(screen.queryByRole('checkbox', { name: /my other conversations/ })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(agentsApi.saveConversationAccountChoice).toHaveBeenCalledWith('a', 's', { scope: 'cli', choice: { mode: 'fixed', account: 'aaaaaaaaaa' } }, {}))
  expect(await screen.findByText(/^Saved\./)).toBeVisible()

  fireEvent.click(await choose())
  fireEvent.click(screen.getByRole('checkbox', { name: /Default login/ }))
  fireEvent.click(screen.getByRole('checkbox', { name: /YJ/ }))
  fireEvent.click(screen.getByRole('checkbox', { name: /my other conversations/ }))
  expect(agentsApi.saveConversationAccountChoice).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(agentsApi.saveConversationAccountChoice).toHaveBeenLastCalledWith('a', 's',
    { scope: 'cli', choice: { mode: 'auto', accounts: ['default', 'aaaaaaaaaa'], strategy: 'balanced', new_max_pct: 90, keep_max_pct: 98 }, save_as_default: true }, {}))
})

it('gives one Agent accounts of its own, and lets it follow the CLI again', async () => {
  const show = (over: Partial<ConversationAgentAccounts>) => <AgentAccountSetting entry={{ ...entry, ...over }} sessionId="s" scope={{}} onChanged={changed} />
  const pick = async (name: RegExp) => {
    fireEvent.click(screen.getByRole('button', { name: 'Account for Antigravity' }))
    fireEvent.click(await screen.findByRole('option', { name }))
  }
  const cli = { mode: 'auto', accounts: ['default', 'aaaaaaaaaa'], strategy: 'saver', new_max_pct: 80, keep_max_pct: 95 } as const
  const { rerender } = render(show({ cli_choice: { ...cli, accounts: [...cli.accounts] }, cli_source: 'cli', source: 'cli' }))
  await pick(/Set separately/)
  // It starts from the account in use; how to choose among several stays the CLI's.
  expect(screen.getByRole('checkbox', { name: /Default login/ })).toBeChecked()
  fireEvent.click(screen.getByRole('checkbox', { name: /YJ/ }))
  expect(screen.queryByRole('button', { name: 'How to choose' })).toBeNull()
  expect(screen.getByText(/Keep the cache: chosen as set/)).toBeVisible()
  expect(agentsApi.saveConversationAccountChoice).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(agentsApi.saveConversationAccountChoice).toHaveBeenCalledWith('a', 's', { scope: 'agent', choice: cli }, {}))
  await waitFor(() => expect(changed).toHaveBeenCalled())
  rerender(show({ choice: { mode: 'fixed', account: 'aaaaaaaaaa' }, source: 'conversation' }))
  expect(screen.getByRole('button', { name: 'Account for Antigravity' })).toHaveTextContent('Set separately · YJ')
  await pick(/Same as the CLI/)
  await waitFor(() => expect(agentsApi.saveConversationAccountChoice).toHaveBeenLastCalledWith('a', 's', { scope: 'agent', choice: null }, {}))
})

it('turns the idle summary on, compacts on request, and shows a refusal', async () => {
  vi.mocked(roomsApi.compactAgentContext).mockRejectedValueOnce(new Error('The Agent is still working'))
  open()
  fireEvent.click(await screen.findByRole('checkbox', { name: /Write a summary before/ }))
  await waitFor(() => expect(agentsApi.saveConversationIdleSummary).toHaveBeenCalledWith('a', 's', { setting: { enabled: true, min_tokens: 200_000 } }, {}))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Compact now' })).toBeEnabled())
  fireEvent.click(screen.getByRole('button', { name: 'Compact now' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('The Agent is still working')
})

it('words every reason and refusal in the reader\'s language', async () => {
  await i18n.changeLanguage('zh-CN')
  try {
    vi.mocked(roomsApi.compactAgentContext).mockRejectedValueOnce(new ApiRequestError('The Host-bound Agent is still handling a Room turn', 409, 'operation_conflict', { error: { metadata: { code: 'summary_busy' } } }))
    open()
    expect(await screen.findByText('未登录，请重新登录这个账号')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '立即压缩', hidden: true }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Agent 还在处理这一轮')
  } finally { await i18n.changeLanguage('en') }
})

it('says what a held account needs, opens the vendor\'s page and lets the person check again', async () => {
  const opened = vi.fn()
  vi.stubGlobal('open', opened)
  const page = 'https://accounts.google.com/v3/signin/continue?plt=SYNTHETIC'
  vi.mocked(hostsApi.refreshUsage).mockResolvedValue({ quota: { error: 'account_verification_required' } } as never)
  open({ accounts: [entry.accounts[0]!, option('aaaaaaaaaa', 'YJ', { installation: 'own~aaaaaaaaaa', windows: [window('gemini-5h', 'native', 37)], problem: 'needs_verification', verification_url: page })] as ConversationAgentAccounts['accounts'] })
  fireEvent.click(await choose())
  expect(screen.getByRole('checkbox', { name: /YJ.*Google asks to verify this account first/ })).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: 'Verify with Google', hidden: true }))
  expect(opened).toHaveBeenCalledWith(page, '_blank', 'noopener,noreferrer')
  fireEvent.click(screen.getAllByRole('button', { name: 'Refresh account', hidden: true }).at(-1)!)
  await waitFor(() => expect(hostsApi.refreshUsage).toHaveBeenCalledWith('h', 'acp_antigravity_acp', 'own~aaaaaaaaaa', undefined, {}))
  // Neither its line, its fold nor the list to tick shows what was read before it was held.
  expect(screen.queryByText(/37%/)).toBeNull()
  // The Host's code is worded by the account itself, never shown raw.
  expect(screen.queryByText(/account_verification_required/)).toBeNull()
})
