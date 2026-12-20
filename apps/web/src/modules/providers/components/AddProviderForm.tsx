import { useMountedSession } from '../../../hooks/useMountedSession'
import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import ProviderDeploymentSelect from './ProviderDeploymentSelect'
import { Loader2, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { providersApi, type ModelProviderOut, type ProviderDeployment, type ProviderPresetOut, type ProviderType, type ProviderVendorOut } from '../../../api/client'
import { commandOutcomeUnknown } from '../../../api/operations'
import { Button } from '../../../components/ui/button'
import { Input } from '../../../components/ui/input'
import { useAppTranslation } from '../../../i18n'
import { errMsg } from '../../../lib/utils'
import NetworkProfileSelector from '../../network_profiles/NetworkProfileSelector'
import {
  apiKeyRequiredForVendor,
  defaultBaseUrl,
  defaultEmbeddingDimensions,
  embeddingDimensionOptions,
} from '../providerMetadata'
import type { AddProviderMode } from '../types'
import { ProviderCapabilityNotice } from './ProviderCapability'
import ProviderTypeSelect from './ProviderTypeSelect'

const CUSTOM_PRESET_ID = 'custom'

export default function AddProviderForm({
  onAdded,
  canCreate,
  mode,
  setMode,
  presets,
  vendors,
  embedded = false,
  spaceId,
}: {
  onAdded: (provider: ModelProviderOut) => void
  canCreate: boolean
  mode: AddProviderMode | null
  setMode: (v: AddProviderMode | null) => void
  presets: ProviderPresetOut[]
  vendors: readonly ProviderVendorOut[]
  /** Inside a dialog that already names it; it adds one service and never changes the Space's default. */
  embedded?: boolean
  /** The Space it is added to, when it is not the one on screen. */
  spaceId?: string
}) {
  const { t } = useAppTranslation()
  const inScope = useMountedSession()
  const [presetId, setPresetId] = useState(CUSTOM_PRESET_ID)
  const [name, setName] = useState('')
  const [providerType, setProviderType] = useState<ProviderType>('openai')
  const [apiKey, setApiKey] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [claudeCompatibleBaseUrl, setClaudeCompatibleBaseUrl] = useState('')
  const [openAiCompatibleBaseUrl, setOpenAiCompatibleBaseUrl] = useState('')
  const [deployment, setDeployment] = useState<ProviderDeployment>('cloud')
  const [networkProfileId, setNetworkProfileId] = useState<string | null>(null)
  const [embeddingDimensions, setEmbeddingDimensions] = useState('1536')
  const [isDefault, setIsDefault] = useState(false)
  const [saving, setSaving] = useState(false)
  const unsettled = useRef<{ body: string; key: string } | null>(null)

  function resetProviderFields() {
    setPresetId(CUSTOM_PRESET_ID)
    setName('')
    setProviderType('openai')
    setApiKey('')
    setBaseUrl('')
    setClaudeCompatibleBaseUrl('')
    setOpenAiCompatibleBaseUrl('')
    setDeployment('cloud')
    setNetworkProfileId(null)
    setEmbeddingDimensions('1536')
    setIsDefault(false)
  }

  function reset() {
    resetProviderFields()
    setMode(null)
  }

  function presetById(id: string): ProviderPresetOut | null {
    return presets.find(candidate => candidate.id === id) ?? null
  }

  function firstPresetForMode(nextMode: AddProviderMode): ProviderPresetOut | null {
    const preferredId = nextMode === 'embedding'
      ? 'cohere_embedding'
      : nextMode === 'rerank'
        ? 'cohere_rerank'
        : null
    return (preferredId ? presetById(preferredId) : null)
      ?? presets.find(candidate => candidate.mode === nextMode)
      ?? null
  }

  function selectCustomVendor(value: ProviderType) {
    setPresetId(CUSTOM_PRESET_ID)
    setProviderType(value)
    setBaseUrl(defaultBaseUrl(value, vendors))
    setClaudeCompatibleBaseUrl('')
    setOpenAiCompatibleBaseUrl('')
    setDeployment('cloud')
    setApiKey('')
  }

  function applyPreset(nextPresetId: string) {
    if (nextPresetId === CUSTOM_PRESET_ID) {
      selectCustomVendor(providerType)
      setName('')
      return
    }
    const preset = presetById(nextPresetId)
    if (!preset) return
    // A different preset can send credentials to a different region.
    setApiKey('')
    setPresetId(nextPresetId)
    setName(preset.name)
    setProviderType(preset.provider_type)
    setBaseUrl(preset.base_url)
    setClaudeCompatibleBaseUrl(preset.claude_compatible_base_url ?? '')
    setOpenAiCompatibleBaseUrl(preset.openai_compatible_base_url ?? '')
    if (preset.mode === 'embedding') {
      setEmbeddingDimensions(String(preset.embedding_dimensions ?? defaultEmbeddingDimensions(preset.provider_type)))
    }
  }

  function startAdd(nextMode: AddProviderMode) {
    resetProviderFields()
    setMode(nextMode)
    if (nextMode === 'chat') return
    const preset = firstPresetForMode(nextMode)
    if (preset) applyPreset(preset.id)
  }

  useEffect(() => {
    if (!embedded || !mode || mode === 'chat') return
    const preset = firstPresetForMode(mode)
    if (preset) applyPreset(preset.id)
    // Once, for the mode the dialog opened with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const fieldId = useId()

  async function handleSubmit(event: FormEvent) {
    event.preventDefault()
    if (!canCreate) {
      toast.error(t('provider_form.select_space'))
      return
    }
    const selectedPreset = presetId === CUSTOM_PRESET_ID ? null : presetById(presetId)
    const keyRequired = selectedPreset?.api_key_required ?? apiKeyRequiredForVendor(providerType, vendors)
    if (keyRequired && !apiKey.trim()) {
      toast.error(t('provider_form.key_required'))
      return
    }
    if (!selectedPreset && !baseUrl.trim()) {
      toast.error(t('provider_form.url_required'))
      return
    }
    if (mode !== 'chat' && !selectedPreset) {
      toast.error(t('provider_form.preset_required'))
      return
    }

    const parsedDimensions = Number(embeddingDimensions)
    if (mode === 'embedding' && (!Number.isInteger(parsedDimensions) || parsedDimensions < 64 || parsedDimensions > 4096)) {
      toast.error(t('provider_form.dimensions_range'))
      return
    }

    setSaving(true)
    try {
      const preset = selectedPreset && {
        preset_id: selectedPreset.id,
        api_key: apiKey.trim() || undefined,
        name: name.trim() || undefined,
        embedding_dimensions: mode === 'embedding' ? parsedDimensions : undefined,
        network_profile_id: networkProfileId,
        is_default: isDefault,
      }
      const custom = {
        name: name.trim() || providerType,
        provider_type: providerType,
        api_key: apiKey.trim() || undefined,
        base_url: baseUrl.trim(),
        deployment,
        network_profile_id: networkProfileId,
        claude_compatible_base_url: claudeCompatibleBaseUrl.trim() || undefined,
        openai_compatible_base_url: openAiCompatibleBaseUrl.trim() || undefined,
        is_default: isDefault,
      }
      // Pressed again after a lost answer, the same service is the same request, not a second one.
      const body = JSON.stringify(preset ?? custom)
      if (unsettled.current?.body !== body) unsettled.current = { body, key: crypto.randomUUID() }
      const { key } = unsettled.current
      const provider = preset
        ? (await providersApi.createFromPreset(preset, key, { spaceId })).provider
        : await providersApi.create(custom, key, { spaceId })
      unsettled.current = null
      if (!inScope()) return
      toast.success(t('provider_form.added'))
      reset()
      onAdded(provider)
    } catch (error) {
      if (!commandOutcomeUnknown(error)) unsettled.current = null
      if (inScope()) toast.error(errMsg(error))
    } finally {
      if (inScope()) setSaving(false)
    }
  }

  const selectedPreset = presetId === CUSTOM_PRESET_ID ? null : presetById(presetId)
  const keyRequired = selectedPreset?.api_key_required ?? apiKeyRequiredForVendor(providerType, vendors)

  if (!mode) {
    return (
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" size="sm" onClick={() => startAdd('chat')} disabled={!canCreate}>
          <Plus className="size-3.5 mr-1.5" />
          {t('provider_form.add_chat')}
        </Button>
        <Button variant="outline" size="sm" onClick={() => startAdd('embedding')} disabled={!canCreate || !firstPresetForMode('embedding')}>
          <Plus className="size-3.5 mr-1.5" />
          {t('provider_form.add_embedding')}
        </Button>
        <Button variant="outline" size="sm" onClick={() => startAdd('rerank')} disabled={!canCreate || !firstPresetForMode('rerank')}>
          <Plus className="size-3.5 mr-1.5" />
          {t('provider_form.add_rerank')}
        </Button>
      </div>
    )
  }

  const availablePresets = presets.filter(preset => preset.mode === mode)
  const vendor = vendors.find(candidate => candidate.id === providerType)
  const allowCustomPreset = mode === 'chat'
  const formTitle = mode === 'embedding'
    ? t('provider_form.add_embedding')
    : mode === 'rerank'
      ? t('provider_form.add_rerank')
      : t('provider_form.add_chat')
  const dimensionOptions = selectedPreset?.embedding_dimension_options?.length
    ? selectedPreset.embedding_dimension_options
    : embeddingDimensionOptions(providerType)

  if (vendors.length === 0) {
    // Reached only when the registry failed to load. Offering a picker with no
    // options would also drop the API-key requirement, since that fact is the
    // registry's too.
    return (
      <div className="rounded-md border border-border bg-muted/60 px-3 py-2 text-xs text-muted-foreground">
        {t('provider_form.vendors_failed')}
      </div>
    )
  }

  return (
    <form onSubmit={handleSubmit} className={embedded ? 'space-y-3' : 'space-y-3 p-4 border border-border rounded-lg bg-accent/30'}>
      <div>
        {!embedded && <h2 className="text-sm font-medium text-foreground">{formTitle}</h2>}
        <p className="text-xs text-muted-foreground">
          {mode === 'embedding'
            ? t('provider_form.hint_embedding')
            : mode === 'rerank'
              ? t('provider_form.hint_rerank')
              : t('provider_form.hint_chat')}
        </p>
      </div>
      <div className="space-y-1.5">
        <label htmlFor={`${fieldId}-preset`} className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">{t('provider_form.preset')}</label>
        <select id={`${fieldId}-preset`}
          value={presetId}
          onChange={event => applyPreset(event.target.value)}
          className="flex h-9 w-full rounded-md border border-border bg-input px-3 text-sm"
        >
          {allowCustomPreset && <option value={CUSTOM_PRESET_ID}>{t('provider_form.custom')}</option>}
          {availablePresets.map(preset => (
            <option key={preset.id} value={preset.id}>{preset.label}</option>
          ))}
        </select>
      </div>
      {mode === 'chat' && !selectedPreset && (
        <div className="space-y-1.5">
          <label className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">{t('provider_form.protocol')}</label>
          <ProviderTypeSelect value={providerType} mode={mode} vendors={vendors} onChange={selectCustomVendor} />
        </div>
      )}
      <ProviderCapabilityNotice providerType={providerType} vendors={vendors} mode={mode} />
      <div className="space-y-1.5">
        <label htmlFor={`${fieldId}-name`} className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">{t('provider_form.name')}</label>
        <Input id={`${fieldId}-name`} value={name} onChange={event => setName(event.target.value)} placeholder={vendor?.display_name} className="text-sm" />
      </div>
      <div className="space-y-1.5">
        <label htmlFor={`${fieldId}-base`} className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">{t('provider_form.base_url')}</label>
        <Input id={`${fieldId}-base`}
          value={baseUrl}
          onChange={event => setBaseUrl(event.target.value)}
          placeholder={vendor?.default_base_url || (vendor?.protocol === 'anthropic_messages'
            ? 'https://gateway.example/anthropic'
            : 'https://gateway.example/v1')}
          className="font-mono text-sm"
          required={!selectedPreset}
          disabled={Boolean(selectedPreset)}
        />
      </div>
      {mode === 'chat' && (
        <>
          <div className="space-y-1.5">
            <label htmlFor={`${fieldId}-claude`} className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">{t('provider_form.claude_url')}</label>
            <Input id={`${fieldId}-claude`} value={claudeCompatibleBaseUrl} onChange={event => setClaudeCompatibleBaseUrl(event.target.value)} placeholder="https://api.example.com/anthropic" className="font-mono text-sm" disabled={Boolean(selectedPreset)} />
          </div>
          <div className="space-y-1.5">
            <label htmlFor={`${fieldId}-openai`} className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">{t('provider_form.openai_url')}</label>
            <Input id={`${fieldId}-openai`} value={openAiCompatibleBaseUrl} onChange={event => setOpenAiCompatibleBaseUrl(event.target.value)} placeholder="https://api.example.com/v1" className="font-mono text-sm" disabled={Boolean(selectedPreset)} />
          </div>
        </>
      )}
      {!selectedPreset && (
        <ProviderDeploymentSelect providerType={providerType} vendors={vendors} value={deployment} onChange={setDeployment} />
      )}
      <div className="space-y-1.5">
        <label className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">{t('workspace_ui.providers.card.network_label')}</label>
        <NetworkProfileSelector ariaLabel={t('workspace_ui.providers.card.network_label')} spaceId={spaceId} value={networkProfileId} onChange={setNetworkProfileId} />
      </div>
      <div className="space-y-1.5">
        <label htmlFor={`${fieldId}-key`} className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">
          {t(keyRequired ? 'provider_form.key_label_required' : 'provider_form.key_label_optional')}
        </label>
        <Input id={`${fieldId}-key`} type="password" value={apiKey} onChange={event => setApiKey(event.target.value)} placeholder="sk-..." className="font-mono text-sm" />
      </div>
      <p className="text-xs text-muted-foreground">{t('workspace_ui.providers.card.models_after_add')}</p>
      {mode === 'embedding' && (
        <div className="space-y-1.5">
          <label htmlFor={`${fieldId}-dimensions`} className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">{t('provider_form.dimensions')}</label>
          <select id={`${fieldId}-dimensions`}
            value={embeddingDimensions}
            onChange={event => setEmbeddingDimensions(event.target.value)}
            className="flex h-9 w-full rounded-md border border-border bg-input px-3 text-sm"
          >
            {dimensionOptions.map(value => (
              <option key={value} value={String(value)}>{value}</option>
            ))}
          </select>
          <p className="text-xs text-muted-foreground">{t('provider_form.dimensions_hint')}</p>
        </div>
      )}
      {!embedded && <label className="flex items-center gap-2 text-[13px]">
        <input type="checkbox" checked={isDefault} onChange={event => setIsDefault(event.target.checked)} className="accent-primary" />
        {t('provider_form.set_default')}
      </label>}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={saving}>{saving ? <Loader2 className="size-3.5 animate-spin" /> : t('provider_form.submit')}</Button>
        <Button type="button" size="sm" variant="outline" onClick={reset}>{t('provider_form.cancel')}</Button>
      </div>
    </form>
  )
}
