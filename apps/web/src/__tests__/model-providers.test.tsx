import type { ProviderVendorOut } from '../api/client'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { toast } from 'sonner'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const { listMock, presetsMock, vendorsMock, createMock, createFromPresetMock, getRuntimeDefaultMock, setRuntimeDefaultMock, quotaPolicyMock, updateQuotaPolicyMock, activeSpace, executionTargetsMock, usableMock } = vi.hoisted(() => ({
  executionTargetsMock: vi.fn(),
  usableMock: vi.fn(),
  listMock: vi.fn(),
  presetsMock: vi.fn(),
  vendorsMock: vi.fn(),
  createMock: vi.fn(),
  createFromPresetMock: vi.fn(),
  getRuntimeDefaultMock: vi.fn(),
  setRuntimeDefaultMock: vi.fn(),
  quotaPolicyMock: vi.fn(),
  updateQuotaPolicyMock: vi.fn(),
  activeSpace: { id: 'personal-1', name: 'My Personal' },
}))

vi.mock('../api/client', () => ({
  agentsApi: {
    getSpaceRuntimeDefault: getRuntimeDefaultMock,
    setSpaceRuntimeDefault: setRuntimeDefaultMock,
  },
  authApi: { mySpaces: vi.fn().mockResolvedValue([{ id: 'personal-1', name: 'My Personal', type: 'personal', role: 'owner' }]) },
  acpAgentsApi: { registry: vi.fn().mockResolvedValue({ items: [] }), list: vi.fn().mockResolvedValue({ items: [] }) },
  hostsApi: { list: vi.fn().mockResolvedValue({ items: [] }), listRuntimeDefinitions: vi.fn().mockResolvedValue({ items: [] }), executionTargets: executionTargetsMock },
  providersApi: { list: listMock, usable: usableMock, presets: presetsMock, vendors: vendorsMock, create: createMock, createFromPreset: createFromPresetMock, delete: vi.fn(), test: vi.fn(), patch: vi.fn(), grant: vi.fn(), models: vi.fn().mockResolvedValue({ models: [], source: 'configured' }), subscriptionQuotaPolicy: quotaPolicyMock, updateSubscriptionQuotaPolicy: updateQuotaPolicyMock },
}))

vi.mock('../contexts/SpaceContext', () => ({
  useSpace: () => ({ activeSpaceId: activeSpace.id, activeSpaceName: activeSpace.name }),
}))

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ currentUser: { id: 'user-1', is_instance_admin: true } }),
}))

import ModelProvidersPage from '../modules/providers/ModelProvidersPage'
import { providersApi } from '../api/client'

const EMPTY = /no model providers configured/i

const provider = {
  id: 'p1', space_id: 'personal-1', name: 'My OpenAI', provider_type: 'openai',
  base_url: 'https://api.openai.com/v1', claude_compatible_base_url: null, openai_compatible_base_url: 'https://api.openai.com/v1', default_model: 'gpt-4o', available_models: ['gpt-4o'],
  enabled: true, is_default: true, has_api_key: true, created_at: '', updated_at: '',
}

const providerPresets = [
  {
    id: 'cohere_embedding',
    mode: 'embedding',
    label: 'Cohere Embed',
    name: 'Cohere Embeddings',
    provider_type: 'cohere',
    base_url: 'https://api.cohere.com',
    default_model: 'embed-v4.0',
    available_models: ['embed-v4.0'],
    embedding_dimensions: 1536,
    embedding_dimension_options: [1536, 1024, 512, 256],
    api_key_required: true,
    task: 'retrieval_embedding',
  },
  {
    id: 'cohere_rerank',
    mode: 'rerank',
    label: 'Cohere Rerank',
    name: 'Cohere Rerank',
    provider_type: 'cohere',
    base_url: 'https://api.cohere.com',
    default_model: 'rerank-v4.0-pro',
    available_models: ['rerank-v4.0-pro'],
    embedding_dimensions: null,
    embedding_dimension_options: [],
    api_key_required: true,
    task: 'retrieval_rerank',
  },
  ...[
    { id: 'minimax', name: 'MiniMax (CN)', origin: 'https://api.minimax.cn' },
    { id: 'minimax_global', name: 'MiniMax (Global)', origin: 'https://api.minimax.io' },
  ].map(({ id, name, origin }) => ({
    id, mode: 'chat', label: name, name, provider_type: 'minimax',
    base_url: origin + '/anthropic',
    claude_compatible_base_url: origin + '/anthropic',
    openai_compatible_base_url: origin + '/v1',
    default_model: 'MiniMax-M3',
    available_models: ['MiniMax-M4', 'MiniMax-M3'],
    embedding_dimensions: null,
    embedding_dimension_options: [],
    api_key_required: true,
    task: null,
  })),
]

const providerVendors = [
  { id: 'openai', display_name: 'OpenAI', protocol: 'openai_completions', supports_chat: true, supports_structured_output: true, supports_embedding: true, supports_rerank: false, default_base_url: 'https://api.openai.com/v1', api_key_required: true, subscription_only: false, self_hostable: false },
  { id: 'openai_codex', display_name: 'OpenAI Codex (ChatGPT subscription)', protocol: 'openai_codex_responses', supports_chat: true, supports_structured_output: true, supports_embedding: false, supports_rerank: false, default_base_url: 'https://chatgpt.com/backend-api', api_key_required: false, subscription_only: true, self_hostable: false },
  { id: 'deepseek', display_name: 'DeepSeek', protocol: 'openai_completions', supports_chat: true, supports_structured_output: true, supports_embedding: false, supports_rerank: false, default_base_url: 'https://api.deepseek.com', api_key_required: true, subscription_only: false, self_hostable: false },
  { id: 'anthropic', display_name: 'Anthropic', protocol: 'anthropic_messages', supports_chat: true, supports_structured_output: true, supports_embedding: false, supports_rerank: false, default_base_url: 'https://api.anthropic.com', api_key_required: true, subscription_only: false, self_hostable: false },
  { id: 'minimax', display_name: 'MiniMax', protocol: 'anthropic_messages', supports_chat: true, supports_structured_output: true, supports_embedding: false, supports_rerank: false, default_base_url: null, api_key_required: true, subscription_only: false, self_hostable: false },
  { id: 'ollama', display_name: 'Ollama', protocol: 'openai_completions', supports_chat: true, supports_structured_output: true, supports_embedding: true, supports_rerank: false, default_base_url: 'http://localhost:11434', api_key_required: false, subscription_only: false, self_hostable: true },
  { id: 'openai_compatible', display_name: 'OpenAI-compatible endpoint', protocol: 'openai_completions', supports_chat: true, supports_structured_output: true, supports_embedding: true, supports_rerank: false, default_base_url: null, api_key_required: false, subscription_only: false, self_hostable: false },
  { id: 'cohere', display_name: 'Cohere', protocol: 'cohere_v2', supports_chat: false, supports_structured_output: false, supports_embedding: true, supports_rerank: true, default_base_url: 'https://api.cohere.com', api_key_required: true, subscription_only: false, self_hostable: false },
  { id: 'zeroentropy', display_name: 'ZeroEntropy', protocol: 'zeroentropy', supports_chat: false, supports_structured_output: false, supports_embedding: true, supports_rerank: true, default_base_url: 'https://api.zeroentropy.dev/v1', api_key_required: true, subscription_only: false, self_hostable: false },
] satisfies ProviderVendorOut[]

describe('ModelProvidersPage — open add form takes over the view', () => {
  beforeEach(() => {
    activeSpace.id = 'personal-1'
    activeSpace.name = 'My Personal'
    listMock.mockReset()
    presetsMock.mockReset()
    vendorsMock.mockReset()
    createMock.mockReset()
    createFromPresetMock.mockReset()
    getRuntimeDefaultMock.mockReset().mockResolvedValue(null)
    executionTargetsMock.mockResolvedValue({ targets: [] })
    usableMock.mockReset().mockResolvedValue([provider])
    vi.mocked(providersApi.models).mockResolvedValue({ models: ['gpt-4o'], source: 'configured' } as never)
    setRuntimeDefaultMock.mockReset()
    quotaPolicyMock.mockResolvedValue({ warn_pct: 70, reserve_pct: 85 })
    updateQuotaPolicyMock.mockReset()
    presetsMock.mockResolvedValue(providerPresets)
    // The vendor registry is the server's; the page reads it rather than
    // holding its own copy of which vendors can chat, embed, or rerank.
    vendorsMock.mockResolvedValue(providerVendors)
  })

  it('shows the empty-state when there are no providers and the form is closed', async () => {
    listMock.mockResolvedValue([])
    render(<ModelProvidersPage />)
    expect(await screen.findByText(EMPTY)).toBeInTheDocument()
  })

  it('ignores a Provider save from the previous Space even when the new Space lists the same ID', async () => {
    listMock.mockResolvedValueOnce([provider])
    let finishSave!: (value: typeof provider) => void
    vi.mocked(providersApi.patch).mockImplementationOnce(() => new Promise(resolve => {
      finishSave = resolve as typeof finishSave
    }))
    const page = render(<ModelProvidersPage />)
    await screen.findByRole('heading', { name: 'My OpenAI' })
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(finishSave).toBeDefined())

    listMock.mockResolvedValueOnce([{ ...provider, name: 'Team OpenAI', space_id: 'team-2' }])
    activeSpace.id = 'team-2'
    page.rerender(<ModelProvidersPage />)
    await screen.findByRole('heading', { name: 'Team OpenAI' })
    await act(async () => finishSave({ ...provider, name: 'Late Home save' }))
    expect(screen.getByRole('heading', { name: 'Team OpenAI' })).toBeVisible()
    expect(screen.queryByText('Late Home save')).not.toBeInTheDocument()
  })

  it('saves an explicit OpenCode default for future Agent Profiles', async () => {
    listMock.mockResolvedValue([provider])
    setRuntimeDefaultMock.mockResolvedValue({
      space_id: 'personal-1',
      runtime_key: 'opencode',
      backend_mode: 'model_provider',
      model_provider_id: provider.id,
      model_name: provider.default_model,
      state: 'ready',
      state_reason: null,
    })
    render(<ModelProvidersPage />)
    await screen.findByRole('heading', { name: 'My OpenAI' })

    fireEvent.click(await screen.findByRole('button', { name: 'Model source' }))
    fireEvent.click(screen.getByRole('option', { name: /My OpenAI/ }))
    expect(screen.getByRole('button', { name: 'Save for new Agents' })).toBeDisabled()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Model' })).toHaveTextContent(provider.default_model))
    fireEvent.click(screen.getByRole('button', { name: 'Save for new Agents' }))

    await waitFor(() => expect(setRuntimeDefaultMock).toHaveBeenCalledWith({
      runtime_key: 'opencode',
      backend_mode: 'model_provider',
      model_provider_id: provider.id,
      model_name: provider.default_model,
    }))
  })

  it('recommends a service where the built-in Host cannot share a login, and names its real version\'s free models', async () => {
    listMock.mockResolvedValue([provider])
    executionTargetsMock.mockResolvedValue({ targets: [{
      host_id: 'h', host_name: 'Server Runtime', host_kind: 'server', host_online: true, locations: [], managed_workspace_available: true,
      runtimes: [{ runtime_key: 'opencode', display_name: 'OpenCode', installations: [{ id: 'managed', version: '2.1.0', logged_in: null, login_unshareable: true, native_model_count: 3 }] }],
    }] })
    render(<ModelProvidersPage />)
    expect(await screen.findByText(/Recommended: use a model service.*only the 3 models/)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Model source' })).toHaveTextContent('Models on Server Runtime that need no sign-in')
    expect(screen.getByText(/Existing Agents and conversations do not change/)).toBeVisible()
  })

  it('moves the Space\'s subscription quota lines, and refuses a warning line above the reserve line', async () => {
    listMock.mockResolvedValue([])
    updateQuotaPolicyMock.mockResolvedValue({ warn_pct: 60, reserve_pct: 90 })
    render(<ModelProvidersPage />)
    const warn = await screen.findByLabelText('Warning line percent')
    expect(warn).toHaveValue(70)
    expect(screen.getByLabelText('Reserve line percent')).toHaveValue(85)

    fireEvent.change(warn, { target: { value: '95' } })
    expect(screen.getByRole('alert')).toHaveTextContent('not above the reserve line')
    expect(screen.getByRole('button', { name: 'Save quota lines' })).toBeDisabled()

    fireEvent.change(warn, { target: { value: '60' } })
    fireEvent.change(screen.getByLabelText('Reserve line percent'), { target: { value: '90' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save quota lines' }))
    await waitFor(() => expect(updateQuotaPolicyMock).toHaveBeenCalledWith({ warn_pct: 60, reserve_pct: 90 }))
  })

  it('hides the empty-state while the add form is open', async () => {
    listMock.mockResolvedValue([])
    render(<ModelProvidersPage />)
    await screen.findByText(EMPTY)
    fireEvent.click(screen.getByRole('button', { name: /add chat provider/i }))
    // The form is open now; the "no providers" notice must not also be shown.
    expect(screen.queryByText(EMPTY)).toBeNull()
    expect(screen.getByText(/set as default provider/i)).toBeInTheDocument()
  })

  it('hides the existing provider list while the add form is open', async () => {
    listMock.mockResolvedValue([provider])
    render(<ModelProvidersPage />)
    expect(await screen.findByRole('heading', { name: 'My OpenAI' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /add chat provider/i }))
    // Existing providers are not shown mid-add — not in a card, and not as an
    // option of the runtime-default picker either.
    expect(screen.queryByText('My OpenAI')).toBeNull()
    expect(screen.queryByLabelText('Model source for new Agents')).toBeNull()
  })

  it('shows a repair state, and writes nothing, when the saved default Provider is gone', async () => {
    // A deleted or disabled Provider must produce a visible
    // repair state for future provisioning, never a silent native fallback.
    listMock.mockResolvedValue([])
    // The server derives the repair state from the grant ∧ enabled join that
    // Profile admission uses; the page must render that, not its own guess.
    getRuntimeDefaultMock.mockResolvedValue({
      space_id: 'personal-1',
      runtime_key: 'opencode',
      backend_mode: 'model_provider',
      model_provider_id: 'gone-1',
      model_name: 'gpt-4o',
      state: 'needs_repair',
      state_reason: 'The selected ModelProvider is no longer enabled or granted to this Space',
    })
    render(<ModelProvidersPage />)

    expect(await screen.findByText(/new Agents cannot be created from this choice/)).toBeVisible()
    expect(await screen.findByRole('button', { name: 'Model source' })).toHaveTextContent(/no longer available/)
    expect(setRuntimeDefaultMock).not.toHaveBeenCalled()
  })

  it('keeps the Providers list readable when the runtime default fails to load', async () => {
    // One failing call must not reject the page's fan-out and blank the
    // Providers list. The card reports its own failure and offers a retry.
    // Nothing is saved over a template nobody could read.
    listMock.mockResolvedValue([provider])
    getRuntimeDefaultMock.mockRejectedValueOnce(new Error('runtime default unavailable'))
    render(<ModelProvidersPage />)

    expect(await screen.findByRole('heading', { name: 'My OpenAI' })).toBeInTheDocument()
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('runtime default unavailable')
    expect(screen.queryByRole('button', { name: 'Save for new Agents' })).toBeNull()

    let finishRead!: (value: unknown) => void
    getRuntimeDefaultMock.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve }))
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(screen.queryByRole('button', { name: 'Save for new Agents' })).toBeNull()
    expect(setRuntimeDefaultMock).not.toHaveBeenCalled()

    const saved = {
      space_id: 'personal-1', runtime_key: 'opencode', backend_mode: 'model_provider',
      model_provider_id: provider.id, model_name: 'fixture-saved-model', state: 'ready', state_reason: null,
    }
    await act(async () => { finishRead(saved) })
    expect(await screen.findByRole('button', { name: 'Model source' })).toHaveTextContent(provider.name)
    // A saved model its service does not list is shown and kept, never replaced.
    expect(await screen.findByRole('button', { name: 'Model' })).toHaveTextContent(saved.model_name)
    const save = screen.getByRole('button', { name: 'Save for new Agents' })
    expect(save).toBeEnabled()
    setRuntimeDefaultMock.mockResolvedValueOnce(saved)
    fireEvent.click(save)
    await waitFor(() => expect(setRuntimeDefaultMock).toHaveBeenCalledWith({
      runtime_key: 'opencode', backend_mode: 'model_provider', model_provider_id: provider.id, model_name: saved.model_name,
    }))
  })

  it.each(['success', 'failure'])('ignores a late retry %s after leaving and returning to the Space', async outcome => {
    listMock.mockResolvedValue([provider])
    let finishRetry!: () => void
    getRuntimeDefaultMock.mockRejectedValueOnce(new Error('unavailable'))
      .mockImplementationOnce(() => new Promise((resolve, reject) => {
        finishRetry = () => outcome === 'failure' ? reject(new Error('stale error')) : resolve({
          backend_mode: 'model_provider', model_provider_id: provider.id, model_name: 'stale-model',
        })
      }))
    const view = render(<ModelProvidersPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    activeSpace.id = 'team-2'
    view.rerender(<ModelProvidersPage />)
    await screen.findByText(/Only a Space owner or admin can change it/)
    activeSpace.id = 'personal-1'
    view.rerender(<ModelProvidersPage />)
    const save = await screen.findByRole('button', { name: 'Save for new Agents' })
    await act(async () => { finishRetry() })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(await screen.findByRole('button', { name: 'Model source' })).toHaveTextContent(/own account/)
    expect(save).toBeEnabled()
    expect(setRuntimeDefaultMock).not.toHaveBeenCalled()
  })

  it('switches all MiniMax URLs together without carrying credentials or requiring model overrides', async () => {
    listMock.mockResolvedValue([])
    createFromPresetMock.mockResolvedValue({ provider: { ...provider, provider_type: 'minimax' } })
    render(<ModelProvidersPage />)
    await screen.findByText(EMPTY)
    fireEvent.click(screen.getByRole('button', { name: /add chat provider/i }))

    const preset = screen.getByLabelText('Preset')
    fireEvent.change(preset, { target: { value: 'minimax' } })
    expect(screen.getAllByDisplayValue('https://api.minimax.cn/anthropic')).toHaveLength(2)
    expect(screen.getByDisplayValue('https://api.minimax.cn/v1')).toBeDisabled()
    fireEvent.change(screen.getByPlaceholderText('sk-...'), { target: { value: 'cn-only' } })
    fireEvent.change(preset, { target: { value: 'minimax_global' } })
    expect(screen.getByPlaceholderText('sk-...')).toHaveValue('')
    expect(screen.getByLabelText('Display name')).toHaveValue('MiniMax (Global)')
    expect(screen.getAllByDisplayValue('https://api.minimax.io/anthropic')).toHaveLength(2)
    expect(screen.getByDisplayValue('https://api.minimax.io/v1')).toBeDisabled()
    expect(screen.getByText(/^No model is chosen here\./)).toBeVisible()
    fireEvent.change(screen.getByPlaceholderText('sk-...'), { target: { value: 'minimax-fixture-key' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add provider' }))
    await waitFor(() => expect(createFromPresetMock).toHaveBeenCalledWith(expect.objectContaining({
      preset_id: 'minimax_global', api_key: 'minimax-fixture-key',
    }), expect.any(String), expect.anything()))
    expect(createFromPresetMock.mock.lastCall?.[0]).not.toHaveProperty('default_model')
    expect(createFromPresetMock.mock.lastCall?.[0]).not.toHaveProperty('available_models')
  })

  it('keeps MiniMax selected in Custom and requires an explicit address without preset bridges', async () => {
    listMock.mockResolvedValue([])
    createMock.mockResolvedValue({ ...provider, provider_type: 'minimax' })
    render(<ModelProvidersPage />)
    await screen.findByText(EMPTY)
    fireEvent.click(screen.getByRole('button', { name: /add chat provider/i }))
    const preset = screen.getByLabelText('Preset')
    fireEvent.change(preset, { target: { value: 'minimax' } })
    fireEvent.change(screen.getByPlaceholderText('sk-...'), { target: { value: 'cn-only' } })
    fireEvent.change(preset, { target: { value: 'custom' } })
    expect(screen.getByDisplayValue('MiniMax')).toHaveValue('minimax')
    expect(screen.getByLabelText('Display name')).toHaveAttribute('placeholder', 'MiniMax')
    expect(screen.getByPlaceholderText('sk-...')).toHaveValue('')
    const base = screen.getByLabelText('Base URL')
    expect(base).toBeEnabled()
    expect(base).toHaveValue('')
    expect(base).toBeRequired()
    fireEvent.change(base, { target: { value: 'https://gateway.example/anthropic' } })
    fireEvent.change(screen.getByPlaceholderText('sk-...'), { target: { value: 'custom-only' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add provider' }))
    await waitFor(() => expect(createMock).toHaveBeenCalledWith(expect.objectContaining({
      provider_type: 'minimax', api_key: 'custom-only', base_url: 'https://gateway.example/anthropic',
      claude_compatible_base_url: undefined, openai_compatible_base_url: undefined,
    }), expect.any(String), expect.anything()))
    expect(createFromPresetMock).not.toHaveBeenCalled()
  })

  it('opens embedding provider setup with the Cohere preset', async () => {
    listMock.mockResolvedValue([])
    render(<ModelProvidersPage />)
    await screen.findByText(EMPTY)
    fireEvent.click(screen.getByRole('button', { name: /add embedding provider/i }))

    expect(screen.getByRole('heading', { name: /add embedding provider/i })).toBeInTheDocument()
    expect(screen.getAllByRole('combobox')[0]).toHaveValue('cohere_embedding')
    expect(screen.getByDisplayValue('1536')).toBeInTheDocument()
    expect(screen.getAllByDisplayValue('Cohere Embeddings').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByDisplayValue('https://api.cohere.com')).toBeInTheDocument()
    expect(screen.getByText(/^No model is chosen here\./)).toBeVisible()
    expect(screen.queryByDisplayValue('embed-v4.0')).toBeNull()
    expect(screen.queryByText(/api protocol/i)).toBeNull()
    expect(screen.queryByText(/claude-compatible url/i)).toBeNull()
    expect(screen.queryByText(/openai-compatible url/i)).toBeNull()
    expect(screen.queryByDisplayValue('rerank-v4.0-pro')).toBeNull()
  })

  it('opens rerank provider setup with the Cohere preset', async () => {
    listMock.mockResolvedValue([])
    render(<ModelProvidersPage />)
    await screen.findByText(EMPTY)
    fireEvent.click(screen.getByRole('button', { name: /add rerank provider/i }))

    expect(screen.getByRole('heading', { name: /add rerank provider/i })).toBeInTheDocument()
    expect(screen.getAllByRole('combobox')[0]).toHaveValue('cohere_rerank')
    expect(screen.getAllByDisplayValue('Cohere Rerank').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByDisplayValue('https://api.cohere.com')).toBeInTheDocument()
    expect(screen.getByText(/^No model is chosen here\./)).toBeVisible()
    expect(screen.queryByDisplayValue('rerank-v4.0-pro')).toBeNull()
    expect(screen.queryByText(/api protocol/i)).toBeNull()
    expect(screen.queryByText(/embedding dimensions/i)).toBeNull()
    expect(screen.queryByText(/claude-compatible url/i)).toBeNull()
    expect(screen.queryByText(/openai-compatible url/i)).toBeNull()
  })

  it('creates an embedding provider with dimensions and opens its model settings', async () => {
    listMock.mockResolvedValue([])
    createFromPresetMock.mockResolvedValue({ provider: {
      ...provider,
      id: 'co-embed',
      name: 'Cohere Embeddings',
      provider_type: 'cohere',
      base_url: 'https://api.cohere.com',
      default_model: 'embed-v4.0',
      available_models: ['embed-v4.0'],
    } })
    render(<ModelProvidersPage />)
    await screen.findByText(EMPTY)
    fireEvent.click(screen.getByRole('button', { name: /add embedding provider/i }))
    fireEvent.change(screen.getByPlaceholderText('sk-...'), { target: { value: 'co-key' } })
    fireEvent.submit(screen.getByRole('button', { name: /add provider/i }).closest('form') as HTMLFormElement)

    await waitFor(() => expect(createFromPresetMock).toHaveBeenCalled())
    expect(createFromPresetMock).toHaveBeenCalledWith(expect.objectContaining({
      preset_id: 'cohere_embedding',
      name: 'Cohere Embeddings',
      api_key: 'co-key',
      embedding_dimensions: 1536,
      network_profile_id: null,
    }), expect.any(String), expect.anything())
    expect(createFromPresetMock.mock.calls[0]![0]).not.toHaveProperty('default_model')
    expect(createFromPresetMock.mock.calls[0]![0]).not.toHaveProperty('available_models')
    expect(createMock).not.toHaveBeenCalled()
    expect(await screen.findByDisplayValue('Cohere Embeddings')).toBeInTheDocument()
    await waitFor(() => expect(providersApi.models).toHaveBeenCalledWith('co-embed', true))
    expect(listMock).toHaveBeenCalledTimes(1)
  })

  it('offers only vendors the server says can chat, and never a subscription-only one', async () => {
    // Gate 18. A Codex provider is connected in the subscriptions panel, not by
    // pasting an API key, so it must not appear in this picker — and gate 17:
    // a vendor the registry publishes an endpoint for pre-fills that endpoint,
    // which the hardcoded list could not do for DeepSeek.
    listMock.mockResolvedValue([])
    render(<ModelProvidersPage />)
    await screen.findByText(EMPTY)
    fireEvent.click(screen.getByRole('button', { name: /add chat provider/i }))

    const selects = await screen.findAllByRole('combobox')
    const vendorSelect = selects.find(select =>
      Array.from(select.querySelectorAll('option')).some(option => option.getAttribute('value') === 'deepseek'),
    )
    expect(vendorSelect, 'the vendor picker should be rendered for a custom chat provider').toBeTruthy()
    const values = Array.from(vendorSelect!.querySelectorAll('option')).map(option => option.getAttribute('value'))
    expect(values).toContain('deepseek')
    expect(values).not.toContain('openai_codex')
    // Retrieval-only vendors are not chat vendors.
    expect(values).not.toContain('cohere')

    fireEvent.change(vendorSelect!, { target: { value: 'deepseek' } })
    const baseUrlInput = await screen.findByPlaceholderText('https://api.deepseek.com')
    expect(baseUrlInput).toHaveValue('https://api.deepseek.com')

    createMock.mockResolvedValue({
      ...provider,
      id: 'deepseek-1',
      name: 'deepseek',
      provider_type: 'deepseek',
      base_url: 'https://api.deepseek.com',
    })
    fireEvent.change(screen.getByPlaceholderText('sk-...'), { target: { value: 'deepseek-key' } })
    fireEvent.submit(screen.getByRole('button', { name: /add provider/i }).closest('form') as HTMLFormElement)
    await waitFor(() => expect(createMock).toHaveBeenCalledWith(expect.objectContaining({
      provider_type: 'deepseek',
      base_url: 'https://api.deepseek.com',
    }), expect.any(String), expect.anything()))
  })

  it('keeps custom chat available and retries only the preset catalog', async () => {
    listMock.mockResolvedValue([provider])
    presetsMock.mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(providerPresets.filter(preset => preset.mode === 'embedding'))
    render(<ModelProvidersPage />)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Provider presets could not be loaded: offline')
    expect(screen.getByRole('button', { name: /add embedding provider/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /add rerank provider/i })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: /add chat provider/i }))
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'Custom draft' } })
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry presets' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.getByDisplayValue('Custom draft')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.getByRole('button', { name: /add embedding provider/i })).toBeEnabled())
    expect(screen.getByRole('button', { name: /add rerank provider/i })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: /add embedding provider/i }))
    expect(screen.getAllByRole('combobox')[0]).toHaveValue('cohere_embedding')
    expect(listMock).toHaveBeenCalledTimes(1)
  })

  it('refuses to configure a provider when the vendor registry did not load', async () => {
    // Without the registry the form cannot say which vendors exist or which
    // need a key, so an empty picker would silently drop the key requirement.
    listMock.mockResolvedValue([])
    vendorsMock.mockRejectedValue(new Error('registry offline'))
    render(<ModelProvidersPage />)
    await screen.findByText(EMPTY)
    expect(screen.getByRole('button', { name: /add chat provider/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /add embedding provider/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /add rerank provider/i })).toBeDisabled()
    expect(toast.error).toHaveBeenCalledWith('Provider catalog unavailable: registry offline')
  })

  it('ignores a provider load that completes after the active space changes', async () => {
    let resolveFirstLoad!: (providers: typeof provider[]) => void
    listMock
      .mockImplementationOnce(() => new Promise<typeof provider[]>(resolve => { resolveFirstLoad = resolve }))
      .mockResolvedValueOnce([{ ...provider, id: 'p2', space_id: 'team-2', name: 'Team Provider' }])

    const view = render(<ModelProvidersPage />)
    activeSpace.id = 'team-2'
    activeSpace.name = 'Team'
    view.rerender(<ModelProvidersPage />)

    expect(await screen.findByText('Team Provider')).toBeInTheDocument()
    resolveFirstLoad([{ ...provider, name: 'Stale Personal Provider' }])

    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(2))
    expect(screen.queryByText('Stale Personal Provider')).toBeNull()
    expect(screen.getByText('Team Provider')).toBeInTheDocument()
  })

  it('clears the default model when the field is emptied on save', async () => {
    listMock.mockResolvedValue([provider])
    vi.mocked(providersApi.patch).mockResolvedValue({ ...provider, default_model: null } as never)
    render(<ModelProvidersPage />)

    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    fireEvent.click(screen.getByRole('button', { name: 'Default chat model' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Default' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(providersApi.patch).toHaveBeenCalledWith('p1', expect.objectContaining({ default_model: null })))
  })

  it('says so when a provider test or delete fails', async () => {
    listMock.mockResolvedValue([provider])
    vi.mocked(providersApi.test).mockRejectedValue(new Error('network down'))
    vi.mocked(providersApi.delete).mockRejectedValue(new Error('still referenced'))
    render(<ModelProvidersPage />)

    fireEvent.click(await screen.findByRole('button', { name: 'Test' }))
    expect(await screen.findByText('network down')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Delete provider' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('still referenced'))
    expect(screen.getByRole('heading', { name: 'My OpenAI' })).toBeInTheDocument()
  })

  it('does not show the previous Space\'s runtime default when the next Space fails to load', async () => {
    listMock.mockResolvedValueOnce([provider]).mockRejectedValueOnce(new Error('providers unavailable'))
    getRuntimeDefaultMock.mockResolvedValue({
      space_id: 'personal-1', runtime_key: 'opencode', backend_mode: 'model_provider',
      model_provider_id: provider.id, model_name: provider.default_model, state: 'ready', state_reason: null,
    })
    const view = render(<ModelProvidersPage />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Model source' })).toHaveTextContent('My OpenAI'))

    activeSpace.id = 'team-2'
    activeSpace.name = 'Team'
    view.rerender(<ModelProvidersPage />)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('providers unavailable'))

    expect(screen.queryByRole('button', { name: 'Model source' })?.textContent ?? '').not.toContain('My OpenAI')
  })
})
