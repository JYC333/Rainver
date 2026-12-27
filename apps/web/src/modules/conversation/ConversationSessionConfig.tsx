import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { ChevronDown, SlidersHorizontal, Zap } from 'lucide-react'
import { toast } from 'sonner'
import { isCursorVariantModelValue, type ConversationAccountModel, type ConversationAccountModels, type ConversationBackendChange, type ConversationBackendIdentity, type ConversationModelSources } from '@rainver/protocol'
import { AccountModelConfirm, accountModelChoices, otherAccountModel, withAccountModels } from './AccountModels'
import { CloneModelSetting } from './CloneModelSetting'
import { ConversationBackendSwitch } from './ConversationBackendSwitch'
import type { RuntimeSessionConfigOption, RuntimeSessionConfigSelection } from '../../types/api'
import { Select, type SelectOption } from '../../components/ui/select'
import { Button } from '../../components/ui/button'
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger,
} from '../../components/ui/dialog'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '../../components/ui/tabs'
import { cn } from '../../lib/utils'
import { useAppTranslation } from '../../i18n'

export type SessionConfigSelection = RuntimeSessionConfigSelection

/** Selection order and catalog metadata do not change the submitted choices. */
export function sessionConfigKey(value: SessionConfigSelection[]): string {
  return JSON.stringify(value.map(({ id, type, value }) => [id, type, value])
    .sort((left, right) => String(left[0]).localeCompare(String(right[0]))))
}

const SOURCE_MARK = '\u001f'
export type ModelSourceIntent = { source: 'native_free' | 'service'; model: string; provider_id?: string }

function sourceChoiceValue(source: ModelSourceIntent['source'], model: string) {
  return `source${SOURCE_MARK}${source}${SOURCE_MARK}${model}`
}

function parseSourceChoice(value: string): ModelSourceIntent | null {
  const [mark, source, model] = value.split(SOURCE_MARK)
  if (mark !== 'source' || (source !== 'native_free' && source !== 'service') || !model || model === '\u0000') return null
  return { source, model }
}

function namedModels(models: Array<{ value: string; name: string }>, sameName: (name: string, value: string) => string) {
  const counts = new Map<string, number>()
  for (const model of models) counts.set(model.name, (counts.get(model.name) ?? 0) + 1)
  return models.map(model => ({
    value: model.value,
    label: (counts.get(model.name) ?? 0) > 1 ? sameName(model.name, model.value) : model.name,
  }))
}

/** Current-source values stay real. The other source is prefixed so it cannot be saved as this source's model. */
function modelSourceChoices(
  option: RuntimeSessionConfigOption,
  sources: ConversationModelSources,
  canSwitch: boolean,
  t: (key: string, values?: Record<string, string>) => string,
): SelectOption[] {
  if (option.type !== 'select') return []
  const serviceName = sources.service?.provider_name
    ? t('conversation_ui.model_source.service_group', { name: sources.service.provider_name })
    : t('conversation_ui.model_source.service_group_unnamed')
  const freeName = t('conversation_ui.model_source.free_group')
  // A long menu scrolls; the heading says how many models are under it, so the last ones are found.
  const counted = (name: string, count: number) => t('conversation_ui.model_source.group_count', { group: name, count: String(count) })
  const sameName = (name: string, value: string) => t('conversation_ui.model_source.same_name', { name, value })
  const real = namedModels(option.options.filter(choice => choice.value !== 'default').map(choice => ({
    value: choice.value, name: choice.name ?? choice.value,
  })), sameName).map(choice => ({ ...choice, disabled: false as boolean }))
  const serviceList = !sources.service || sources.service.unavailable ? []
    : sources.current === 'service'
      ? real
      : namedModels(sources.service.models, sameName).map(choice => ({
        value: sourceChoiceValue('service', choice.value), label: choice.label, disabled: !canSwitch,
      }))
  const serviceGroup = counted(serviceName, serviceList.length)
  const serviceModels = !sources.service ? []
    : sources.service.unavailable
      ? [{ value: sourceChoiceValue('service', '\u0000'), label: t('conversation_ui.model_source.service_unavailable'), groupLabel: serviceName, disabled: true }]
      : serviceList.map(choice => ({ ...choice, groupLabel: serviceGroup }))
  const freeList = sources.native_free?.unavailable ? []
    : sources.current === 'native_free'
      ? real
      : namedModels(sources.native_free?.models ?? [], sameName).map(choice => ({
        value: sourceChoiceValue('native_free', choice.value), label: choice.label, disabled: !canSwitch,
      }))
  const freeGroup = counted(freeName, freeList.length)
  const freeModels = sources.native_free?.unavailable
    ? [{
      value: sourceChoiceValue('native_free', '\u0000'),
      label: t(sources.native_free.unavailable === 'prices_unverified'
        ? 'conversation_ui.model_source.free_unverified'
        : 'conversation_ui.model_source.free_unavailable'),
      groupLabel: freeName,
      disabled: true,
    }]
    : freeList.map(choice => ({ ...choice, groupLabel: freeGroup }))
  return sources.current === 'service' ? [...serviceModels, ...freeModels] : [...freeModels, ...serviceModels]
}

export function ConversationSessionConfig({
  options,
  value,
  onChange,
  disabled,
  compact = false,
  modelSources,
  onSourceIntent,
  accountModels,
  onAccountIntent,
}: {
  options: RuntimeSessionConfigOption[]
  value: SessionConfigSelection[]
  onChange: (value: SessionConfigSelection[]) => void
  disabled?: boolean
  compact?: boolean
  modelSources?: ConversationModelSources
  /** Selecting the other source does not change the saved model until the person confirms. */
  onSourceIntent?: (intent: ModelSourceIntent) => void
  /** The models of the other accounts this conversation may use. */
  accountModels?: ConversationAccountModels
  /** Choosing a model only another account has; the saved model stays until the person confirms the move. */
  onAccountIntent?: (model: string) => void
}) {
  const { t } = useAppTranslation()
  const ordered = configurableOptions(options, Boolean(modelSources))
    .sort((left, right) => categoryOrder(left.category) - categoryOrder(right.category))
  const setValue = (option: RuntimeSessionConfigOption, next: string | boolean) => {
    onChange([
      ...value.filter(selection => selection.id !== option.id
        && !(option.category === 'model' && selection.category === 'model')),
      { id: option.id, type: option.type, value: next, category: option.category },
    ])
  }
  return ordered.map(option => {
    const selected = value.find(selection => selection.id === option.id)?.value ?? option.current_value
    if (option.type === 'boolean') {
      const active = typeof selected === 'boolean' ? selected : option.current_value
      const Icon = option.category === 'model_config' ? Zap : SlidersHorizontal
      return (
        <button
          key={option.id}
          type="button"
          role="switch"
          aria-checked={active}
          aria-label={option.name}
          title={option.description ?? option.name}
          disabled={disabled}
          onClick={() => setValue(option, !active)}
          className={cn(
            'flex h-7 items-center gap-1.5 rounded-md px-2 text-xs transition-colors disabled:opacity-50',
            active ? 'bg-accent text-foreground' : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground',
          )}
        >
          <Icon className="size-3.5" /> {option.name}
        </button>
      )
    }
    const modelValue = typeof selected === 'string' ? selected : option.current_value
    const sourced = option.category === 'model' && modelSources ? modelSourceChoices(option, modelSources, Boolean(onSourceIntent), t)
      : option.category === 'model' && accountModels ? accountModelChoices(option, accountModels, Boolean(onAccountIntent), t) : null
    const missingModel = !sourced && option.category === 'model' && !option.options.some(choice => choice.value === modelValue)
    const sourcedMissing = sourced && !sourced.some(choice => choice.value === modelValue)
    return (
      <div key={option.id} className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
      <span className={compact ? 'sr-only' : undefined}>{option.name}</span>
      <Select
        size="sm"
        variant={compact ? 'ghost' : 'default'}
        overlay={compact}
        showChevron={!compact}
        disabled={disabled}
        ariaLabel={option.name}
        // Two sources share this menu; a notice such as "prices not reported" must be readable on a phone.
        wrapLabels={Boolean(sourced && modelSources)}
        className={compact ? 'w-max' : 'max-w-48'}
        value={modelValue}
        onChange={next => {
          const elsewhere = otherAccountModel(next)
          if (elsewhere !== null) { onAccountIntent?.(elsewhere); return }
          const intent = sourced ? parseSourceChoice(next) : null
          if (intent?.source === 'service') {
            const provider_id = modelSources?.service?.provider_id
            if (provider_id) onSourceIntent?.({ ...intent, provider_id })
            return
          }
          if (intent) { onSourceIntent?.(intent); return }
          setValue(option, next)
        }}
        options={[
          ...((missingModel || sourcedMissing) ? [{ value: modelValue, label: modelValue || t('conversation_ui.session_config.choose_model'), disabled: true }] : []),
          ...(sourced ?? option.options.map(choice => ({
            value: choice.value,
            label: option.category === 'model' && choice.value === 'default'
              ? t('conversation_ui.model.runtime_default')
              : `${choice.group ? `${choice.group} · ` : ''}${choice.name ?? choice.value}`,
          }))),
        ]}
      />
      </div>
    )
  })
}

export type AgentSessionConfiguration = {
  id: string
  name: string
  unavailableReason?: string
  options: RuntimeSessionConfigOption[]
  value: SessionConfigSelection[]
  onChange: (value: SessionConfigSelection[]) => void
  onSave?: (value: SessionConfigSelection[], allowQuotaModelSwitch?: boolean) => Promise<void | SessionConfigSelection[]>
  persistedValue?: SessionConfigSelection[]
  allowQuotaModelSwitch?: boolean
  quotaModelSwitchAvailable?: boolean
  draftAllowQuotaModelSwitch?: boolean
  status?: 'saved' | 'unsaved' | 'saving' | 'failed'
  error?: string
  onQuotaChange?: (allow: boolean) => void
  onDiscard?: () => void
  onReload?: () => Promise<void | SessionConfigSelection[]>
  refreshRequired?: boolean
  beforeFirstSend?: boolean
  onModelChange?: (value: SessionConfigSelection[]) => void
  modelPending?: boolean
  /** The Agent was bound to another backend since this conversation started. */
  backendChange?: ConversationBackendChange
  onAdoptBackend?: (backend: ConversationBackendIdentity) => Promise<void>
  /** Free models beside an already authorized model service, or the service beside a free-model conversation. */
  modelSources?: ConversationModelSources
  /** True when this Agent's conversation backend is bound to a Model Provider rather than a native CLI account. */
  boundService?: boolean
  /** Runtime key (e.g. `acp_cursor`) for distinguishing legacy format retention from model retirement. */
  runtimeKey?: string
  /** Manual retry hook while a native model list is temporarily unavailable. */
  onRetryModelList?: () => void
  retryingModelList?: boolean
  onSwitchModelSource?: (source: ModelSourceIntent) => Promise<void>
  /** Models of the accounts this conversation may use, where they differ. */
  accountModels?: ConversationAccountModels
  onSwitchAccountModel?: (choice: ConversationAccountModel) => Promise<void>
  backendSwitchDisabled?: boolean
  /** What this Agent's clones use; null follows the Agent, undefined where clones cannot run. */
  cloneConfig?: SessionConfigSelection[] | null
  onSaveCloneConfig?: (value: SessionConfigSelection[] | null) => Promise<void>
  /** Which accounts of its CLI this Agent uses, where there are several. */
  accounts?: ReactNode
  /** The person came here for this Agent: it is open and in view. */
  focused?: boolean
}

export function SavedConversationSessionConfig({ options, value, onChange, onSave, persistedValue, disabled, allowQuotaModelSwitch = false, quotaModelSwitchAvailable = false, draftAllowQuotaModelSwitch, status: controlledStatus, error: controlledError, onQuotaChange, onDiscard, refreshRequired, boundService, runtimeKey }: {
  options: RuntimeSessionConfigOption[]
  value: SessionConfigSelection[]
  onChange: (value: SessionConfigSelection[]) => void
  onSave?: (value: SessionConfigSelection[], allowQuotaModelSwitch?: boolean) => Promise<void | SessionConfigSelection[]>
  persistedValue?: SessionConfigSelection[]
  allowQuotaModelSwitch?: boolean
  quotaModelSwitchAvailable?: boolean
  draftAllowQuotaModelSwitch?: boolean
  refreshRequired?: boolean
  status?: AgentSessionConfiguration['status']
  error?: string
  onQuotaChange?: (allow: boolean) => void
  onDiscard?: () => void
  disabled?: boolean
  boundService?: boolean
  runtimeKey?: string
}) {
  const { t } = useAppTranslation()
  const persisted = JSON.stringify({ value: persistedValue ? sessionConfigKey(mergeSessionConfig(options, persistedValue)) : null, allow: allowQuotaModelSwitch })
  const [allowSwitch, setAllowSwitch] = useState(allowQuotaModelSwitch)
  const current = JSON.stringify({ value: sessionConfigKey(value), allow: allowSwitch })
  const [saved, setSaved] = useState(persisted)
  const [progress, setStatus] = useState<'idle' | 'saving' | 'failed'>('idle')
  useEffect(() => { setSaved(persisted); setAllowSwitch(allowQuotaModelSwitch); setStatus('idle') }, [persisted])
  const status = controlledStatus ?? (progress !== 'idle' ? progress : current === saved ? 'saved' : 'unsaved')
  const effectiveAllow = draftAllowQuotaModelSwitch ?? allowSwitch
  const [error, setError] = useState('')
  const stale = withdrawnSelections(options, persistedValue ?? [])
  return <div className="flex flex-wrap items-center gap-2">
    <ConversationSessionConfig options={options} value={value} disabled={disabled || refreshRequired || status === 'saving'}
      onChange={next => { setStatus('idle'); setError(''); onChange(next) }} />
    {quotaModelSwitchAvailable && <label className="flex basis-full items-start gap-2 text-xs text-muted-foreground">
      <input type="checkbox" className="mt-0.5 accent-primary" checked={effectiveAllow} disabled={disabled || refreshRequired || status === 'saving' || !onSave}
        onChange={event => { setAllowSwitch(event.target.checked); onQuotaChange?.(event.target.checked); setStatus('idle'); setError('') }} />
      <span title={t('conversation_ui.session_config.quota_model_switch_hint')}>{t('conversation_ui.session_config.quota_model_switch')}<span className="block">{t('conversation_ui.session_config.quota_consent')}</span></span>
    </label>}
    {status !== 'saved' && <Button type="button" size="sm" variant="outline" disabled={(!refreshRequired && disabled) || !onSave || status === 'saving'}
      onClick={async () => {
        if (!onSave) return
        setStatus('saving'); setError('')
        try {
          if (quotaModelSwitchAvailable) await onSave(value, effectiveAllow)
          else await onSave(value)
          setSaved(current); setStatus('idle')
        }
        catch (failure) { setStatus('failed'); setError(failure instanceof Error ? failure.message : String(failure)) }
      }}>
      {t(status === 'saving' ? 'conversation_ui.session_config.saving' : refreshRequired ? 'conversation_ui.session_config.refresh_saved' : 'conversation_ui.session_config.save')}
    </Button>}
    {onDiscard && !refreshRequired && status !== 'saved' && <Button type="button" size="sm" variant="ghost" disabled={status === 'saving'} onClick={() => { setError(''); setStatus('idle'); onDiscard?.() }}>{t('conversation_ui.session_config.discard')}</Button>}
    {status !== 'saved' && <span role="status" className="text-xs text-muted-foreground">
      {t(`conversation_ui.session_config.${status}`)}
    </span>}
    {(controlledError || error) && <span role="alert" className="text-xs text-destructive">{controlledError || error}</span>}
    {stale.map(selection => {
      const notice = modelNotice(options, selection.category, selection.value, runtimeKey, boundService)
      return (
        <span key={selection.id} role="note" className={cn('basis-full text-xs', notice.tone === 'muted' ? 'text-muted-foreground' : 'text-warning')}>
          {t(notice.key, { option: selection.category ?? selection.id, value: String(selection.value) })}
        </span>
      )
    })}
  </div>
}

/**
 * Saved choices the picker no longer offers, or cannot confirm yet because the
 * native runtime's model list is temporarily unavailable. A native runtime
 * with an empty catalog keeps the saved model without claiming retirement;
 * a bound service keeps its own billing-protection notice.
 */
function isBoundServiceModelOptions(options: RuntimeSessionConfigOption[], boundService?: boolean): boolean {
  if (boundService) return true
  const model = options.find(option => option.category === 'model' && option.type === 'select')
  return Boolean(model?.type === 'select' && model.options.length > 0 && !model.options.some(choice => choice.value === 'default'))
}

function hasSwitchableModelOptions(options: RuntimeSessionConfigOption[]): boolean {
  return options.some(
    option => option.category === 'model'
      && option.type === 'select'
      && option.options.some(choice => choice.value !== 'default' && choice.value !== 'default[]'),
  )
}

export function isModelListTemporarilyUnavailable(
  options: RuntimeSessionConfigOption[],
  context?: boolean | { boundService?: boolean; runtimeKey?: string },
): boolean {
  const boundService = typeof context === 'boolean' ? context : context?.boundService
  const runtimeKey = typeof context === 'boolean' ? undefined : context?.runtimeKey
  if (isBoundServiceModelOptions(options, boundService)) return false
  if (runtimeKey === 'acp_cursor') {
    return !hasSwitchableModelOptions(options)
  }
  const model = options.find(option => option.category === 'model' && option.type === 'select')
  return Boolean(model?.type === 'select' && model.options.length === 0)
}

function isCursorLegacyVariantInParameterizedCatalog(
  options: RuntimeSessionConfigOption[],
  savedValue: unknown,
  runtimeKey?: string,
  boundService?: boolean,
): boolean {
  if (runtimeKey !== 'acp_cursor' || isBoundServiceModelOptions(options, boundService)) return false
  if (typeof savedValue !== 'string' || !isCursorVariantModelValue(savedValue)) return false
  if (!hasSwitchableModelOptions(options)) return false
  const model = options.find(option => option.category === 'model' && option.type === 'select')
  if (!model || model.type !== 'select') return false
  return !model.options.some(choice => isCursorVariantModelValue(choice.value))
}

function modelNotice(
  options: RuntimeSessionConfigOption[],
  category: string | null,
  savedValue?: unknown,
  runtimeKey?: string,
  boundService?: boolean,
): { key: string; tone: 'warning' | 'muted' } {
  if (category !== 'model') return { key: 'conversation_ui.session_config.stale', tone: 'warning' }
  if (isBoundServiceModelOptions(options, boundService)) {
    return { key: 'conversation_ui.session_config.stale_service_model', tone: 'warning' }
  }
  if (isModelListTemporarilyUnavailable(options, { boundService, runtimeKey })) {
    return { key: 'conversation_ui.session_config.model_list_unavailable', tone: 'muted' }
  }
  if (isCursorLegacyVariantInParameterizedCatalog(options, savedValue, runtimeKey, boundService)) {
    return { key: 'conversation_ui.session_config.legacy_variant_model', tone: 'muted' }
  }
  return { key: 'conversation_ui.session_config.stale_model', tone: 'warning' }
}

function withdrawnSelections(
  options: RuntimeSessionConfigOption[],
  persisted: SessionConfigSelection[],
): SessionConfigSelection[] {
  return persisted.filter(saved => {
    // When no option catalog was reported at all, surface only the saved model
    // so it receives the temporary-unavailability note rather than falsely
    // flagging non-model options as retired.
    if (options.length === 0) return saved.category === 'model'
    const option = options.find(candidate => candidate.id === saved.id
      && candidate.type === saved.type && candidate.category === saved.category)
    if (!option) return true
    if (option.type === 'boolean') return typeof saved.value !== 'boolean'
    return typeof saved.value !== 'string' || !option.options.some(choice => choice.value === saved.value)
  })
}

export type ConversationQuotaAutoContinue = {
  sessionId: string
  enabled: boolean
  disabled?: boolean
  onSave: (enabled: boolean) => Promise<void>
}

function QuotaAutoContinueSetting({ enabled, onSave, disabled }: ConversationQuotaAutoContinue) {
  const { t } = useAppTranslation()
  const hintId = useId()
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  return <div className="shrink-0 space-y-1 rounded-lg border border-border p-2">
    <label className="flex items-center gap-2 text-sm font-medium">
      <input type="checkbox" className="accent-primary" aria-describedby={hintId} checked={enabled} disabled={disabled || saving}
        onChange={async event => {
          setSaving(true)
          setFailed(false)
          try { await onSave(event.target.checked) }
          catch { setFailed(true) }
          finally { setSaving(false) }
        }} />
      {t('conversation_ui.session_config.quota_auto_continue')}
    </label>
    <p id={hintId} className="text-xs text-muted-foreground">{t('conversation_ui.session_config.quota_auto_continue_hint')}</p>
    {saving && <p role="status" className="text-xs text-muted-foreground">{t('conversation_ui.session_config.saving')}</p>}
    {failed && <p role="alert" className="text-xs text-destructive">{t('conversation_ui.session_config.quota_auto_continue_failed')}</p>}
  </div>
}

/** Shared bounded settings surface; preflight remains mounted while this dialog is closed. */
export function ConversationAgentSessionConfigs({
  agents, disabled, executionActive, participants, participantCount = agents.length, environment, environmentIssue, open, onOpenChange, quotaAutoContinue,
}: {
  agents: AgentSessionConfiguration[]
  disabled?: boolean
  executionActive?: boolean
  participants?: ReactNode
  open?: boolean
  onOpenChange?: (open: boolean) => void
  participantCount?: number | null
  environment?: ReactNode
  environmentIssue?: string | null
  quotaAutoContinue?: ConversationQuotaAutoContinue
}) {
  const { t } = useAppTranslation()
  const [tab, setTab] = useState('agents')
  useEffect(() => { if (open) setTab('agents') }, [open])
  const pending = agents.some(agent => !agent.beforeFirstSend && agent.status && agent.status !== 'saved')
  const label = participantCount === null ? t('conversation_ui.settings.title') : t('conversation_ui.settings.trigger', { count: participantCount })
  return <Dialog open={open} onOpenChange={next => { if (next) setTab('agents'); onOpenChange?.(next) }}>
    <DialogTrigger asChild>
      <Button type="button" variant="ghost" size="sm" className="h-7 min-w-0 max-w-full gap-1.5 px-2 text-xs" title={label}>
        <SlidersHorizontal className="size-3.5 shrink-0" /><span className="truncate">{label}</span>{pending && <span className="shrink-0 text-warning">{t(agents.some(agent => agent.status === 'failed') ? 'conversation_ui.session_config.failed' : 'conversation_ui.session_config.pending')}</span>}
      </Button>
    </DialogTrigger>
    <DialogContent aria-describedby={undefined} className={cn("flex max-w-xl flex-col overflow-hidden p-4 sm:p-6", (tab === 'environment' || participantCount === 1) ? "max-h-[85dvh]" : "h-[min(36rem,85dvh)]")}>
      <DialogHeader className="shrink-0">
        <DialogTitle>{t('conversation_ui.settings.title')}</DialogTitle>
      </DialogHeader>
      <Tabs value={tab} onValueChange={setTab} className="flex min-h-0 flex-1 flex-col">
        <TabsList className="shrink-0 self-start">
          <TabsTrigger value="agents">{t('conversation_ui.settings.agents')}</TabsTrigger>
          {environment && <TabsTrigger value="environment">{t('conversation_ui.settings.environment')}</TabsTrigger>}
        </TabsList>
        <TabsContent value="agents" className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden data-[state=inactive]:hidden">
          {environmentIssue && <Button variant="outline" size="sm" className="h-auto shrink-0 whitespace-normal text-left" onClick={() => setTab('environment')}>{environmentIssue}</Button>}
          {executionActive && agents.some(agent => agent.onSave && agent.options.some(option => option.category === 'model')) && <p role="note" className="text-xs text-muted-foreground">{t('conversation_ui.settings.model_next_work')}</p>}
          {pending && <p role="note" className="text-xs text-warning">{t('conversation_ui.session_config.send_guard')}</p>}
          {quotaAutoContinue && <QuotaAutoContinueSetting key={quotaAutoContinue.sessionId} {...quotaAutoContinue} />}
          <div className="min-h-0 flex-1">
          {participants ?? <div className="h-full space-y-2 overflow-y-auto overscroll-contain">
            {agents.map(agent => <ConversationAgentConfiguration key={agent.id} agent={agent} disabled={disabled} defaultExpanded={agents.length === 1} />)}
          </div>}
          </div>
        </TabsContent>
        {environment && <TabsContent value="environment" className="min-h-0 flex-1 overflow-y-auto overscroll-contain">{environment}</TabsContent>}
      </Tabs>
    </DialogContent>
  </Dialog>
}

/** The model stays mounted; the independent disclosure only reveals other parameters. */
export function ConversationAgentConfiguration({ agent, disabled, backendSwitchDisabled, actions, defaultExpanded = false }: {
  agent: AgentSessionConfiguration
  disabled?: boolean
  backendSwitchDisabled?: boolean
  actions?: ReactNode
  defaultExpanded?: boolean
}) {
  const { t } = useAppTranslation()
  const [expanded, setExpanded] = useState(defaultExpanded || Boolean(agent.focused))
  const card = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!agent.focused) return
    setExpanded(true)
    card.current?.scrollIntoView?.({ block: 'nearest' })
  }, [agent.focused])
  const [pendingSource, setPendingSource] = useState<ModelSourceIntent | null>(null)
  const [switchingSource, setSwitchingSource] = useState(false)
  const [sourceError, setSourceError] = useState('')
  const [pendingAccountModel, setPendingAccountModel] = useState<string | null>(null)
  const options = withAccountModels(agent.options, agent.accountModels)
  const modelOptions = options.filter(option => option.category === 'model')
  const shownModelOptions = modelOptions.length > 0 || !agent.modelSources ? modelOptions : [{
    id: 'model', name: 'Model', description: null, category: 'model' as const, type: 'select' as const, current_value: '', options: [],
  }]
  const otherOptions = options.filter(option => option.category !== 'model')
  const locked = disabled || agent.refreshRequired || agent.status === 'saving' || switchingSource
  // A running turn blocks only a cross-source switch and its confirmation.
  // Same-source model changes, and every other CLI, stay usable.
  const crossSourceLocked = Boolean(backendSwitchDisabled || agent.backendSwitchDisabled)
  const accountKey = JSON.stringify(agent.accountModels ?? null)
  useEffect(() => setPendingAccountModel(null), [accountKey])
  const sourceKey = JSON.stringify(agent.modelSources ?? null)
  useEffect(() => { setPendingSource(null); setSourceError('') }, [sourceKey])
  const serviceName = agent.modelSources?.service?.provider_name ?? t('conversation_ui.model_source.service_group_unnamed')
  const pendingModelName = pendingSource && agent.modelSources
    ? (pendingSource.source === 'native_free' ? agent.modelSources.native_free : agent.modelSources.service)?.models.find(model => model.value === pendingSource.model)?.name ?? pendingSource.model
    : ''
  const confirmSource = async () => {
    if (!pendingSource || !agent.onSwitchModelSource) return
    setSwitchingSource(true)
    setSourceError('')
    try {
      await agent.onSwitchModelSource(pendingSource)
      toast.success(t(pendingSource.source === 'native_free' ? 'conversation_ui.model_source.done_free' : 'conversation_ui.model_source.done_service', {
        agent: agent.name, model: pendingModelName, service: serviceName,
      }))
      setPendingSource(null)
    } catch (failure) {
      setSourceError(failure instanceof Error ? failure.message : String(failure))
    } finally { setSwitchingSource(false) }
  }
  return <div ref={card} data-agent-settings={agent.id} className="space-y-2 rounded-lg border border-border p-2">
    <div className="relative flex items-center gap-2" onClick={event => {
      if (!(event.target as HTMLElement).closest('button, a, input, select, textarea')) setExpanded(!expanded)
    }}>
      <Button className="absolute -inset-2 h-auto w-auto rounded-lg" type="button" size="sm" variant="ghost"
        aria-label={t('conversation_ui.settings.parameters', { agent: agent.name })}
        aria-expanded={expanded} onClick={() => setExpanded(!expanded)} />
      <span title={agent.name} className="relative min-w-0 flex-1 cursor-pointer truncate text-sm font-medium">{agent.name}</span>
      <div className="relative z-10 flex shrink-0 items-center gap-2">
        <ConversationSessionConfig compact options={shownModelOptions} value={agent.value} modelSources={agent.modelSources} accountModels={agent.accountModels}
          onAccountIntent={agent.onSwitchAccountModel ? setPendingAccountModel : undefined}
          disabled={locked || (!agent.onSave && !agent.beforeFirstSend && !(agent.modelSources && agent.onSwitchModelSource))}
          onSourceIntent={agent.onSwitchModelSource && !crossSourceLocked ? intent => { setSourceError(''); setPendingSource(intent) } : undefined}
          onChange={next => { setPendingAccountModel(null); return agent.onModelChange ? agent.onModelChange(next) : agent.onChange(next) }} />
      </div>
      <div className="relative z-10 shrink-0">{actions}</div>
      <span className="pointer-events-none relative flex h-7 w-6 shrink-0 items-center justify-center">
        <ChevronDown className={cn('size-4', expanded && 'rotate-180')} />
      </span>
    </div>
    {agent.status && agent.status !== 'saved' && !agent.modelPending && <span className="text-xs text-warning">{t(`conversation_ui.session_config.${agent.status}`)}</span>}
    {agent.unavailableReason && <p role="note" className="text-xs text-muted-foreground">{agent.unavailableReason}</p>}
    {(() => {
      const bound = agent.boundService || agent.modelSources?.current === 'service'
      const temporarilyUnavailable = !agent.unavailableReason
        && isModelListTemporarilyUnavailable(options, { boundService: bound, runtimeKey: agent.runtimeKey })
      if (temporarilyUnavailable) {
        const savedModel = (agent.persistedValue ?? []).find(item => item.category === 'model')
        const keepSavedNote = savedModel && savedModel.value !== 'default'
        return (
          <div className="flex flex-wrap items-center gap-2">
            <p role="note" className="text-xs text-muted-foreground">
              {keepSavedNote
                ? t('conversation_ui.session_config.model_list_unavailable', { option: savedModel.category ?? savedModel.id, value: String(savedModel.value) })
                : t('conversation_ui.session_config.model_list_unavailable_empty')}
            </p>
            {Boolean(agent.onRetryModelList) && (
              <Button type="button" size="sm" variant="outline" className="h-6 px-2 text-xs"
                disabled={disabled || agent.retryingModelList}
                onClick={() => agent.onRetryModelList?.()}>
                {t(agent.retryingModelList ? 'conversation_ui.session_config.retrying_model_list' : 'conversation_ui.session_config.retry_model_list')}
              </Button>
            )}
          </div>
        )
      }
      return withdrawnSelections(options, agent.persistedValue ?? []).filter(item => item.category === 'model').map(item => {
        const elsewhere = agent.accountModels?.models.some(model => model.value === item.value)
        const notice = elsewhere ? { key: 'conversation_ui.account_models.not_here', tone: 'warning' as const }
          : modelNotice(options, item.category, item.value, agent.runtimeKey, bound)
        return (
          <div key={item.id} className="flex flex-wrap items-center gap-2">
            <p role="note" className={cn('text-xs', notice.tone === 'muted' ? 'text-muted-foreground' : 'text-warning')}>
              {t(notice.key, { option: item.category, value: String(item.value) })}
            </p>
          </div>
        )
      })
    })()}
    {agent.backendChange && <ConversationBackendSwitch agentName={agent.name} change={agent.backendChange} onAdopt={agent.onAdoptBackend}
      disabled={locked || backendSwitchDisabled || agent.backendSwitchDisabled || (agent.status !== undefined && agent.status !== 'saved')} />}
    {pendingSource && <div role="group" aria-label={t('conversation_ui.model_source.label', { agent: agent.name })} className="space-y-2 rounded-md bg-muted p-3 text-sm">
      <p className="font-medium leading-snug text-foreground">{t(pendingSource.source === 'native_free' ? 'conversation_ui.model_source.free_title' : 'conversation_ui.model_source.service_title', { service: serviceName })}</p>
      <p className="text-xs text-muted-foreground">{t(pendingSource.source === 'native_free' ? 'conversation_ui.model_source.free_effect' : 'conversation_ui.model_source.service_effect', { agent: agent.name, service: serviceName })}</p>
      <div className="flex flex-wrap gap-2">
        {agent.onSwitchModelSource && <Button type="button" size="sm" variant="outline" className="h-auto min-h-8 max-w-full whitespace-normal text-left" disabled={locked || crossSourceLocked || switchingSource} onClick={() => void confirmSource()}>
          {switchingSource ? t('conversation_ui.model_source.switching') : t(pendingSource.source === 'native_free' ? 'conversation_ui.model_source.confirm_free' : 'conversation_ui.model_source.confirm_service', { model: pendingModelName })}
        </Button>}
        <Button type="button" size="sm" variant="ghost" className="h-auto min-h-8 whitespace-normal" disabled={switchingSource} onClick={() => { setPendingSource(null); setSourceError('') }}>{t('conversation_ui.model_source.cancel')}</Button>
      </div>
      {sourceError && <p role="alert" className="text-xs text-destructive">{sourceError}</p>}
    </div>}
    {pendingAccountModel !== null && agent.accountModels && agent.onSwitchAccountModel && <AccountModelConfirm agentName={agent.name} model={pendingAccountModel}
      accounts={agent.accountModels} busy={crossSourceLocked} disabled={Boolean(locked)} onSwitch={agent.onSwitchAccountModel} onClose={() => setPendingAccountModel(null)} />}
    {agent.beforeFirstSend && <p className="text-xs text-muted-foreground">{t('conversation_ui.session_config.first_send')}</p>}
    {agent.modelPending && <div className="flex flex-wrap items-center gap-2">
      <span role="status" className="text-xs text-muted-foreground">{t(`conversation_ui.session_config.${agent.status}`)}</span>
      {agent.status === 'failed' && <Button size="sm" variant="outline" disabled={!agent.onSave || (!agent.refreshRequired && disabled)}
        onClick={() => void agent.onSave?.(agent.value).catch(() => {})}>{t(agent.refreshRequired ? 'conversation_ui.session_config.refresh_saved' : 'conversation_ui.preflight.retry')}</Button>}
      {!agent.refreshRequired && <Button size="sm" variant="ghost" disabled={agent.status === 'saving'} onClick={agent.onDiscard}>{t('conversation_ui.session_config.discard')}</Button>}
      {agent.error && <p role="alert" className="basis-full text-xs text-destructive">{agent.error}</p>}
    </div>}
    {expanded && <div className="space-y-3 border-t border-border pt-3">
      {agent.accounts}
      {(otherOptions.length > 0 || agent.quotaModelSwitchAvailable || (!agent.modelPending && agent.status !== 'saved')) &&
        <SavedConversationSessionConfig {...agent} persistedValue={agent.persistedValue?.filter(item => item.category !== 'model')} error={agent.modelPending ? undefined : agent.error} status={agent.beforeFirstSend ? 'saved' : agent.modelPending ? 'saved' : agent.status} quotaModelSwitchAvailable={!agent.beforeFirstSend && agent.quotaModelSwitchAvailable} options={otherOptions} disabled={locked || agent.modelPending || (!agent.onSave && !agent.beforeFirstSend)} />}
      {agent.cloneConfig !== undefined && <CloneModelSetting agentName={agent.name} options={agent.options} value={agent.cloneConfig}
        disabled={disabled || !agent.onSaveCloneConfig} onChange={value => agent.onSaveCloneConfig?.(value)} />}
    </div>}
  </div>
}

function defaultSessionConfig(options: RuntimeSessionConfigOption[]): SessionConfigSelection[] {
  return configurableOptions(options).map(option => ({
    id: option.id,
    type: option.type,
    value: option.current_value,
    category: option.category,
  }))
}

export function mergeSessionConfig(
  options: RuntimeSessionConfigOption[],
  persisted: SessionConfigSelection[],
): SessionConfigSelection[] {
  // A temporary catalog read (including a same-id model option with empty choices)
  // must not erase a stored model.
  const configurable = defaultSessionConfig(options)
  const unlistedModel = persisted.find(selection => selection.category === 'model'
    && !configurable.some(option => option.id === selection.id
      && option.type === selection.type && option.category === selection.category))
  const merged = configurable.flatMap(fallback => {
    const option = options.find(candidate => candidate.id === fallback.id)!
    const saved = persisted.find(candidate => candidate.id === fallback.id
      && candidate.type === fallback.type && candidate.category === fallback.category)
    if (option.category === 'model' && option.type === 'select') {
      if (saved && typeof saved.value === 'string') return [saved]
      return !unlistedModel && option.options.some(choice => choice.value === fallback.value) ? [fallback] : []
    }
    if (!saved) return [fallback]
    if (option.type === 'boolean') return [typeof saved.value === 'boolean' ? saved : fallback]
    return [typeof saved.value === 'string' && option.options.some(choice => choice.value === saved.value)
      ? saved : fallback]
  })
  if (unlistedModel && !merged.some(selection => selection.category === 'model')) merged.push(unlistedModel)
  return merged
}

function configurableOptions(options: RuntimeSessionConfigOption[], keepEmptyModel = false): RuntimeSessionConfigOption[] {
  return options.filter(option => option.type === 'boolean' || (option.category === 'model' && (option.options.length > 0 || keepEmptyModel))
    || option.options.some(choice => choice.value === option.current_value))
}

function categoryOrder(category: string | null): number {
  return category === 'model' ? 0
    : category === 'mode' ? 1
      : category === 'thought_level' ? 2
        : category === 'model_config' ? 3 : 4
}
