import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Loader2, Plus, RefreshCw } from 'lucide-react'
import { providersApi, type ModelProviderOut } from '../../api/client'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { Select } from '../../components/ui/select'
import { useAppTranslation } from '../../i18n'
import { errMsg } from '../../lib/utils'
import AddModelServiceDialog from './AddModelServiceDialog'
import { modelsAreClosedList, readProviderModels } from './providerModels'
import type { AddProviderMode } from './types'

export interface ProviderSelection { provider_id: string; model: string }

interface ProviderSelectorProps {
  /** `null` is the choice without a service: `native` where one is offered, else the default. */
  value: ProviderSelection | null
  onChange: (value: ProviderSelection | null) => void
  /**
   * The runtime's own account on the chosen Host, offered beside the services
   * as one more source. With it, a saved service that can no longer be used is
   * shown as such instead of being replaced: that would change what is spent.
   */
  native?: { label: string; hint?: ReactNode }
  /** Only the Host's own account: this runtime takes no model service. A saved one stays visible so it can be left. */
  servicesUnsupported?: string | null
  /** When true, a service must be chosen. */
  required?: boolean
  requireClaudeCompatible?: boolean
  requireOpenAiCompatible?: boolean
  /** The runtime follows each service's vendor protocol (`provider_api: 'vendor'`, OpenCode):
   *  an Anthropic-protocol vendor needs its Claude-compatible URL, an OpenAI-protocol vendor its
   *  OpenAI-compatible URL, and any other protocol cannot be bound. */
  requireVendorCompatible?: boolean
  providerFilter?: (provider: ModelProviderOut) => string | null
  defaultModelForProvider?: (provider: ModelProviderOut) => string | null | undefined
  /** What "Add a service" sets up. */
  addMode?: AddProviderMode
  disabled?: boolean
  emptyLabel?: string
  /** A service added from here, for a page that lists services itself. */
  onProviderAdded?: (provider: ModelProviderOut) => void
  /** Names the source control where a page shows several. */
  ariaLabel?: string
  /** The Space whose services are offered, when it is not the one on screen. Mount anew for another one. */
  spaceId?: string
  /** Its name, so a service added here says which Space gets it. */
  spaceName?: string
}

const NATIVE = ''
const UNSET = '__choose__'
const OTHER_MODEL = '__other__'

/**
 * Where a model comes from and which model it is: the one control for both,
 * used wherever a model source is chosen. A new service always starts without
 * the previous service's model.
 */
export default function ProviderSelector({
  value, onChange, native, servicesUnsupported = null, required = false,
  requireClaudeCompatible = false, requireOpenAiCompatible = false, requireVendorCompatible = false,
  providerFilter, defaultModelForProvider, addMode = 'chat', disabled = false, emptyLabel, ariaLabel, onProviderAdded, spaceId, spaceName,
}: ProviderSelectorProps) {
  const { t } = useAppTranslation()
  const [providers, setProviders] = useState<ModelProviderOut[]>([])
  const [loadError, setLoadError] = useState<string | null>(null)
  // Which service `models` was read for: a list still showing the previous
  // service must not be applied to the next one.
  const [catalog, setCatalog] = useState<{ providerId: string; models: string[]; failed: boolean } | null>(null)
  const [typing, setTyping] = useState(false)
  const [loading, setLoading] = useState(true)
  const [adding, setAdding] = useState(false)

  const loadProviders = useCallback(() => {
    setLoadError(null)
    return (spaceId ? providersApi.usable({ spaceId }) : providersApi.usable())
      .then(setProviders)
      .catch(error => { setProviders([]); setLoadError(errMsg(error)) })
      .finally(() => setLoading(false))
  }, [spaceId])
  useEffect(() => { void loadProviders() }, [loadProviders])

  // Vendor → protocol, read from the server's registry rather than guessed here.
  // Null until loaded (or when not needed): nothing is blocked on a lookup that has not answered.
  const [vendorProtocols, setVendorProtocols] = useState<Map<string, string> | null>(null)
  useEffect(() => {
    if (!requireVendorCompatible) { setVendorProtocols(null); return }
    let cancelled = false
    providersApi.vendors()
      .then(vendors => { if (!cancelled) setVendorProtocols(new Map(vendors.map(v => [v.id, v.protocol]))) })
      .catch(() => { if (!cancelled) setVendorProtocols(null) })
    return () => { cancelled = true }
  }, [requireVendorCompatible])

  const incompatibleReason = useCallback((provider: ModelProviderOut): string | null => {
    // A connected subscription serves its owner's work inside Rainver; a runtime on a Host is never handed it.
    if (native && provider.has_subscription) return t('model_source.reason_subscription')
    if (requireClaudeCompatible && !provider.claude_compatible_base_url) return t('model_source.reason_no_claude_url')
    if (requireOpenAiCompatible && !provider.openai_compatible_base_url) return t('model_source.reason_no_openai_url')
    if (requireVendorCompatible && vendorProtocols) {
      const protocol = vendorProtocols.get(provider.provider_type)
      if (protocol === 'anthropic_messages') {
        if (!provider.claude_compatible_base_url) return t('model_source.reason_no_claude_url')
      } else if (protocol === 'openai_completions') {
        if (!provider.openai_compatible_base_url) return t('model_source.reason_no_openai_url')
      } else {
        return t('model_source.reason_protocol')
      }
    }
    return providerFilter?.(provider) ?? null
  }, [native, providerFilter, requireClaudeCompatible, requireOpenAiCompatible, requireVendorCompatible, t, vendorProtocols])

  const selectedProvider = providers.find(provider => provider.id === value?.provider_id) ?? null
  const selectedReason = selectedProvider ? incompatibleReason(selectedProvider) : null
  // A saved service this Space can no longer use (disabled, revoked, removed).
  const missing = Boolean(value?.provider_id) && !loading && !loadError && !selectedProvider
  useEffect(() => {
    if (!native && selectedProvider && selectedReason) onChange(null)
  }, [native, onChange, selectedProvider, selectedReason])

  const selectedKey = selectedProvider ? `${selectedProvider.id}:${selectedProvider.updated_at ?? ''}` : null
  useEffect(() => {
    setTyping(false)
    setCatalog(null)
    if (!selectedProvider || servicesUnsupported) return
    let current = true
    const provider = selectedProvider
    readProviderModels(provider, spaceId)
      .then(models => { if (current) setCatalog({ providerId: provider.id, models, failed: false }) })
      .catch(() => {
        if (!current) return
        const known = provider.available_models ?? []
        setCatalog({ providerId: provider.id, models: known.length ? known : provider.default_model ? [provider.default_model] : [], failed: true })
      })
    return () => { current = false }
  }, [selectedKey, servicesUnsupported, spaceId])

  const loaded = catalog && catalog.providerId === value?.provider_id ? catalog : null
  const models = useMemo(() => loaded?.models ?? [], [loaded])
  // An unset model takes the service's own default when it is listed, else the
  // first listed one: what is shown is always what would be saved.
  useEffect(() => {
    if (!value?.provider_id || value.model || typing || disabled || models.length === 0) return
    const preferred = selectedProvider?.default_model
    onChange({ ...value, model: preferred && models.includes(preferred) ? preferred : models[0]! })
  }, [disabled, models, onChange, selectedProvider, typing, value])

  const pickProvider = useCallback((provider: ModelProviderOut) => {
    onChange({ provider_id: provider.id, model: defaultModelForProvider?.(provider) ?? '' })
  }, [defaultModelForProvider, onChange])

  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  async function added(provider: ModelProviderOut) {
    setAdding(false)
    await loadProviders()
    if (!alive.current) return
    // The server's answer, kept even when the reread failed; one this place cannot use is listed with its reason, not chosen.
    setProviders(current => current.some(item => item.id === provider.id) ? current : [provider, ...current])
    if (!incompatibleReason(provider)) pickProvider(provider)
    onProviderAdded?.(provider)
  }

  if (loading) {
    return <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />{t('model_source.loading')}</p>
  }

  const selectable = providers.filter(provider => incompatibleReason(provider) === null)
  const closed = modelsAreClosedList(selectedProvider)
  const sourceValue = value === null ? (required && !native ? UNSET : NATIVE) : value.provider_id || UNSET
  const services = servicesUnsupported ? [] : providers.map(provider => {
    const reason = incompatibleReason(provider)
    return { value: provider.id, label: `${provider.name} (${provider.provider_type})${reason ? ` — ${reason}` : ''}`, disabled: reason !== null }
  })
  const nativeOption = { value: NATIVE, label: native?.label ?? emptyLabel ?? t('model_source.default_source') }
  const sourceOptions = [
    ...(sourceValue === UNSET ? [{ value: UNSET, label: t('model_source.choose_service'), disabled: true }] : []),
    ...(value?.provider_id && (missing || loadError || servicesUnsupported) ? [{
      value: value.provider_id,
      label: servicesUnsupported ? t('model_source.saved_service') : t(loadError ? 'model_source.saved_service' : 'model_source.saved_service_missing'),
      disabled: true,
    }] : []),
    // Services first: they work the same on every Host. The Host's own account follows.
    ...(native ? [...services, nativeOption] : required ? services : [nativeOption, ...services]),
  ]

  return (
    <div className="space-y-3" data-testid="model-source">
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <span className="text-xs font-medium text-muted-foreground">{t('model_source.source_label')}</span>
          {!disabled && !servicesUnsupported && (
            <span className="flex items-center gap-1">
              <Button type="button" size="sm" variant="ghost" onClick={() => void loadProviders()}><RefreshCw className="size-3.5" />{t('model_source.refresh')}</Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setAdding(true)}><Plus className="size-3.5" />{t('model_source.add')}</Button>
            </span>
          )}
        </div>
        <Select ariaLabel={ariaLabel ?? t('model_source.source_label')} value={sourceValue} options={sourceOptions} disabled={disabled} wrapLabels
          onChange={next => {
            if (next === sourceValue) return
            if (next === NATIVE) { onChange(null); return }
            const provider = providers.find(candidate => candidate.id === next)
            if (provider) pickProvider(provider)
          }} />
      </div>

      {loadError && <p role="alert" className="text-sm text-destructive">{t('model_source.load_failed', { detail: loadError })}</p>}
      {value && servicesUnsupported && <p role="alert" className="text-sm text-destructive">{servicesUnsupported}</p>}
      {missing && !servicesUnsupported && <p role="alert" className="text-sm text-destructive">{t('model_source.missing_hint')}</p>}
      {native && selectedReason && !servicesUnsupported && <p role="alert" className="text-sm text-destructive">{t('model_source.incompatible_hint', { reason: selectedReason })}</p>}
      {value === null && native?.hint && <div className="text-sm text-muted-foreground">{native.hint}</div>}
      {!servicesUnsupported && !loadError && selectable.length === 0 && (
        <p className="text-sm text-muted-foreground">{t(providers.length === 0 ? 'model_source.none_yet' : 'model_source.none_usable')}{' '}{t(disabled ? 'model_source.ask_admin' : 'model_source.add_or_ask')}</p>
      )}

      {value?.provider_id && selectedProvider && !servicesUnsupported && (
        <>
          <div className="space-y-1.5">
            <span className="block text-xs font-medium text-muted-foreground">{t('model_source.model_label')}</span>
            {!loaded ? (
              <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />{t('model_source.models_loading', { name: selectedProvider.name })}</p>
            ) : models.length > 0 && !typing ? (
              <Select ariaLabel={t('model_source.model_label')} className="font-mono" value={value.model} disabled={disabled}
                options={[
                  // A model set elsewhere (a task default) and not listed stays shown.
                  ...(value.model && !models.includes(value.model) ? [{ value: value.model, label: value.model }] : []),
                  ...models.map(model => ({ value: model, label: model })),
                  ...(closed ? [] : [{ value: OTHER_MODEL, label: t('model_source.other_model') }]),
                ]}
                onChange={next => {
                  if (next === OTHER_MODEL) { setTyping(true); onChange({ ...value, model: '' }) } else onChange({ ...value, model: next })
                }} />
            ) : closed ? (
              <p className="text-sm text-muted-foreground">{value.model || t('model_source.no_models', { name: selectedProvider.name })}</p>
            ) : (
              <div className="flex gap-2">
                <Input aria-label={t('model_source.model_label')} autoFocus={typing} className="min-w-0 flex-1 font-mono" disabled={disabled}
                  value={value.model} placeholder={t('model_source.model_placeholder')} onChange={event => onChange({ ...value, model: event.target.value })} />
                {typing && <Button type="button" variant="outline" onClick={() => { setTyping(false); onChange({ ...value, model: '' }) }}>{t('model_source.back_to_list')}</Button>}
              </div>
            )}
            {loaded?.failed && <p className="text-xs text-muted-foreground">{t(models.length > 0 ? 'model_source.models_failed' : 'model_source.models_failed_none')}</p>}
          </div>
          <p className="text-xs text-muted-foreground" data-testid="model-source-owner">
            {t(selectedProvider.manageable === false ? 'model_source.owner_other' : 'model_source.owner_you')}{' '}{t(usageKey(selectedProvider))}
          </p>
        </>
      )}

      <AddModelServiceDialog spaceId={spaceId} spaceName={spaceName} open={adding} mode={addMode} onClose={() => setAdding(false)} onAdded={provider => void added(provider)} />
    </div>
  )
}

/** Whose account a call spends. A plan behind an API key is the vendor's business and is never claimed here. */
function usageKey(provider: ModelProviderOut): string {
  if (provider.has_subscription) return 'model_source.usage_subscription'
  if (provider.deployment === 'trusted_local') return 'model_source.usage_local'
  return 'model_source.usage_key'
}
