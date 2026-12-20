import { useState } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ConversationAgentConfiguration, ConversationAgentSessionConfigs, ConversationSessionConfig, isModelListTemporarilyUnavailable, mergeSessionConfig, SavedConversationSessionConfig, type SessionConfigSelection } from './ConversationSessionConfig'
import { MODEL_LIST_RECOVERY_DELAYS_MS, useBoundedModelListRecovery } from './useModelListRecovery'
import { RunModelLabel } from './RunModelLabel'

const initial: SessionConfigSelection[] = [{ id: 'fast', type: 'boolean', category: 'model_config', value: false }]
function Editor({ save, persisted }: { save: (value: SessionConfigSelection[]) => Promise<void>; persisted?: SessionConfigSelection[] }) {
  const [value, setValue] = useState(initial)
  return <SavedConversationSessionConfig
    options={[{ id: 'fast', name: 'Fast mode', description: null, type: 'boolean', category: 'model_config', current_value: false }]}
    value={value} onChange={setValue} onSave={save} persistedValue={persisted} />
}

describe('explicit conversation settings', () => {
  it('defaults model switching off, saves explicit consent and reads it back', async () => {
    const save = vi.fn().mockResolvedValue(undefined)
    const view = render(<SavedConversationSessionConfig options={[]} value={[]} onChange={vi.fn()} onSave={save}
      persistedValue={[]} quotaModelSwitchAvailable />)
    const checkbox = screen.getByRole('checkbox', { name: /Automatically switch models/ })
    expect(checkbox).not.toBeChecked()
    fireEvent.click(checkbox)
    expect(save).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(save).toHaveBeenCalledWith([], true))
    view.unmount()
    render(<SavedConversationSessionConfig options={[]} value={[]} onChange={vi.fn()} onSave={save}
      persistedValue={[]} quotaModelSwitchAvailable allowQuotaModelSwitch />)
    expect(screen.getByRole('checkbox')).toBeChecked()
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument()
  })
  it('shows unsaved, saving and confirmed saved states', async () => {
    let finish!: () => void
    const save = vi.fn(() => new Promise<void>(resolve => { finish = resolve }))
    render(<Editor save={save} />)
    expect(screen.getByRole('status')).toHaveTextContent('Not saved')
    fireEvent.click(screen.getByRole('switch', { name: 'Fast mode' }))
    expect(save).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(save).toHaveBeenCalledWith([{ ...initial[0], value: true }])
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled()
    finish()
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument())
    fireEvent.click(screen.getByRole('switch', { name: 'Fast mode' }))
    expect(screen.getByRole('status')).toHaveTextContent('Not saved')
  })

  it('shows a failed save and allows retry without losing the choice', async () => {
    const save = vi.fn().mockRejectedValueOnce(new Error('Connection failed')).mockResolvedValueOnce(undefined)
    render(<Editor save={save} />)
    fireEvent.click(screen.getByRole('switch', { name: 'Fast mode' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Connection failed')
    expect(screen.getByRole('switch', { name: 'Fast mode' })).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument())
    expect(save).toHaveBeenCalledTimes(2)
  })

  it('says when a saved choice is no longer offered by the runtime', () => {
    render(<Editor save={vi.fn()} persisted={[{ id: 'model', type: 'select', category: 'model', value: 'retired' }]} />)
    expect(screen.getByRole('note')).toHaveTextContent('Saved model “retired” is absent from the latest model list')
  })

  it('shows server readback as saved after reload', () => {
    render(<Editor save={vi.fn()} persisted={initial} />)
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument()
  })
})

describe('model identity display', () => {
  it('never presents the requested model as the observed model', () => {
    const { rerender } = render(<RunModelLabel model={{ requested: 'ops', reported: null, status: 'pending' }} />)
    expect(screen.getByText('Requested model: ops')).toBeInTheDocument()
    expect(screen.getByText('Runtime-reported model: Pending confirmation')).toBeInTheDocument()
    rerender(<RunModelLabel model={{ requested: 'ops', reported: null, status: 'unknown' }} />)
    expect(screen.getByText('Runtime-reported model: Unknown')).toBeInTheDocument()
    rerender(<RunModelLabel model={{ requested: 'ops', reported: 'canonical-ops', status: 'reported' }} />)
    expect(screen.getByText('Runtime-reported model: canonical-ops')).toBeInTheDocument()
    rerender(<RunModelLabel model={{ requested: 'default', reported: 'opus', status: 'reported',
      dropped: [{ id: 'model', category: 'model', value: 'retired', reason: 'value_unavailable' }] }} />)
    expect(screen.getByText('Requested model: Runtime default')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Saved model “retired” is no longer offered by this runtime; this turn used the runtime default.')
  })
})

const modelOptions = [{ id: 'model', name: 'Model', description: null, category: 'model', type: 'select' as const, current_value: 'default',
  options: [{ value: 'default', name: 'Default model', description: null, group: null }, { value: 'saved', name: 'Saved model', description: null, group: null }] }]
it('shows the runtime default in the picker until the user selects a model', () => {
  const { rerender } = render(<ConversationSessionConfig options={modelOptions} value={[]} onChange={vi.fn()} />)
  expect(screen.getByRole('button', { name: 'Model' })).toHaveTextContent('Runtime default')
  rerender(<ConversationSessionConfig options={modelOptions}
    value={[{ id: 'model', type: 'select', category: 'model', value: 'saved' }]} onChange={vi.fn()} />)
  expect(screen.getByRole('button', { name: 'Model' })).toHaveTextContent('Saved model')
})

it('keeps a withdrawn saved model visible and asks for a model when Rainver has no default', () => {
  const options = modelOptions.map(option => ({ ...option, current_value: '' }))
  const saved: SessionConfigSelection[] = [{ id: 'model', type: 'select', category: 'model', value: 'withdrawn' }]
  expect(mergeSessionConfig(options, saved)).toEqual(saved)
  expect(mergeSessionConfig([], saved)).toEqual(saved)
  expect(mergeSessionConfig(options, [])).toEqual([])
  const { rerender } = render(<ConversationSessionConfig options={options} value={saved} onChange={vi.fn()} />)
  expect(screen.getByRole('button', { name: 'Model' })).toHaveTextContent('withdrawn')
  rerender(<ConversationSessionConfig options={options} value={[]} onChange={vi.fn()} />)
  expect(screen.getByRole('button', { name: 'Model' })).toHaveTextContent('Choose model')
})

const agentConfig = { id: 'agent', name: 'Assistant', options: modelOptions, value: [{ id: 'model', type: 'select' as const, category: 'model', value: 'default' }], onChange: vi.fn() }
it('shows the participant count even without parameters, and expands only the selected Agent', () => {
  render(<ConversationAgentSessionConfigs agents={[agentConfig, { ...agentConfig, id: 'reviewer', name: 'Reviewer', options: [] }]} />)
  fireEvent.click(screen.getByRole('button', { name: 'Conversation settings · 2' }))
  expect(screen.getByRole('dialog', { name: 'Conversation settings' })).toBeVisible()
  expect(screen.getByText('Reviewer')).toBeVisible()
  expect(screen.getByRole('button', {name:'Model'})).toBeVisible()
  const model = screen.getByRole('button', { name: 'Model' })
  fireEvent.click(screen.getByRole('button', { name: 'Other parameters · Assistant' }))
  expect(screen.getByRole('button', { name: 'Model' })).toBe(model)
})
it('keeps the entry visible for a parameterless direct conversation', () => {
  render(<ConversationAgentSessionConfigs agents={[{...agentConfig, options: []}]} />)
  expect(screen.getByRole('button', {name: 'Conversation settings · 1'})).toBeVisible()
})

it.each(['running', 'no save', 'catalog error', 'empty options'])('allows local discard with %s', reason => {
  const discard = vi.fn()
  render(<ConversationAgentConfiguration disabled={reason === 'running'} agent={{ ...agentConfig,
    options: reason === 'empty options' || reason === 'catalog error' ? [] : modelOptions,
    unavailableReason: reason === 'catalog error' ? 'Catalog failed' : undefined,
    status: 'unsaved', onSave: reason === 'running' ? vi.fn() : undefined, onDiscard: discard, draftAllowQuotaModelSwitch: true,
  }} />)
  fireEvent.click(screen.getByRole('button', { name: 'Other parameters · Assistant' }))
  expect(screen.getByRole('button', { name: 'Discard changes' })).toBeEnabled()
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }))
  expect(discard).toHaveBeenCalledOnce()
})
it('prevents discard while saving and exposes only read recovery after a committed save', async () => {
  const discard = vi.fn(), reload = vi.fn()
  const view = render(<SavedConversationSessionConfig options={[]} value={[]} onChange={vi.fn()} status="saving" onDiscard={discard} />)
  expect(screen.getByRole('button', { name: 'Discard changes' })).toBeDisabled()
  view.rerender(<SavedConversationSessionConfig options={[]} value={[]} onChange={vi.fn()} status="failed" disabled refreshRequired onSave={reload} onDiscard={discard} />)
  expect(screen.queryByRole('button', { name: 'Discard changes' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Refresh saved settings' }))
  await waitFor(() => expect(reload).toHaveBeenCalledOnce())
  expect(discard).not.toHaveBeenCalled()
})

it('keeps the mode when a bound service changes models and does not offer another model for billing', () => {
  const options = [
    { id: 'model', name: 'Model', description: null, category: 'model' as const, type: 'select' as const, current_value: 'MiniMax-M2',
      options: [
        { value: 'MiniMax-M2', name: 'MiniMax-M2', description: null, group: null },
        { value: 'MiniMax-M2.7', name: 'MiniMax-M2.7', description: null, group: null },
      ] },
    { id: 'mode', name: 'Mode', description: null, category: 'mode' as const, type: 'select' as const, current_value: 'build',
      options: [
        { value: 'build', name: 'Build', description: null, group: null },
        { value: 'plan', name: 'Plan', description: null, group: null },
      ] },
  ]
  const persisted: SessionConfigSelection[] = [
    { id: 'model', type: 'select', category: 'model', value: 'MiniMax-M2.5' },
    { id: 'mode', type: 'select', category: 'mode', value: 'plan' },
  ]
  const onChange = vi.fn()
  render(<ConversationAgentConfiguration defaultExpanded agent={{
    id: 'agent', name: 'Assistant', options, value: persisted, persistedValue: persisted, onChange, status: 'saved', onSave: vi.fn(),
  }} />)
  expect(screen.getByRole('note')).toHaveTextContent('will not bill a different model')
  expect(screen.getByRole('button', { name: 'Mode' })).toHaveTextContent('Plan')
  fireEvent.click(screen.getByRole('button', { name: 'Model' }))
  fireEvent.click(screen.getByRole('option', { name: 'MiniMax-M2.7' }))
  expect(onChange).toHaveBeenCalledWith([
    { id: 'mode', type: 'select', category: 'mode', value: 'plan' },
    { id: 'model', type: 'select', category: 'model', value: 'MiniMax-M2.7' },
  ])
})

it('does not report a valid model as withdrawn when the other parameters are expanded', () => {
  render(<ConversationAgentConfiguration defaultExpanded agent={{...agentConfig,
    persistedValue: agentConfig.value, quotaModelSwitchAvailable: true, status: 'saved', onSave: vi.fn(),
  }} />)
  expect(screen.getByRole('button', { name: 'Model' })).toHaveTextContent('Runtime default')
  expect(screen.queryByText(/no longer offered/)).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument()
})

it('opens parameters from the Agent name but keeps model and Remove clicks independent', async () => {
  const removed = vi.fn()
  render(<ConversationAgentConfiguration agent={{...agentConfig, onSave:vi.fn()}}
    actions={<button onClick={removed}>Remove</button>} />)
  const disclosure = screen.getByRole('button', {name:'Other parameters · Assistant'})
  expect(disclosure).toHaveAttribute('aria-expanded','false')
  fireEvent.click(screen.getByText('Assistant', {exact:true}))
  expect(disclosure).toHaveAttribute('aria-expanded','true')
  fireEvent.click(screen.getByRole('button', {name:'Model'}))
  expect(disclosure).toHaveAttribute('aria-expanded','true')
  fireEvent.click(await screen.findByRole('option', {name:'Saved model'}))
  expect(disclosure).toHaveAttribute('aria-expanded','true')
  fireEvent.click(screen.getByRole('button', {name:'Remove'}))
  expect(removed).toHaveBeenCalledOnce()
  expect(disclosure).toHaveAttribute('aria-expanded','true')
  fireEvent.click(disclosure)
  expect(disclosure).toHaveAttribute('aria-expanded','false')
})

describe('explicit conversation backend switch', () => {
  const toProvider = {
    pinned: { backend_mode: 'runtime_native' as const, model_provider_id: null, model_name: null, provider_name: null },
    current: { backend_mode: 'model_provider' as const, model_provider_id: 'prov-1', model_name: 'MiniMax-M4', provider_name: 'MiniMax' },
    blocked: null,
  }
  const toNative = {
    pinned: { backend_mode: 'model_provider' as const, model_provider_id: 'prov-1', model_name: 'MiniMax-M4', provider_name: 'MiniMax' },
    current: { backend_mode: 'runtime_native' as const, model_provider_id: null, model_name: null, provider_name: null },
    blocked: null,
  }

  it('requires an explicit click and passes the exact confirmed backend identity', async () => {
    let finish!: () => void
    const adopt = vi.fn(() => new Promise<void>(resolve => { finish = resolve }))
    render(<ConversationAgentConfiguration agent={{ ...agentConfig, backendChange: toProvider, onAdoptBackend: adopt }} />)
    const group = screen.getByRole('group', { name: 'Model backend of Assistant' })
    expect(group).toHaveTextContent('This conversation still uses the CLI’s own account. Assistant is now set to MiniMax · MiniMax-M4.')
    expect(group).toHaveTextContent('Usage is then billed through this Provider.')
    expect(adopt).not.toHaveBeenCalled()
    const button = screen.getByRole('button', { name: 'Switch to MiniMax · MiniMax-M4' })
    fireEvent.click(button)
    expect(adopt).toHaveBeenCalledWith({ backend_mode: 'model_provider', model_provider_id: 'prov-1', model_name: 'MiniMax-M4' })
    expect(screen.getByRole('button', { name: 'Switching…' })).toBeDisabled()
    finish()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Switch to MiniMax · MiniMax-M4' })).toBeEnabled())
  })

  it('explains Host-account billing when switching back to native, and hides the button for read-only viewers', () => {
    render(<ConversationAgentConfiguration agent={{ ...agentConfig, backendChange: toNative }} />)
    const group = screen.getByRole('group', { name: 'Model backend of Assistant' })
    expect(group).toHaveTextContent('Usage then counts against the account signed in on the Host.')
    expect(screen.queryByRole('button', { name: /Switch to/ })).not.toBeInTheDocument()
  })

  it('hides the switch button when the Provider or runtime is unavailable and never names an unauthorized Provider', () => {
    const { rerender } = render(<ConversationAgentConfiguration agent={{ ...agentConfig, onAdoptBackend: vi.fn(),
      backendChange: { ...toProvider, current: { ...toProvider.current, provider_name: null }, blocked: 'provider_unavailable' } }} />)
    expect(screen.getByRole('note')).toHaveTextContent('You cannot use this Provider in this Space.')
    expect(screen.getByRole('group', { name: 'Model backend of Assistant' })).toHaveTextContent('a Model Provider · MiniMax-M4')
    expect(screen.queryByRole('button', { name: /Switch to/ })).not.toBeInTheDocument()

    rerender(<ConversationAgentConfiguration agent={{ ...agentConfig, onAdoptBackend: vi.fn(),
      backendChange: { ...toNative, blocked: 'runtime_unavailable' } }} />)
    expect(screen.getByRole('note')).toHaveTextContent('The Agent’s runtime is not available on its Host now.')
    expect(screen.queryByRole('button', { name: /Switch to/ })).not.toBeInTheDocument()
  })

  it('disables switching while execution is busy or settings are unsaved, and surfaces errors until refreshed', async () => {
    const adopt = vi.fn().mockRejectedValueOnce(new Error('The current Run must settle before switching its runtime'))
    const { rerender } = render(<ConversationAgentConfiguration backendSwitchDisabled agent={{ ...agentConfig, backendChange: toProvider, onAdoptBackend: adopt }} />)
    expect(screen.getByRole('button', { name: 'Switch to MiniMax · MiniMax-M4' })).toBeDisabled()

    rerender(<ConversationAgentConfiguration agent={{ ...agentConfig, status: 'unsaved', backendChange: toProvider, onAdoptBackend: adopt }} />)
    expect(screen.getByRole('button', { name: 'Switch to MiniMax · MiniMax-M4' })).toBeDisabled()

    rerender(<ConversationAgentConfiguration agent={{ ...agentConfig, status: 'saved', backendChange: toProvider, onAdoptBackend: adopt }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Switch to MiniMax · MiniMax-M4' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('The current Run must settle before switching its runtime')

    rerender(<ConversationAgentConfiguration agent={{ ...agentConfig, status: 'saved',
      backendChange: { ...toProvider, current: { ...toProvider.current, model_name: 'MiniMax-M4-Pro' } }, onAdoptBackend: adopt }} />)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})

describe('OpenCode free model source', () => {
  const serviceOption = {
    id: 'model', name: 'Model', description: null, category: 'model' as const, type: 'select' as const, current_value: 'MiniMax-M4',
    options: [
      { value: 'MiniMax-M4', name: 'MiniMax-M4', description: null, group: null },
      { value: 'MiniMax-M2', name: 'MiniMax-M2', description: null, group: null },
    ],
  }
  const sources = {
    current: 'service' as const,
    service: { provider_id: 'prov-shown', provider_name: 'MiniMax', models: [{ value: 'MiniMax-M4', name: 'MiniMax-M4' }, { value: 'MiniMax-M2', name: 'MiniMax-M2' }], unavailable: null },
    native_free: { models: [{ value: 'opencode/big-pickle', name: 'Big Pickle' }, { value: 'opencode/tidepool-alpha-free', name: 'Big Pickle' }], unavailable: null },
  }
  const value = [{ id: 'model', type: 'select' as const, category: 'model' as const, value: 'MiniMax-M4' }]

  it('does not save a free model until the person confirms, and cancel leaves the service model', async () => {
    const onChange = vi.fn()
    const onSwitch = vi.fn()
    render(<ConversationAgentConfiguration agent={{
      id: 'agent', name: 'Assistant', options: [serviceOption], value, onChange, onSave: vi.fn(), status: 'saved',
      modelSources: sources, onSwitchModelSource: onSwitch,
    }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Model' }))
    expect(screen.getByText('This model service · MiniMax (2)')).toBeInTheDocument()
    expect(screen.getByText('OpenCode free models (2)')).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Big Pickle (opencode/big-pickle)' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Big Pickle (opencode/tidepool-alpha-free)' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('option', { name: 'Big Pickle (opencode/big-pickle)' }))
    expect(onChange).not.toHaveBeenCalled()
    expect(onSwitch).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Model' })).toHaveTextContent('MiniMax-M4')
    const panel = screen.getByRole('group', { name: 'Model source of Assistant' })
    expect(panel).toHaveTextContent('not billed through this service')
    expect(panel).toHaveTextContent('Assistant’s default stays on MiniMax')
    fireEvent.click(screen.getByRole('button', { name: 'Keep the current source' }))
    expect(onSwitch).not.toHaveBeenCalled()
    expect(screen.queryByRole('group', { name: 'Model source of Assistant' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Model' }))
    fireEvent.click(screen.getByRole('option', { name: 'Big Pickle (opencode/big-pickle)' }))
    fireEvent.click(screen.getByRole('button', { name: 'Use Big Pickle' }))
    await waitFor(() => expect(onSwitch).toHaveBeenCalledWith({ source: 'native_free', model: 'opencode/big-pickle' }))
    expect(onChange).not.toHaveBeenCalled()
  })

  it('binds a service confirmation to the provider that was shown', async () => {
    const onSwitch = vi.fn()
    const freeValue = [{ id: 'model', type: 'select' as const, category: 'model' as const, value: 'opencode/big-pickle' }]
    const freeOption = {
      ...serviceOption, current_value: 'opencode/big-pickle',
      options: [{ value: 'opencode/big-pickle', name: 'Big Pickle', description: null, group: null }],
    }
    render(<ConversationAgentConfiguration agent={{
      id: 'agent', name: 'Assistant', options: [freeOption], value: freeValue, onChange: vi.fn(), onSave: vi.fn(), status: 'saved',
      modelSources: { ...sources, current: 'native_free' }, onSwitchModelSource: onSwitch,
    }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Model' }))
    fireEvent.click(screen.getByRole('option', { name: 'MiniMax-M4' }))
    expect(screen.getByRole('group', { name: 'Model source of Assistant' })).toHaveTextContent('MiniMax')
    fireEvent.click(screen.getByRole('button', { name: 'Switch back to MiniMax-M4' }))
    await waitFor(() => expect(onSwitch).toHaveBeenCalledWith({ source: 'service', model: 'MiniMax-M4', provider_id: 'prov-shown' }))
  })

  it('keeps a single free model under its own heading and disables a service that cannot be used', () => {
    const onChange = vi.fn()
    const { rerender } = render(<ConversationAgentConfiguration agent={{
      id: 'agent', name: 'Assistant', options: [{ ...serviceOption, options: [{ value: 'MiniMax-M4', name: 'MiniMax-M4', description: null, group: null }] }],
      value, onChange, onSave: vi.fn(), status: 'saved',
      modelSources: { ...sources, native_free: { models: [{ value: 'opencode/big-pickle', name: 'Big Pickle' }], unavailable: null } },
      onSwitchModelSource: vi.fn(),
    }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Model' }))
    expect(screen.getByText('OpenCode free models (1)')).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Big Pickle' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Model' }))
    rerender(<ConversationAgentConfiguration agent={{
      id: 'agent', name: 'Assistant', options: [{ ...serviceOption, options: [] }], value, onChange, status: 'saved',
      modelSources: { ...sources, service: { provider_id: null, provider_name: null, models: [], unavailable: 'provider_unavailable' } },
      onSwitchModelSource: vi.fn(),
    }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Model' }))
    expect(screen.getByRole('option', { name: 'You cannot use this model service in this Space now. This conversation stays on the free model until you can.' })).toBeDisabled()
    expect(screen.getByRole('option', { name: 'Big Pickle (opencode/big-pickle)' })).toBeEnabled()
    fireEvent.click(screen.getByRole('option', { name: 'Big Pickle (opencode/big-pickle)' }))
    expect(onChange).not.toHaveBeenCalled()
  })

  it('counts every free model under its heading and lets the person confirm the last one', async () => {
    // What OpenCode 2.5.1 prices at zero without an account; most are unknown to a bundled catalog.
    const names = ['Big Pickle', 'DeepSeek V4.1 Flash Free', 'Flint 40B Free', 'Hy4 flash Free', 'Iceman Free', 'MiMo-V2.6-Flash Free',
      'Muse Ember 1.1 Free', 'Nemotron 3.5 Lightning Free', 'Nemotron 3.5 Super VL Free', 'Seaglass Alpha Free', 'SubQ Savant 1.4 Free',
      'Tidepool Alpha Free', 'Tinsel Alpha Free']
    const free = names.map(name => ({ value: `opencode/${name.toLowerCase().replace(/ /g, '-')}`, name }))
    const onSwitch = vi.fn()
    render(<ConversationAgentConfiguration agent={{
      id: 'agent', name: 'Assistant', options: [serviceOption], value, onChange: vi.fn(), onSave: vi.fn(), status: 'saved',
      modelSources: { ...sources, native_free: { models: free, unavailable: null } }, onSwitchModelSource: onSwitch,
    }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Model' }))
    expect(screen.getByText('OpenCode free models (13)')).toBeInTheDocument()
    const options = screen.getAllByRole('option')
    expect(options).toHaveLength(2 + 13)
    expect(options.at(-1)).toHaveTextContent('Tinsel Alpha Free')
    fireEvent.click(options.at(-1)!)
    fireEvent.click(screen.getByRole('button', { name: 'Use Tinsel Alpha Free' }))
    await waitFor(() => expect(onSwitch).toHaveBeenCalledWith({ source: 'native_free', model: 'opencode/tinsel-alpha-free' }))
  })

  it('says the Host has not reported prices instead of offering any model as free', () => {
    const onSwitch = vi.fn()
    render(<ConversationAgentConfiguration agent={{
      id: 'agent', name: 'Assistant', options: [serviceOption], value, onChange: vi.fn(), onSave: vi.fn(), status: 'saved',
      modelSources: { ...sources, native_free: { models: [], unavailable: 'prices_unverified' } }, onSwitchModelSource: onSwitch,
    }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Model' }))
    expect(screen.getByText('OpenCode free models')).toBeInTheDocument()
    const notice = screen.getByRole('option', { name: /has not reported which OpenCode models are free/ })
    expect(notice).toBeDisabled()
    fireEvent.click(notice)
    expect(onSwitch).not.toHaveBeenCalled()
    expect(screen.queryByRole('group', { name: 'Model source of Assistant' })).not.toBeInTheDocument()
  })

  it('keeps same-source choices usable while work is running and does not offer the other source', () => {
    const onChange = vi.fn()
    const onSwitch = vi.fn()
    const { rerender } = render(<ConversationAgentConfiguration backendSwitchDisabled agent={{
      id: 'agent', name: 'Assistant', options: [serviceOption], value, onChange, onSave: vi.fn(), status: 'saved',
      modelSources: sources, onSwitchModelSource: onSwitch,
    }} />)
    const model = screen.getByRole('button', { name: 'Model' })
    expect(model).toBeEnabled()
    fireEvent.click(model)
    expect(screen.getByRole('option', { name: 'MiniMax-M2' })).toBeEnabled()
    expect(screen.getByRole('option', { name: 'Big Pickle (opencode/big-pickle)' })).toBeDisabled()
    fireEvent.click(screen.getByRole('option', { name: 'MiniMax-M2' }))
    expect(onChange).toHaveBeenCalledWith([expect.objectContaining({ category: 'model', value: 'MiniMax-M2' })])
    expect(onSwitch).not.toHaveBeenCalled()
    expect(screen.queryByRole('group', { name: 'Model source of Assistant' })).not.toBeInTheDocument()

    rerender(<ConversationAgentConfiguration backendSwitchDisabled agent={{
      ...agentConfig, onSave: vi.fn(), status: 'saved',
    }} />)
    expect(screen.getByRole('button', { name: 'Model' })).toBeEnabled()
  })
})

describe('temporary empty model list, legacy Cursor variant compatibility, and retired model distinction', () => {
  it('distinguishes temporarily unavailable list, kept legacy Cursor default[], and genuinely retired concrete models', () => {
    const saved: SessionConfigSelection[] = [{ id: 'model', type: 'select', category: 'model', value: 'default[]' }]
    const onChange = vi.fn()
    const onRetry = vi.fn()
    const { rerender } = render(<ConversationAgentConfiguration agent={{
      id: 'cursor-agent', name: 'Cursor', runtimeKey: 'acp_cursor', options: [], value: saved, persistedValue: saved,
      onChange, status: 'saved', onSave: vi.fn(), onRetryModelList: onRetry,
    }} />)
    const note = screen.getByRole('note')
    expect(note).toHaveTextContent('Model list is temporarily unavailable. Saved model “default[]” is kept')
    expect(note).not.toHaveTextContent('absent from the latest model list')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onRetry).toHaveBeenCalledTimes(1)
    expect(mergeSessionConfig([], saved)).toEqual(saved)

    const recoveredOptions = [{
      id: 'model', name: 'Model', description: null, category: 'model', type: 'select' as const, current_value: 'default',
      options: [
        { value: 'default', name: 'Auto', description: null, group: null },
        { value: 'claude-4.5-sonnet', name: 'Claude 4.5 Sonnet', description: null, group: null },
      ],
    }]
    rerender(<ConversationAgentConfiguration agent={{
      id: 'cursor-agent', name: 'Cursor', runtimeKey: 'acp_cursor', options: recoveredOptions, value: saved, persistedValue: saved,
      onChange, status: 'saved', onSave: vi.fn(),
    }} />)
    // Legacy `default[]` on a parameterized Cursor list is kept for compatibility, NOT labeled retired/absent!
    const legacyNote = screen.getByRole('note')
    expect(legacyNote).toHaveTextContent('Saved legacy model format “default[]” is kept for compatibility')
    expect(legacyNote).not.toHaveTextContent('absent from the latest model list')
    expect(screen.getByRole('button', { name: 'Model' })).toHaveTextContent('default[]')
    fireEvent.click(screen.getByRole('button', { name: 'Model' }))
    fireEvent.click(screen.getByRole('option', { name: 'Claude 4.5 Sonnet' }))
    expect(onChange).toHaveBeenCalledWith([{ id: 'model', type: 'select', category: 'model', value: 'claude-4.5-sonnet' }])

    // Truly absent concrete model still shows the retirement/absent warning.
    const retired: SessionConfigSelection[] = [{ id: 'model', type: 'select', category: 'model', value: 'retired-concrete-model' }]
    rerender(<ConversationAgentConfiguration agent={{
      id: 'cursor-agent', name: 'Cursor', runtimeKey: 'acp_cursor', options: recoveredOptions, value: retired, persistedValue: retired,
      onChange, status: 'saved', onSave: vi.fn(),
    }} />)
    expect(screen.getByRole('note')).toHaveTextContent('Saved model “retired-concrete-model” is absent from the latest model list')

    const savedPresent: SessionConfigSelection[] = [{ id: 'model', type: 'select', category: 'model', value: 'claude-4.5-sonnet' }]
    rerender(<ConversationAgentConfiguration agent={{
      id: 'cursor-agent', name: 'Cursor', runtimeKey: 'acp_cursor', options: recoveredOptions, value: savedPresent, persistedValue: savedPresent,
      onChange, status: 'saved', onSave: vi.fn(),
    }} />)
    expect(screen.queryByRole('note')).not.toBeInTheDocument()
  })

  it('keeps the service-bound billing warning untouched even when boundService is set with empty options', () => {
    const saved: SessionConfigSelection[] = [{ id: 'model', type: 'select', category: 'model', value: 'MiniMax-M2.5' }]
    render(<ConversationAgentConfiguration agent={{
      id: 'svc-agent', name: 'MiniMax', options: [], value: saved, persistedValue: saved, boundService: true, onChange: vi.fn(), status: 'saved', onSave: vi.fn(),
    }} />)
    expect(screen.getByRole('note')).toHaveTextContent('not on the list this service can confirm')
  })

  it('unifies display and retry predicates for native Cursor mode-only and default-only catalogs without altering other vendors', () => {
    const modeOnly = [{
      id: 'mode', name: 'Mode', description: null, category: 'mode' as const, type: 'select' as const,
      current_value: 'agent', options: [{ value: 'agent', name: 'Agent', description: null, group: null }],
    }]
    const defaultOnly = [
      ...modeOnly,
      {
        id: 'model', name: 'Model', description: null, category: 'model' as const, type: 'select' as const,
        current_value: 'default', options: [{ value: 'default', name: 'Auto', description: null, group: null }],
      },
    ]
    const savedLegacy: SessionConfigSelection[] = [{ id: 'model', type: 'select', category: 'model', value: 'default[]' }]
    const savedDefault: SessionConfigSelection[] = [{ id: 'model', type: 'select', category: 'model', value: 'default' }]

    // Native Cursor: mode-only and real default-only are both temporarily unavailable (never ready, never retired!).
    expect(isModelListTemporarilyUnavailable(modeOnly, { runtimeKey: 'acp_cursor' })).toBe(true)
    expect(isModelListTemporarilyUnavailable(defaultOnly, { runtimeKey: 'acp_cursor' })).toBe(true)
    // Other native vendors & bound services are unchanged.
    expect(isModelListTemporarilyUnavailable([], { runtimeKey: 'claude_code' })).toBe(false)
    expect(isModelListTemporarilyUnavailable(modeOnly, { runtimeKey: 'claude_code' })).toBe(false)
    expect(isModelListTemporarilyUnavailable(defaultOnly, { runtimeKey: 'claude_code' })).toBe(false)
    expect(isModelListTemporarilyUnavailable(modeOnly, { boundService: true, runtimeKey: 'acp_cursor' })).toBe(false)

    const onRetry = vi.fn()
    const { rerender } = render(<ConversationAgentConfiguration agent={{
      id: 'cursor-agent', name: 'Cursor', runtimeKey: 'acp_cursor', options: modeOnly, value: savedLegacy, persistedValue: savedLegacy,
      onChange: vi.fn(), status: 'saved', onSave: vi.fn(), onRetryModelList: onRetry,
    }} />)
    expect(screen.getByRole('note')).toHaveTextContent('Model list is temporarily unavailable. Saved model “default[]” is kept')
    expect(screen.getByRole('note')).not.toHaveTextContent('absent from the latest model list')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onRetry).toHaveBeenCalledTimes(1)

    // Real default-only (no concrete switchable models) with saved default[]: STILL temporarily unavailable + Retry (not premature legacy note or retired warning).
    rerender(<ConversationAgentConfiguration agent={{
      id: 'cursor-agent', name: 'Cursor', runtimeKey: 'acp_cursor', options: defaultOnly, value: savedLegacy, persistedValue: savedLegacy,
      onChange: vi.fn(), status: 'saved', onSave: vi.fn(), onRetryModelList: onRetry,
    }} />)
    expect(screen.getByRole('note')).toHaveTextContent('Model list is temporarily unavailable. Saved model “default[]” is kept')
    expect(screen.getByRole('note')).not.toHaveTextContent('Saved legacy model format')
    expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible()

    // Real default-only with saved 'default' also shows unavailable empty note + Retry button.
    rerender(<ConversationAgentConfiguration agent={{
      id: 'cursor-agent', name: 'Cursor', runtimeKey: 'acp_cursor', options: defaultOnly, value: savedDefault, persistedValue: savedDefault,
      onChange: vi.fn(), status: 'saved', onSave: vi.fn(), onRetryModelList: onRetry,
    }} />)
    expect(screen.getByRole('note')).toHaveTextContent('Model list is temporarily unavailable; you can choose or switch models once the list loads.')
    expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible()

    // Non-Cursor native runtime with mode-only still flags a missing saved model as absent and hides Cursor retry.
    const savedConcrete: SessionConfigSelection[] = [{ id: 'model', type: 'select', category: 'model', value: 'retired-claude' }]
    rerender(<ConversationAgentConfiguration agent={{
      id: 'claude-agent', name: 'Claude', runtimeKey: 'claude_code', options: modeOnly, value: savedConcrete, persistedValue: savedConcrete,
      onChange: vi.fn(), status: 'saved', onSave: vi.fn(), onRetryModelList: onRetry,
    }} />)
    expect(screen.getByRole('note')).toHaveTextContent('Saved model “retired-claude” is absent from the latest model list')
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  })

  it('bounds automatic recovery retries, aborts on conversation switch, and supports focus/manual retry without infinite polling', async () => {
    vi.useFakeTimers()
    try {
      const signals: AbortSignal[] = []
      const retry = vi.fn(async (signal: AbortSignal) => { signals.push(signal) })
      function Harness({ active, needsRecovery, identity }: { active: boolean; needsRecovery: boolean; identity: string }) {
        const { retrying, retryNow } = useBoundedModelListRecovery({
          active, needsRecovery, identity, retry, delaysMs: [100, 200],
        })
        return <button type="button" onClick={retryNow} disabled={retrying}>RetryNow</button>
      }
      const { rerender } = render(<Harness active needsRecovery identity="conv-1" />)
      await act(async () => { await vi.advanceTimersByTimeAsync(100) })
      expect(retry).toHaveBeenCalledTimes(1)
      await act(async () => { await vi.advanceTimersByTimeAsync(200) })
      expect(retry).toHaveBeenCalledTimes(2)
      // Bounded: no infinite polling after cap is reached.
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
      expect(retry).toHaveBeenCalledTimes(2)

      // Returning from login tab (window focus) triggers one bounded retry cycle after cooldown.
      await act(async () => {
        window.dispatchEvent(new Event('focus'))
        await Promise.resolve()
      })
      expect(retry).toHaveBeenCalledTimes(3)

      // Switching conversations aborts an in-flight retry and resets cleanly.
      let resolveInFlight!: () => void
      retry.mockImplementationOnce(async (signal: AbortSignal) => {
        signals.push(signal)
        await new Promise<void>(resolve => { resolveInFlight = resolve })
      })
      fireEvent.click(screen.getByRole('button', { name: 'RetryNow' }))
      const inFlightSignal = signals.at(-1)!
      expect(inFlightSignal.aborted).toBe(false)
      rerender(<Harness active needsRecovery identity="conv-2" />)
      expect(inFlightSignal.aborted).toBe(true)
      resolveInFlight()
      await act(async () => { await Promise.resolve() })

      // Stopping recovery once model list loads prevents further timers.
      rerender(<Harness active needsRecovery={false} identity="conv-2" />)
      const countAtRecovery = retry.mock.calls.length
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
      expect(retry).toHaveBeenCalledTimes(countAtRecovery)
    } finally {
      vi.useRealTimers()
    }
  })

  it('retains a persisted model in mergeSessionConfig when a partial catalog includes a same-id model option with empty choices', () => {
    const partialCatalog = [
      { id: 'model', name: 'Model', description: null, category: 'model' as const, type: 'select' as const, current_value: 'default', options: [] },
      {
        id: 'mode', name: 'Mode', description: null, category: 'mode' as const, type: 'select' as const, current_value: 'agent',
        options: [
          { value: 'agent', name: 'Agent', description: null, group: null },
          { value: 'plan', name: 'Plan', description: null, group: null },
        ],
      },
    ]
    const savedLegacy: SessionConfigSelection[] = [{ id: 'model', type: 'select', category: 'model', value: 'default[]' }]
    const savedConcrete: SessionConfigSelection[] = [{ id: 'model', type: 'select', category: 'model', value: 'claude-4.5-sonnet' }]

    expect(mergeSessionConfig(partialCatalog, savedLegacy)).toEqual([
      { id: 'mode', type: 'select', category: 'mode', value: 'agent' },
      { id: 'model', type: 'select', category: 'model', value: 'default[]' },
    ])
    expect(mergeSessionConfig(partialCatalog, savedConcrete)).toEqual([
      { id: 'mode', type: 'select', category: 'mode', value: 'agent' },
      { id: 'model', type: 'select', category: 'model', value: 'claude-4.5-sonnet' },
    ])
    // Without a persisted model, an empty model option must never synthesize a default choice.
    expect(mergeSessionConfig(partialCatalog, [])).toEqual([
      { id: 'mode', type: 'select', category: 'mode', value: 'agent' },
    ])
  })

  it('uses a non-decreasing default backoff schedule extending past 45s with a hard upper bound', async () => {
    const totalMs = MODEL_LIST_RECOVERY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0)
    expect(totalMs).toBeGreaterThan(45_000)
    for (let i = 1; i < MODEL_LIST_RECOVERY_DELAYS_MS.length; i += 1) {
      expect(MODEL_LIST_RECOVERY_DELAYS_MS[i]).toBeGreaterThanOrEqual(MODEL_LIST_RECOVERY_DELAYS_MS[i - 1]!)
    }

    vi.useFakeTimers()
    try {
      const retry = vi.fn(async () => undefined)
      function DefaultHarness() {
        const { retrying, retryNow } = useBoundedModelListRecovery({
          active: true, needsRecovery: true, identity: 'conv-default-backoff', retry,
        })
        return <button type="button" onClick={retryNow} disabled={retrying}>RetryNow</button>
      }
      render(<DefaultHarness />)
      // After 30s, retries are still active (covering Host 15s × 2 sampling).
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
      const countAt30s = retry.mock.calls.length
      expect(countAt30s).toBeLessThan(MODEL_LIST_RECOVERY_DELAYS_MS.length)

      // Advancing past the full window fires the remaining bounded attempts (including >45s).
      await act(async () => { await vi.advanceTimersByTimeAsync(totalMs) })
      expect(retry).toHaveBeenCalledTimes(MODEL_LIST_RECOVERY_DELAYS_MS.length)

      // Hard cap: no further automatic polling once the bounded window is exhausted.
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
      expect(retry).toHaveBeenCalledTimes(MODEL_LIST_RECOVERY_DELAYS_MS.length)

      // Manual retry remains available even after automatic backoff is exhausted.
      fireEvent.click(screen.getByRole('button', { name: 'RetryNow' }))
      await act(async () => { await Promise.resolve() })
      expect(retry).toHaveBeenCalledTimes(MODEL_LIST_RECOVERY_DELAYS_MS.length + 1)
    } finally {
      vi.useRealTimers()
    }
  })
})
