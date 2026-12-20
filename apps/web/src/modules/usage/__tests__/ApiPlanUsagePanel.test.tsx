import { act, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, expect, it, vi } from 'vitest'
import userEvent from '@testing-library/user-event'
import ApiPlanUsagePanel from '../ApiPlanUsagePanel'
import { providersApi } from '../../../api/client'

const scope = vi.hoisted(() => ({ activeSpaceId: 'space-1' }))
vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => scope }))
vi.mock('../../../api/client', () => ({ providersApi: { planUsageProviders: vi.fn(), refreshPlanUsage: vi.fn(), linkPlanUsage: vi.fn(), unlinkPlanUsage: vi.fn() } }))
const snapshot = { provider_id: 'mini', checked_at: '2026-11-07T12:00:00Z', windows: [{ id: 'session', label: '5h', used_pct: 25, resets_at: null }] }
beforeEach(() => {
  scope.activeSpaceId = 'space-1'
  vi.mocked(providersApi.planUsageProviders).mockReset().mockResolvedValue({ items: [{ provider_id: 'mini', name: 'My MiniMax', vendor: 'minimax' }] })
  vi.mocked(providersApi.refreshPlanUsage).mockReset().mockResolvedValue(snapshot)
  vi.mocked(providersApi.linkPlanUsage).mockReset(); vi.mocked(providersApi.unlinkPlanUsage).mockReset()
})
const view = () => render(<MemoryRouter><ApiPlanUsagePanel /></MemoryRouter>)
it('automatically queries on entry and displays a measured zero', async () => {
  vi.mocked(providersApi.refreshPlanUsage).mockResolvedValue({ ...snapshot, windows: [{ ...snapshot.windows[0], used_pct: 0 }] })
  view()
  await screen.findByRole('heading', { name: 'My MiniMax' })
  await waitFor(() => expect(providersApi.refreshPlanUsage).toHaveBeenCalledWith('mini'))
  expect(await screen.findByRole('progressbar')).toHaveAttribute('aria-valuenow', '0')
})
it('clears the last reading on query failure', async () => {
  view()
  await screen.findByRole('heading', { name: 'My MiniMax' })
  await screen.findByRole('progressbar')
  await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh quota' })).toBeEnabled())
  vi.mocked(providersApi.refreshPlanUsage).mockRejectedValue(new Error('denied'))
  await userEvent.click(screen.getByRole('button', { name: 'Refresh quota' }))
  await screen.findByRole('alert')
  expect(screen.queryByRole('progressbar')).toBeNull()
})
it('discards an in-flight result when the active Space changes', async () => {
  let finish!: (value: typeof snapshot) => void
  vi.mocked(providersApi.refreshPlanUsage).mockReturnValue(new Promise(resolve => { finish = resolve }))
  const rendered = view()
  await screen.findByRole('heading', { name: 'My MiniMax' })
  await waitFor(() => expect(providersApi.refreshPlanUsage).toHaveBeenCalled())
  scope.activeSpaceId = 'space-2'
  vi.mocked(providersApi.planUsageProviders).mockResolvedValue({ items: [] })
  rendered.rerender(<MemoryRouter><ApiPlanUsagePanel /></MemoryRouter>)
  await waitFor(() => expect(screen.queryByRole('heading', { name: 'My MiniMax' })).toBeNull())
  await act(async () => finish(snapshot))
  expect(screen.queryByRole('progressbar')).toBeNull()
})

it('refreshes every account on entry and isolates one failed account', async () => {
  vi.mocked(providersApi.planUsageProviders).mockResolvedValue({ items: [
    { provider_id: 'broken', name: 'Broken', vendor: 'minimax' },
    { provider_id: 'mini', name: 'My MiniMax', vendor: 'minimax' },
  ] })
  vi.mocked(providersApi.refreshPlanUsage).mockImplementation(async id => {
    if (id === 'broken') throw new Error('unavailable')
    return snapshot
  })
  view()
  expect(await screen.findByRole('progressbar')).toHaveAttribute('aria-valuenow', '25')
  expect(screen.getByRole('alert')).toBeInTheDocument()
  expect(providersApi.refreshPlanUsage).toHaveBeenCalledTimes(2)
})
it('refreshes all accounts again when requested by the parent', async () => {
  const rendered = view()
  await screen.findByRole('progressbar')
  await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh quota' })).toBeEnabled())
  rendered.rerender(<MemoryRouter><ApiPlanUsagePanel refreshKey={1} /></MemoryRouter>)
  await waitFor(() => expect(providersApi.refreshPlanUsage).toHaveBeenCalledTimes(2))
})
it('queries fresh readings again after leaving and re-entering the page', async () => {
  const first = view()
  await screen.findByRole('progressbar')
  await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh quota' })).toBeEnabled())
  first.unmount()
  vi.mocked(providersApi.refreshPlanUsage).mockResolvedValue({ ...snapshot, windows: [{ ...snapshot.windows[0], used_pct: 30 }] })
  view()
  expect(await screen.findByRole('progressbar')).toHaveAttribute('aria-valuenow', '30')
  expect(providersApi.refreshPlanUsage).toHaveBeenCalledTimes(2)
})
it('queries at most three accounts at once and shows each as soon as it answers', async () => {
  vi.mocked(providersApi.planUsageProviders).mockResolvedValue({ items: ['a', 'b', 'c', 'd'].map(id => ({ provider_id: id, name: `Provider ${id}`, vendor: 'minimax' as const })) })
  const answers = new Map<string, () => void>()
  vi.mocked(providersApi.refreshPlanUsage).mockImplementation(id => new Promise(resolve => { answers.set(id, () => resolve({ ...snapshot, provider_id: id })) }))
  view()
  await waitFor(() => expect(providersApi.refreshPlanUsage).toHaveBeenCalledTimes(3))
  await act(async () => { answers.get('b')!() })
  expect(await screen.findByRole('progressbar')).toBeInTheDocument()
  await waitFor(() => expect(providersApi.refreshPlanUsage).toHaveBeenCalledTimes(4))
})

it('stops a finished card spinning while the rest of a bulk refresh continues', async () => {
  vi.mocked(providersApi.planUsageProviders).mockResolvedValue({ items: [
    { provider_id: 'mini', name: 'My MiniMax', vendor: 'minimax' },
    { provider_id: 'slow', name: 'Slow', vendor: 'minimax' },
  ] })
  let finish!: () => void
  vi.mocked(providersApi.refreshPlanUsage).mockImplementation(id => id === 'slow' ? new Promise(resolve => { finish = () => resolve({ ...snapshot, provider_id: 'slow' }) }) : Promise.resolve(snapshot))
  view()
  await screen.findByRole('progressbar')
  const icon = (name: string) => screen.getByRole('heading', { name }).parentElement!.querySelector('svg')!
  await waitFor(() => expect(icon('My MiniMax')).not.toHaveClass('animate-spin'))
  expect(icon('Slow')).toHaveClass('animate-spin')
  await act(async () => finish())
  await waitFor(() => expect(icon('Slow')).not.toHaveClass('animate-spin'))
})

const copy = (installation: string, state: 'linked' | 'unlinked' | 'unavailable', provider_id: string | null = null) =>
  ({ host_id: 'desk', host_name: 'Desk', runtime_key: 'acp_minimax_code', runtime_name: 'MiniMax Code', installation, state, provider_id })
const linksCard = () => screen.getByRole('heading', { name: 'CLI quota sources' }).closest('[aria-labelledby]') as HTMLElement

it('shares one plan reading with every linked CLI copy and queries the vendor once', async () => {
  const onPlanLinks = vi.fn()
  vi.mocked(providersApi.planUsageProviders).mockResolvedValue({ items: [{ provider_id: 'mini', name: 'My MiniMax', vendor: 'minimax' }],
    cli_copies: [copy('own', 'linked', 'mini'), { ...copy('own', 'linked', 'mini'), runtime_key: 'opencode', runtime_name: 'OpenCode' }, copy('managed:1', 'unavailable')] })
  render(<MemoryRouter><ApiPlanUsagePanel onPlanLinks={onPlanLinks} /></MemoryRouter>)
  const card = (await screen.findByRole('heading', { name: 'My MiniMax' })).closest('[id]') as HTMLElement
  expect(card).toHaveAttribute('id', 'api-plan-mini')
  expect(await within(card).findByRole('progressbar')).toHaveAttribute('aria-valuenow', '25')
  expect(within(card).getByText('Quota source for 2 CLI copies')).toBeInTheDocument()
  expect(within(card).getByText('Desk · OpenCode · own')).toBeInTheDocument()
  expect(screen.getAllByRole('progressbar')).toHaveLength(1)
  expect(providersApi.refreshPlanUsage).toHaveBeenCalledTimes(1)
  expect(within(linksCard()).getByText(/no longer available/)).toBeInTheDocument()
  expect(onPlanLinks).toHaveBeenLastCalledWith('space-1', {
    [JSON.stringify(['desk', 'acp_minimax_code', 'own'])]: { provider_id: 'mini', name: 'My MiniMax' },
    [JSON.stringify(['desk', 'opencode', 'own'])]: { provider_id: 'mini', name: 'My MiniMax' },
    [JSON.stringify(['desk', 'acp_minimax_code', 'managed:1'])]: null,
  })
})

it('links and unlinks explicitly, then rereads the list without another vendor query', async () => {
  vi.mocked(providersApi.planUsageProviders).mockResolvedValueOnce({ items: [{ provider_id: 'mini', name: 'My MiniMax', vendor: 'minimax' }], cli_copies: [copy('own', 'unlinked')] })
    .mockResolvedValueOnce({ items: [{ provider_id: 'mini', name: 'My MiniMax', vendor: 'minimax' }], cli_copies: [copy('own', 'linked', 'mini')] })
    .mockResolvedValueOnce({ items: [{ provider_id: 'mini', name: 'My MiniMax', vendor: 'minimax' }], cli_copies: [copy('own', 'unlinked')] })
  vi.mocked(providersApi.linkPlanUsage).mockResolvedValue({})
  vi.mocked(providersApi.unlinkPlanUsage).mockResolvedValue({})
  view()
  await screen.findByRole('progressbar')
  await waitFor(() => expect(within(linksCard()).getByRole('button', { name: 'Quota source for Desk · MiniMax Code · own' })).toBeEnabled())
  await userEvent.click(within(linksCard()).getByRole('button', { name: 'Quota source for Desk · MiniMax Code · own' }))
  await userEvent.click(screen.getByRole('option', { name: 'My MiniMax' }))
  expect(providersApi.linkPlanUsage).toHaveBeenCalledWith(expect.objectContaining({ host_id: 'desk', runtime_key: 'acp_minimax_code', installation: 'own' }), 'mini')
  expect(await screen.findByText('Quota source for 1 CLI copy')).toBeInTheDocument()
  await userEvent.click(within(linksCard()).getByRole('button', { name: 'Quota source for Desk · MiniMax Code · own' }))
  await userEvent.click(screen.getByRole('option', { name: 'No quota source' }))
  await waitFor(() => expect(screen.queryByText('Quota source for 1 CLI copy')).toBeNull())
  expect(providersApi.unlinkPlanUsage).toHaveBeenCalledTimes(1)
  expect(providersApi.refreshPlanUsage).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('progressbar')).toBeInTheDocument()
})

it('guides setup when there is no MiniMax plan connection and does not guess a source', async () => {
  vi.mocked(providersApi.planUsageProviders).mockResolvedValue({ items: [{ provider_id: 'kimi', name: 'Kimi', vendor: 'kimi' }], cli_copies: [copy('own', 'unlinked')] })
  view()
  await screen.findByRole('heading', { name: 'CLI quota sources' })
  expect(within(linksCard()).getByText(/add a MiniMax connection with your Token Plan key/)).toBeInTheDocument()
  expect(within(linksCard()).getByRole('button', { name: 'Quota source for Desk · MiniMax Code · own' })).toBeDisabled()
  expect(providersApi.linkPlanUsage).not.toHaveBeenCalled()
})

it('shows no link controls for an older control plane without CLI copies', async () => {
  view()
  await screen.findByRole('heading', { name: 'My MiniMax' })
  expect(screen.queryByRole('heading', { name: 'CLI quota sources' })).toBeNull()
})

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const mini = { provider_id: 'mini', name: 'My MiniMax', vendor: 'minimax' as const }
const sourceButton = () => within(linksCard()).getByRole('button', { name: 'Quota source for Desk · MiniMax Code · own' })

it('holds every list reload behind a slow link write, and a list read sent before the write never replaces the one after it', async () => {
  const onBusyChange = vi.fn()
  const write = deferred<unknown>(), early = deferred<{ items: typeof mini[]; cli_copies: ReturnType<typeof copy>[] }>()
  vi.mocked(providersApi.planUsageProviders).mockResolvedValueOnce({ items: [mini], cli_copies: [copy('own', 'unlinked')] })
    .mockReturnValueOnce(early.promise)
    .mockResolvedValueOnce({ items: [mini], cli_copies: [copy('own', 'linked', 'mini')] })
  vi.mocked(providersApi.linkPlanUsage).mockReturnValue(write.promise as never)
  const rendered = render(<MemoryRouter><ApiPlanUsagePanel onBusyChange={onBusyChange} /></MemoryRouter>)
  await screen.findByRole('progressbar')
  await waitFor(() => expect(sourceButton()).toBeEnabled())
  await userEvent.click(sourceButton())
  await userEvent.click(screen.getByRole('option', { name: 'My MiniMax' }))
  // While the write runs: no reload, no per-card refresh, and the parent sees the panel busy.
  expect(screen.getByRole('button', { name: 'Refresh API quotas' })).toBeDisabled()
  expect(screen.getByRole('button', { name: 'Refresh quota' })).toBeDisabled()
  await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(true))
  // A refresh that slipped in anyway reads the list before the write lands...
  rendered.rerender(<MemoryRouter><ApiPlanUsagePanel refreshKey={1} onBusyChange={onBusyChange} /></MemoryRouter>)
  await waitFor(() => expect(providersApi.planUsageProviders).toHaveBeenCalledTimes(2))
  await act(async () => write.resolve({}))
  await waitFor(() => expect(providersApi.planUsageProviders).toHaveBeenCalledTimes(3))
  expect(await screen.findByText('Quota source for 1 CLI copy')).toBeInTheDocument()
  // ...and its answer, arriving last, is not adopted over the read made after the write.
  await act(async () => early.resolve({ items: [mini], cli_copies: [copy('own', 'unlinked')] }))
  expect(screen.getByText('Quota source for 1 CLI copy')).toBeInTheDocument()
  await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(false))
})

it('shows nothing of the previous Space while the next one loads and ignores its late answers, writes and switch-backs', async () => {
  const onPlanLinks = vi.fn()
  const write = deferred<unknown>(), second = deferred<{ items: typeof mini[]; cli_copies: ReturnType<typeof copy>[] }>(), back = deferred<{ items: typeof mini[]; cli_copies: ReturnType<typeof copy>[] }>()
  vi.mocked(providersApi.planUsageProviders).mockResolvedValueOnce({ items: [mini], cli_copies: [copy('own', 'linked', 'mini')] })
    .mockReturnValueOnce(second.promise).mockReturnValueOnce(back.promise)
  vi.mocked(providersApi.unlinkPlanUsage).mockReturnValue(write.promise as never)
  const panel = () => <MemoryRouter><ApiPlanUsagePanel onPlanLinks={onPlanLinks} /></MemoryRouter>
  const rendered = render(panel())
  await screen.findByText('Quota source for 1 CLI copy')
  await waitFor(() => expect(sourceButton()).toBeEnabled())
  await userEvent.click(sourceButton())
  await userEvent.click(screen.getByRole('option', { name: 'No quota source' }))
  scope.activeSpaceId = 'space-2'
  rendered.rerender(panel())
  // The next Space's list is still on its way: the old one is gone, not carried over.
  expect(screen.queryByRole('heading', { name: 'My MiniMax' })).toBeNull()
  expect(screen.queryByRole('heading', { name: 'CLI quota sources' })).toBeNull()
  expect(onPlanLinks).toHaveBeenLastCalledWith('space-2', {})
  // The first Space's write settles: no reread for it lands here, and its outcome is not shown.
  await act(async () => write.reject(new Error('late')))
  expect(providersApi.planUsageProviders).toHaveBeenCalledTimes(2)
  expect(screen.queryByRole('alert')).toBeNull()
  // Switching back before space-2 answers: its late answer is dropped.
  scope.activeSpaceId = 'space-1'
  rendered.rerender(panel())
  await act(async () => second.resolve({ items: [{ provider_id: 'other', name: 'Other plan', vendor: 'minimax' }], cli_copies: [copy('own', 'unlinked')] }))
  expect(screen.queryByRole('heading', { name: 'Other plan' })).toBeNull()
  await act(async () => back.resolve({ items: [mini], cli_copies: [copy('own', 'unlinked')] }))
  expect(await screen.findByRole('heading', { name: 'My MiniMax' })).toBeInTheDocument()
  expect(screen.queryByText('Quota source for 1 CLI copy')).toBeNull()
  expect(onPlanLinks).toHaveBeenLastCalledWith('space-1', {})
})
