import { useState } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ProviderSelector, { type ProviderSelection } from '../ProviderSelector'
import { providersApi, type ModelProviderOut } from '../../../api/client'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('../../../api/client', () => ({
  providersApi: { usable: vi.fn(), models: vi.fn(), vendors: vi.fn(), presets: vi.fn(), createFromPreset: vi.fn(), create: vi.fn() },
}))

const service = (id: string, provider_type: string, extra: Partial<ModelProviderOut> = {}) => ({
  id, name: id, provider_type, enabled: true, default_model: null, available_models: [], updated_at: 't', has_api_key: true, manageable: true,
  claude_compatible_base_url: null, openai_compatible_base_url: null, ...extra,
}) as unknown as ModelProviderOut
const MINI = service('MiniMax', 'minimax', { claude_compatible_base_url: 'https://mini.example/anthropic', default_model: 'old-default', available_models: ['old-default'] })
const OPENAI = service('OpenAI', 'openai', { openai_compatible_base_url: 'https://openai.example/v1', default_model: 'gpt-b' })
const native = { label: 'Own account on Laptop', hint: 'Uses the Laptop login.' }

function Harness({ initial = null, spy, ...props }: { initial?: ProviderSelection | null; spy?: (value: ProviderSelection | null) => void } & Partial<React.ComponentProps<typeof ProviderSelector>>) {
  const [value, setValue] = useState(initial)
  return <><input aria-label="draft" defaultValue="" /><ProviderSelector {...props} value={value} onChange={next => { spy?.(next); setValue(next) }} /></>
}
const source = () => screen.findByRole('button', { name: 'Model source' })
async function choose(name: RegExp | string) {
  fireEvent.click(await source())
  fireEvent.click(await screen.findByRole('option', { name }))
}

beforeEach(() => {
  vi.mocked(providersApi.usable).mockReset().mockResolvedValue([MINI, OPENAI])
  vi.mocked(providersApi.vendors).mockReset().mockResolvedValue([
    { id: 'anthropic', protocol: 'anthropic_messages' }, { id: 'openai', protocol: 'openai_completions' },
    { id: 'minimax', protocol: 'anthropic_messages', display_name: 'MiniMax', supports_chat: true }, { id: 'cohere', protocol: 'cohere_v2' },
  ] as never)
  vi.mocked(providersApi.presets).mockReset().mockResolvedValue([])
  vi.mocked(providersApi.models).mockReset().mockImplementation(async id => ({ models: id === 'MiniMax' ? ['MiniMax-M3', 'MiniMax-M2'] : ['gpt-a', 'gpt-b'], source: 'live' }) as never)
})

describe('ProviderSelector', () => {
  it('offers a service to a vendor-protocol runtime only with the URL its vendor needs', async () => {
    vi.mocked(providersApi.usable).mockResolvedValue([
      service('anthropic-ok', 'anthropic', { claude_compatible_base_url: 'https://a.example' }),
      service('anthropic-openai-only', 'anthropic', { openai_compatible_base_url: 'https://gw.example/v1' }),
      service('openai-ok', 'openai', { openai_compatible_base_url: 'https://o.example/v1' }),
      service('cohere', 'cohere', { openai_compatible_base_url: 'https://gw.example/v1' }),
      service('plan', 'openai', { openai_compatible_base_url: 'https://o.example/v1', has_subscription: true } as never),
    ])
    render(<Harness native={native} requireVendorCompatible />)
    fireEvent.click(await source())
    await waitFor(() => expect(screen.getByRole('option', { name: /anthropic-openai-only .*no Claude-compatible URL/ })).toHaveAttribute('aria-disabled', 'true'))
    expect(screen.getByRole('option', { name: /^anthropic-ok/ })).not.toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByRole('option', { name: /^openai-ok/ })).not.toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByRole('option', { name: /cohere .*protocol not supported/ })).toHaveAttribute('aria-disabled', 'true')
    // A connected subscription is never handed to a runtime on a Host.
    expect(screen.getByRole('option', { name: /plan .*only inside Rainver/ })).toHaveAttribute('aria-disabled', 'true')
  })

  it('never carries a model from one service to the next, and reads MiniMax live as a closed list', async () => {
    const spy = vi.fn()
    render(<Harness native={native} spy={spy} initial={{ provider_id: 'OpenAI', model: 'gpt-a' }} />)
    expect(await screen.findByRole('button', { name: 'Model' })).toHaveTextContent('gpt-a')
    await choose(/MiniMax/)
    expect(spy).toHaveBeenNthCalledWith(1, { provider_id: 'MiniMax', model: '' })
    expect(providersApi.models).toHaveBeenLastCalledWith('MiniMax', true)
    // Its configured default is not in the live list, so the first listed model is the one shown and saved.
    await waitFor(() => expect(spy).toHaveBeenLastCalledWith({ provider_id: 'MiniMax', model: 'MiniMax-M3' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Model' }))
    expect(screen.queryByRole('option', { name: /another model/ })).toBeNull()
    expect(screen.getAllByText('Model')).toHaveLength(1)
    await choose('Own account on Laptop')
    expect(spy).toHaveBeenLastCalledWith(null)
    expect(screen.getByText('Uses the Laptop login.')).toBeVisible()
  })

  it('ignores a slow list of the service that was left', async () => {
    let answer!: (value: never) => void
    vi.mocked(providersApi.models).mockImplementation(id => id === 'OpenAI'
      ? new Promise(resolve => { answer = resolve as never }) : Promise.resolve({ models: ['MiniMax-M3'] } as never))
    const spy = vi.fn()
    render(<Harness native={native} spy={spy} />)
    await choose(/OpenAI/)
    await choose(/MiniMax/)
    await waitFor(() => expect(spy).toHaveBeenLastCalledWith({ provider_id: 'MiniMax', model: 'MiniMax-M3' }))
    await act(async () => { answer({ models: ['gpt-a'] } as never) })
    expect(spy).toHaveBeenLastCalledWith({ provider_id: 'MiniMax', model: 'MiniMax-M3' })
  })

  it('prefers the service’s own listed default, and keeps a saved model the service does not list', async () => {
    const spy = vi.fn()
    const view = render(<Harness native={native} spy={spy} initial={{ provider_id: 'OpenAI', model: '' }} />)
    await waitFor(() => expect(spy).toHaveBeenCalledWith({ provider_id: 'OpenAI', model: 'gpt-b' }))
    view.unmount()
    spy.mockClear()
    render(<Harness native={native} spy={spy} initial={{ provider_id: 'OpenAI', model: 'private-model' }} />)
    expect(await screen.findByRole('button', { name: 'Model' })).toHaveTextContent('private-model')
    expect(spy).not.toHaveBeenCalled()
  })

  it('shows a saved service that is gone, and never replaces it by itself', async () => {
    const spy = vi.fn()
    render(<Harness native={native} spy={spy} initial={{ provider_id: 'gone', model: 'm' }} />)
    expect(await source()).toHaveTextContent('no longer available')
    expect(screen.getByRole('alert')).toHaveTextContent('Choose another source')
    expect(screen.queryByText(/gone/)).toBeNull()
    expect(spy).not.toHaveBeenCalled()
  })

  it('says whose service it is and what a call spends, without claiming a vendor plan', async () => {
    vi.mocked(providersApi.usable).mockResolvedValue([{ ...OPENAI, manageable: false }])
    render(<Harness native={native} initial={{ provider_id: 'OpenAI', model: 'gpt-a' }} />)
    expect(await screen.findByTestId('model-source-owner')).toHaveTextContent('Shared here by its owner. Calls are charged to this service’s API key. Rainver does not know whether a vendor plan covers them.')
  })

  it('adds a service in place: the draft around it stays, and the new one is selected', async () => {
    vi.mocked(providersApi.usable).mockResolvedValueOnce([]).mockResolvedValue([MINI])
    vi.mocked(providersApi.presets).mockResolvedValue([{
      id: 'minimax', mode: 'chat', label: 'MiniMax', name: 'MiniMax', provider_type: 'minimax', base_url: 'https://mini.example/anthropic',
      default_model: 'MiniMax-M3', available_models: ['MiniMax-M3'], embedding_dimensions: null, embedding_dimension_options: [], api_key_required: true, task: null,
    }] as never)
    vi.mocked(providersApi.createFromPreset).mockResolvedValue({ provider: MINI } as never)
    const spy = vi.fn()
    const onProviderAdded = vi.fn()
    render(<Harness native={native} spy={spy} onProviderAdded={onProviderAdded} />)
    expect(await screen.findByText(/no model service here yet.*Add your own, or ask a Space owner or admin/)).toBeVisible()
    fireEvent.change(screen.getByLabelText('draft'), { target: { value: 'half written' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add a service' }))
    fireEvent.change(await screen.findByLabelText('Preset'), { target: { value: 'minimax' } })
    const key = screen.getByLabelText(/API key/)
    // It adds one service; the Space's default is not changed from here.
    expect(screen.queryByText('Set as default provider')).toBeNull()
    fireEvent.change(key, { target: { value: 'synthetic-key' } })
    fireEvent.submit(key.closest('form')!)
    await waitFor(() => expect(spy).toHaveBeenLastCalledWith({ provider_id: 'MiniMax', model: 'MiniMax-M3' }))
    expect(onProviderAdded).toHaveBeenCalledWith(MINI)
    expect(screen.getByLabelText('draft')).toHaveValue('half written')
  })

  it('keeps a saved service visible for a runtime that takes none, with only the own account to choose', async () => {
    const spy = vi.fn()
    render(<Harness native={native} spy={spy} servicesUnsupported="Codex cannot use a model service." initial={{ provider_id: 'OpenAI', model: 'gpt-a' }} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Codex cannot use a model service.')
    expect(screen.queryByRole('button', { name: 'Add a service' })).toBeNull()
    expect(providersApi.models).not.toHaveBeenCalled()
    await choose('Own account on Laptop')
    expect(spy).toHaveBeenLastCalledWith(null)
  })
})
