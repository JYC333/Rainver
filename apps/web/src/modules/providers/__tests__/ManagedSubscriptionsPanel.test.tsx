import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { providersApi, type ModelProviderOut } from '../../../api/client'
import ManagedSubscriptionsPanel from '../components/ManagedSubscriptionsPanel'

vi.mock('../../../api/client', async importOriginal => {
  const original = await importOriginal<typeof import('../../../api/client')>()
  return {
    ...original,
    providersApi: {
      ...original.providersApi,
      refreshSubscriptionQuota: vi.fn(),
      disconnectSubscription: vi.fn(),
      sendSubscriptionLoginInput: vi.fn(),
      subscriptionLoginStream: vi.fn(),
    },
  }
})

const codexProvider = {
  id: 'provider-codex',
  space_id: 'space-1',
  name: 'OpenAI Codex subscription',
  provider_type: 'openai_codex',
  base_url: 'https://chatgpt.com/backend-api',
  deployment: 'cloud',
  network_profile_id: null,
  claude_compatible_base_url: null,
  openai_compatible_base_url: null,
  default_model: 'gpt-5.6-sol',
  available_models: ['gpt-5.6-sol'],
  enabled: true,
  is_default: false,
  has_api_key: false,
  has_subscription: true,
  subscription_type: 'openai_codex',
  subscription_quota: {
    available: true,
    session_pct: 12,
    session_resets: null,
    week_pct: 34,
    week_resets: null,
    checked_at: '2026-08-14T00:00:00.000Z',
    error: null,
  },
  created_at: '2026-08-14T00:00:00.000Z',
  updated_at: '2026-08-14T00:00:00.000Z',
} satisfies ModelProviderOut

describe('ManagedSubscriptionsPanel', () => {
  it('shows Codex connection and quota without presenting OAuth secrets', () => {
    render(
      <ManagedSubscriptionsPanel
        providers={[codexProvider]}
        isInstanceAdmin
        onChanged={() => {}}
        onDisconnected={() => {}}
        onInterrupted={() => {}}
      />,
    )

    expect(screen.getByText('OpenAI Codex (ChatGPT Plus / Pro)')).toBeInTheDocument()
    expect(screen.getByText(/5h: 12% · week: 34%/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Refresh quota for OpenAI Codex subscription' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Disconnect OpenAI Codex subscription' })).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/access|refresh secret/i)
  })

  it('does not offer connect controls to a non-admin', () => {
    render(
      <ManagedSubscriptionsPanel
        providers={[]}
        isInstanceAdmin={false}
        onChanged={() => {}}
        onDisconnected={() => {}}
        onInterrupted={() => {}}
      />,
    )

    expect(screen.getByText(/requires the configured instance admin/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Connect' })).not.toBeInTheDocument()
  })

  it.each([
    ['anthropic', 0, { type: 'auth_url', url: 'https://claude.ai/oauth/authorize?state=synthetic' }, 'Open authorization page', 'https://claude.ai/oauth/authorize?state=synthetic'],
    ['openai_codex', 1, { type: 'device_code', userCode: 'WXYZ-12345', verificationUri: 'https://auth.openai.com/codex/device' }, 'https://auth.openai.com/codex/device', 'https://auth.openai.com/codex/device'],
  ] as const)('keeps the %s page reachable after later events, with the window blocked, until the attempt ends', async (_type, index, first, name, href) => {
    const opened = vi.fn(() => null)
    vi.stubGlobal('open', opened)
    let finish = () => {}
    vi.mocked(providersApi.subscriptionLoginStream).mockImplementation(async function* () {
      yield first
      yield { type: 'prompt', promptType: 'manual_code', message: 'Paste the code' }
      await new Promise<void>(resolve => { finish = resolve })
      yield { type: 'progress', message: 'Exchanging…' }
      await new Promise<void>(resolve => { finish = resolve })
    })
    try {
      render(<ManagedSubscriptionsPanel providers={[]} isInstanceAdmin onChanged={() => {}} onDisconnected={() => {}} onInterrupted={() => {}} />)
      fireEvent.click(screen.getAllByRole('button', { name: 'Connect' })[index]!)
      expect(await screen.findByPlaceholderText('Paste redirect URL or code')).toBeInTheDocument()
      expect(screen.getByRole('link', { name })).toHaveAttribute('href', href)
      expect(opened).toHaveBeenCalledTimes(first.type === 'auth_url' ? 1 : 0)
      finish()
      expect(await screen.findByText('Exchanging…')).toBeInTheDocument()
      expect(screen.getByRole('link', { name })).toBeInTheDocument()
      finish()
      await waitFor(() => expect(screen.queryByRole('link', { name })).toBeNull())
    } finally { vi.unstubAllGlobals() }
  })

  it('closes the login stream when the panel goes away, so the server session ends with it', async () => {
    let signal: AbortSignal | undefined
    vi.mocked(providersApi.subscriptionLoginStream).mockImplementation(async function* (_type, abort?: AbortSignal) {
      signal = abort
      yield { type: 'progress', message: 'Waiting for the browser…' }
      await new Promise<void>(resolve => abort?.addEventListener('abort', () => resolve(), { once: true }))
    })
    const view = render(
      <ManagedSubscriptionsPanel providers={[]} isInstanceAdmin onChanged={() => {}} onDisconnected={() => {}} onInterrupted={() => {}} />,
    )

    fireEvent.click(screen.getAllByRole('button', { name: 'Connect' })[0]!)
    await waitFor(() => expect(providersApi.subscriptionLoginStream).toHaveBeenCalled())
    expect(signal).toBeInstanceOf(AbortSignal)
    view.unmount()
    expect(signal?.aborted).toBe(true)
  })

  describe('with several accounts', () => {
    const second = { ...codexProvider, id: 'provider-second', name: 'Work account', created_at: '2026-09-01T00:00:00.000Z', subscription_quota: { ...codexProvider.subscription_quota, session_pct: 77 } } satisfies ModelProviderOut
    const show = (providers: ModelProviderOut[], handlers: { onChanged?: (p: ModelProviderOut) => void; onDisconnected?: (p: ModelProviderOut) => void; onInterrupted?: () => void } = {}) => render(
      <ManagedSubscriptionsPanel providers={providers} isInstanceAdmin onChanged={() => {}} onDisconnected={() => {}} onInterrupted={() => {}} {...handlers} />,
    )
    const rows = () => within(screen.getByRole('list', { name: /OpenAI Codex/ })).getAllByRole('listitem')

    it('shows each account in the order it was added, with its own quota and actions', async () => {
      const onChanged = vi.fn(), onDisconnected = vi.fn()
      vi.mocked(providersApi.refreshSubscriptionQuota).mockResolvedValue(second)
      const off = { ...second, enabled: false, has_subscription: false, subscription_quota: null }
      vi.mocked(providersApi.disconnectSubscription).mockResolvedValue(off)
      show([second, codexProvider], { onChanged, onDisconnected })
      expect(rows().map(row => row.textContent)).toEqual([expect.stringContaining('5h: 12%'), expect.stringContaining('5h: 77%')])
      fireEvent.click(screen.getByRole('button', { name: 'Refresh quota for Work account' }))
      await waitFor(() => expect(onChanged).toHaveBeenCalledWith(second))
      expect(providersApi.refreshSubscriptionQuota).toHaveBeenCalledWith('provider-second')
      fireEvent.click(screen.getByRole('button', { name: 'Disconnect Work account' }))
      await waitFor(() => expect(onDisconnected).toHaveBeenCalledWith(off))
      expect(providersApi.disconnectSubscription).toHaveBeenCalledWith('provider-second')
    })

    it('keeps a disconnected account to sign in again, and does not call a disabled one connected', () => {
      show([{ ...codexProvider, enabled: false, has_subscription: false, subscription_quota: null }, { ...second, enabled: false }])
      expect(within(rows()[0]!).getByText('Not connected')).toBeInTheDocument()
      expect(within(rows()[0]!).getAllByRole('button').map(button => button.textContent)).toEqual(['Reconnect'])
      expect(within(rows()[1]!).getByText('Disabled')).toBeInTheDocument()
      expect(within(rows()[1]!).getAllByRole('button').map(button => button.textContent)).toEqual(['Reconnect', 'Disconnect'])
    })

    it.each([['Reconnect Work account', 'provider-second'], ['Add account', 'new']])('%s signs in that target and can be cancelled, then rereads the list', async (name, target) => {
      const onInterrupted = vi.fn()
      vi.mocked(providersApi.subscriptionLoginStream).mockImplementation(async function* (_type, abort?: AbortSignal) {
        yield { type: 'progress', message: 'Waiting…' }
        await new Promise<void>((_resolve, reject) => abort?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
      })
      show([codexProvider, second], { onInterrupted })
      fireEvent.click(screen.getByRole('button', { name }))
      expect(vi.mocked(providersApi.subscriptionLoginStream).mock.lastCall).toEqual(['openai_codex', expect.any(AbortSignal), target])
      expect(await screen.findByText('Waiting…')).toBeInTheDocument()
      // One sign-in at a time: no other account can be changed under it.
      expect(screen.getByRole('button', { name: 'Disconnect Work account' })).toBeDisabled()
      fireEvent.click(screen.getByRole('button', { name: 'Cancel sign-in' }))
      await waitFor(() => expect(onInterrupted).toHaveBeenCalledTimes(1))
      expect(screen.getByRole('button', { name: 'Disconnect Work account' })).toBeEnabled()
    })

    it('does not reread after a sign-in the server answered', async () => {
      const onChanged = vi.fn(), onInterrupted = vi.fn()
      vi.mocked(providersApi.subscriptionLoginStream).mockImplementation(async function* () { yield { type: 'connected', provider: second } })
      show([codexProvider], { onChanged, onInterrupted })
      fireEvent.click(screen.getByRole('button', { name: 'Add account' }))
      await waitFor(() => expect(onChanged).toHaveBeenCalledWith(second))
      await waitFor(() => expect(screen.getByRole('button', { name: 'Add account' })).toBeEnabled())
      expect(onInterrupted).not.toHaveBeenCalled()
    })
  })
})
