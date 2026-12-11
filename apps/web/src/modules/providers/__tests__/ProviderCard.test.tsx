import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { providersApi, type ModelProviderOut, type ProviderVendorOut } from '../../../api/client'
import i18n from '../../../i18n'
import ProviderCard from '../components/ProviderCard'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('../../../api/client', () => ({
  networkProfilesApi: { list: vi.fn(async () => [{ id: 'fixture-profile', name: 'Fixture profile', enabled: true }]) },
  providersApi: {
    patch: vi.fn(), grant: vi.fn(),
    models: vi.fn(async () => ({ models: ['gpt-4o', 'gpt-4.1'], source: 'live' })),
  },
}))

const vendors: ProviderVendorOut[] = [{
  id: 'openai', display_name: 'OpenAI', protocol: 'openai', supports_chat: true, supports_structured_output: true,
  supports_embedding: true, supports_rerank: false, default_base_url: null, api_key_required: true,
  subscription_only: false, self_hostable: false,
}]

const provider: ModelProviderOut = {
  id: 'provider-1', space_id: 'space-1', name: 'Team OpenAI', provider_type: 'openai',
  base_url: 'https://api.openai.com/v1', deployment: 'cloud', network_profile_id: null,
  claude_compatible_base_url: null, openai_compatible_base_url: null, default_model: 'gpt-4o',
  available_models: ['gpt-4o'], enabled: false, is_default: true, has_api_key: true, manageable: true,
  created_at: '2026-10-01T00:00:00.000Z', updated_at: '2026-10-01T00:00:00.000Z',
}

function renderCard() {
  return render(
    <ProviderCard
      config={provider}
      vendors={vendors}
      spaces={[{ id: 'space-2', name: 'Lab' } as never]}
      onDelete={vi.fn()}
      onTest={vi.fn()}
      onPatched={vi.fn()}
    />,
  )
}

afterEach(async () => { await i18n.changeLanguage('en') })

describe('ProviderCard', () => {
  it('preserves a binding outside the network profile list until Direct is chosen', async () => {
    const config = { ...provider, network_profile_id: 'missing-profile' }
    vi.mocked(providersApi.patch).mockResolvedValueOnce(config).mockResolvedValueOnce({ ...config, network_profile_id: null })
    render(<ProviderCard config={config} vendors={vendors} spaces={[]} onDelete={vi.fn()} onTest={vi.fn()} onPatched={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const network = screen.getByRole('button', { name: 'Network' })
    await waitFor(() => expect(network).toHaveTextContent('Network profile unavailable'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => {
      const [id, body] = vi.mocked(providersApi.patch).mock.lastCall ?? []
      expect(id).toBe(config.id)
      expect(body).toMatchObject({ name: config.name })
      expect(body).not.toHaveProperty('network_profile_id')
    })

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const reopened = screen.getByRole('button', { name: 'Network' })
    await waitFor(() => expect(reopened).toBeEnabled())
    fireEvent.click(reopened)
    fireEvent.click(await screen.findByRole('option', { name: 'Direct' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(providersApi.patch).toHaveBeenLastCalledWith(
      config.id, expect.objectContaining({ network_profile_id: null }),
    ))
  })

  it('labels the card, its capabilities and its edit form', () => {
    renderCard()
    expect(screen.getByText('Default')).toBeInTheDocument()
    expect(screen.getByText('Disabled')).toBeInTheDocument()
    expect(screen.getByText('API key set')).toBeInTheDocument()
    expect(screen.getByText('Chat')).toBeInTheDocument()
    expect(screen.getByText('direct')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete provider' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.getByPlaceholderText('Replace API key (optional)')).toBeInTheDocument()
    expect(screen.getByText('Default chat model')).toBeInTheDocument()
  })

  it.each(['gpt-4.1', 'Default'])('saves %s from the provider model list', async choice => {
    vi.mocked(providersApi.patch).mockResolvedValueOnce(provider)
    renderCard()
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(providersApi.models).toHaveBeenCalledWith(provider.id, true)
    fireEvent.click(screen.getByRole('button', { name: 'Default chat model' }))
    fireEvent.click(await screen.findByRole('option', { name: choice }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(providersApi.patch).toHaveBeenLastCalledWith(provider.id,
      expect.objectContaining({ default_model: choice === 'Default' ? null : choice })))
  })

  it('discards every cancelled field and reopens from the latest saved provider', async () => {
    const props = {
      vendors: [{ ...vendors[0], self_hostable: true }],
      spaces: [], onDelete: vi.fn(), onTest: vi.fn(), onPatched: vi.fn(),
    }
    const card = render(<ProviderCard {...props} config={provider} initialEditing />)
    const button = (name: string) => screen.getByRole('button', { name })
    const change = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } })

    fireEvent.click(button('Default chat model'))
    fireEvent.click(await screen.findByRole('option', { name: 'gpt-4.1' }))
    for (const field of ['Name', 'Base URL', 'Claude-compatible URL', 'OpenAI-compatible URL', 'Replace API key (optional)']) {
      change(screen.getByPlaceholderText(field), 'discarded-fixture')
    }
    change(screen.getByLabelText('Deployment'), 'trusted_local')
    const network = screen.getByRole('button', { name: 'Network' })
    await waitFor(() => expect(network).toBeEnabled())
    fireEvent.click(network)
    fireEvent.click(await screen.findByRole('option', { name: 'Fixture profile' }))
    expect(network).toHaveTextContent('Fixture profile')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Enabled' }))
    fireEvent.click(button('Cancel'))

    const saved = {
      ...provider, name: 'Saved fixture', base_url: 'https://fixture.invalid/v1',
      claude_compatible_base_url: 'https://fixture.invalid/claude',
      openai_compatible_base_url: 'https://fixture.invalid/openai',
    }
    card.rerender(<ProviderCard {...props} config={saved} />)
    fireEvent.click(button('Edit'))
    expect(screen.getByPlaceholderText('Name')).toHaveValue(saved.name)
    expect(screen.getByPlaceholderText('Replace API key (optional)')).toHaveValue('')
    expect(button('Default chat model')).toHaveTextContent('gpt-4o')
    change(screen.getByPlaceholderText('Name'), 'Renamed fixture')
    vi.mocked(providersApi.patch).mockResolvedValueOnce(saved)
    fireEvent.click(button('Save'))
    await waitFor(() => expect(props.onPatched).toHaveBeenCalledWith(saved))
    expect(providersApi.patch).toHaveBeenLastCalledWith(saved.id, {
      name: 'Renamed fixture', base_url: saved.base_url, default_model: saved.default_model,
      claude_compatible_base_url: saved.claude_compatible_base_url, openai_compatible_base_url: saved.openai_compatible_base_url,
      deployment: 'cloud', enabled: false, api_key: undefined,
    })
  })

  it('reads in Chinese, keeping the provider and model names as written', async () => {
    await i18n.changeLanguage('zh-CN')
    renderCard()
    expect(screen.getByText('Team OpenAI')).toBeInTheDocument()
    expect(screen.getByText('默认')).toBeInTheDocument()
    expect(screen.getByText('已停用')).toBeInTheDocument()
    expect(screen.getByText('已设置 API 密钥')).toBeInTheDocument()
    expect(screen.getByText('对话')).toBeInTheDocument()
    expect(screen.getByText('直连')).toBeInTheDocument()
    expect(screen.getByRole('option', { name: '授权给空间…' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '删除提供方' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    expect(screen.getByPlaceholderText('替换 API 密钥（可选）')).toBeInTheDocument()
    expect(screen.getByText('默认对话模型')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '默认对话模型' })).toHaveTextContent('gpt-4o')
  })
})
