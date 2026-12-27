import { useEffect, useState } from 'react'
import type { WorkDocAgentOptionDto, WorkDocAgentRuntimeDto, WorkDocSettingsDto } from '@rainver/protocol'
import { workDocsApi, type ModelProviderOut } from '../../../api/client'
import { Button } from '../../../components/ui/button'
import { Label } from '../../../components/ui/label'
import { Select, type SelectOption } from '../../../components/ui/select'
import { Skeleton } from '../../../components/ui/skeleton'
import { useAppTranslation } from '../../../i18n'
import type { UpdateWorkDocsSettings } from './workDocsCommands'
import type { WorkDocsModelRefusal } from './workDocsModelRefusal'

const KINDS = ['api', 'agent'] as const
const keyOf = (choice: { agent_id: string; runtime_profile_id: string }) => `${choice.agent_id}:${choice.runtime_profile_id}`

/**
 * What organises the documents: a model through an API provider, or one of the
 * Project's own Agents on its own login or provider. The two are never used for
 * one another, so each says where content goes and what pays for it. An Agent
 * takes effect once one is picked; until then the saved choice stands.
 */
export function WorkDocsExecutorForm({ projectId, settings, providers, refusal, busy, updateSettings }: {
  projectId: string
  settings: WorkDocSettingsDto
  providers: ModelProviderOut[]
  /** What the runtime did with the chosen model when it last organised (`modelRefusal`). */
  refusal: WorkDocsModelRefusal | null
  busy: boolean
  updateSettings: UpdateWorkDocsSettings
}) {
  const { t } = useAppTranslation()
  const saved = settings.executor
  // Only "about to pick an Agent" is held here. A saved Agent shows as such until the server took the API choice instead.
  const [picking, setPicking] = useState(false)
  const kind = picking ? 'agent' : saved.kind
  const choose = (next: typeof kind) => {
    setPicking(next === 'agent' && saved.kind === 'api')
    if (next === 'api' && saved.kind === 'agent') updateSettings({ executor: { kind: 'api' } })
  }
  return <fieldset className="space-y-3">
    <legend className="mb-1 text-xs font-medium">{t('work_docs.executor')}</legend>
    <div role="radiogroup" aria-label={t('work_docs.executor')} className="grid grid-cols-2 gap-2">
      {KINDS.map(value => (
        <label key={value} className={`flex cursor-pointer items-start gap-2 rounded-lg border p-3 focus-within:ring-1 focus-within:ring-ring ${kind === value ? 'border-primary bg-primary/5' : 'border-border hover:bg-muted/40'}`}>
          <input type="radio" name="work-docs-executor" className="mt-0.5 accent-primary" checked={kind === value} disabled={busy} onChange={() => choose(value)} />
          <span className="min-w-0 space-y-0.5">
            <span className="block text-sm font-medium">{t(`work_docs.executor_${value}`)}</span>
            <span className="block text-xs text-muted-foreground">{t(`work_docs.executor_${value}_help`)}</span>
          </span>
        </label>
      ))}
    </div>
    {kind === 'api'
      ? <ApiChoice settings={settings} providers={providers} busy={busy} updateSettings={updateSettings} />
      : <AgentChoice projectId={projectId} settings={settings} refusal={refusal} busy={busy} updateSettings={updateSettings} />}
  </fieldset>
}

function ApiChoice({ settings, providers, busy, updateSettings }: { settings: WorkDocSettingsDto; providers: ModelProviderOut[]; busy: boolean; updateSettings: UpdateWorkDocsSettings }) {
  const { t } = useAppTranslation()
  const provider = providers.find(item => item.id === settings.consolidation_provider_id)
  const modelDefault = provider ? t('work_docs.model_default')
    : settings.provider_source === 'policy' ? t('work_docs.model_policy') : t('work_docs.choose_provider')
  return <>
    <div className="space-y-1">
      <Label className="text-xs">{t('work_docs.provider')}</Label>
      <Select wrapLabels wrapValue portal={false} value={settings.consolidation_provider_id ?? ''} disabled={busy} ariaLabel={t('work_docs.provider')}
        options={[{ value: '', label: t('work_docs.provider_default') }, ...providers.map(item => ({ value: item.id, label: item.name }))]}
        onChange={value => updateSettings({ consolidation_provider_id: value || null })} />
    </div>
    <div className="space-y-1">
      <Label className="text-xs">{t('work_docs.model')}</Label>
      <Select wrapLabels wrapValue portal={false} value={settings.consolidation_model ?? ''} disabled={busy || !provider} ariaLabel={t('work_docs.model')}
        options={[{ value: '', label: modelDefault }, ...(provider?.available_models ?? []).map(model => ({ value: model, label: model }))]}
        onChange={value => updateSettings({ consolidation_model: value || null })} />
    </div>
    {settings.provider_problem && <p className="text-xs text-warning">{t(`work_docs.${settings.provider_problem}`)}</p>}
    {settings.provider_source === 'policy' && <p className="text-xs text-muted-foreground">{t('work_docs.provider_from_policy')}</p>}
    <p className="text-xs text-muted-foreground">{t('work_docs.settings_privacy')}</p>
  </>
}

function AgentChoice({ projectId, settings, refusal, busy, updateSettings }: { projectId: string; settings: WorkDocSettingsDto; refusal: WorkDocsModelRefusal | null; busy: boolean; updateSettings: UpdateWorkDocsSettings }) {
  const { t } = useAppTranslation()
  const [agents, setAgents] = useState<WorkDocAgentOptionDto[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  // The list says who is online now: read again when what the server says of the chosen one changes.
  const problem = settings.executor_problem
  useEffect(() => {
    const controller = new AbortController()
    setFailed(false)
    workDocsApi.agents(projectId, { signal: controller.signal })
      .then(({ items }) => setAgents(items))
      .catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [projectId, problem, attempt])

  const saved = settings.executor
  const chosen = saved.kind === 'agent' ? keyOf(saved) : ''
  const current = saved.kind === 'agent' ? settings.executor_agent : null
  const label = (item: WorkDocAgentRuntimeDto) => {
    const several = (agents ?? []).filter(other => other.agent_id === item.agent_id).length > 1
    return [item.agent_name, several ? item.profile_name : null, item.runtime_name, item.host_name, t(`work_docs.agent_source.${item.billing}`), item.problem ? t(`work_docs.agent_state.${item.problem}`) : null].filter(Boolean).join(' · ')
  }
  const options = (agents ?? []).map(item => ({ value: keyOf(item), label: label(item), disabled: item.problem !== null && item.problem !== 'agent_offline' }))
  if (chosen && !options.some(option => option.value === chosen)) options.unshift({ value: chosen, label: current ? label(current) : t('work_docs.agent_missing'), disabled: true })
  if (!chosen) options.unshift({ value: '', label: t('work_docs.agent_choose'), disabled: true })

  // The radio already reads "Agent" here: whatever the list shows, say what is really in use.
  const pickable = !failed && options.some(option => !option.disabled)
  const stillApi = saved.kind === 'api' && <p role="status" className="text-xs text-warning">{t(pickable ? 'work_docs.agent_not_saved' : 'work_docs.agent_still_api')}</p>

  if (failed) return <>
    {stillApi}
    <div role="alert" className="flex flex-wrap items-center gap-2 text-xs text-destructive">
      <span>{t('work_docs.agents_failed')}</span>
      <Button size="sm" variant="outline" onClick={() => setAttempt(value => value + 1)}>{t('work_docs.retry')}</Button>
    </div>
  </>
  if (!agents) return <>{stillApi}<Skeleton className="h-16 w-full" /></>
  return <>
    {stillApi}
    <div className="space-y-1">
      <Label className="text-xs">{t('work_docs.agent')}</Label>
      <Select wrapLabels wrapValue portal={false} value={chosen} disabled={busy || !agents.length} ariaLabel={t('work_docs.agent')} options={options}
        onChange={value => {
          const item = agents.find(option => keyOf(option) === value)
          // Without a model: another Agent or runtime starts from its own default. Picking the same one again changes nothing.
          if (item && value !== chosen) updateSettings({ executor: { kind: 'agent', agent_id: item.agent_id, runtime_profile_id: item.runtime_profile_id } })
        }} />
      <p className="text-xs text-muted-foreground">{t(agents.length ? 'work_docs.agent_list_help' : 'work_docs.agent_none')}</p>
    </div>
    {saved.kind === 'agent' && problem && <p role="status" className="text-xs text-warning">{t(`work_docs.${problem}`)}</p>}
    {saved.kind === 'agent' && !problem && refusal && <p role="status" className="text-xs text-warning">{t(`work_docs.${refusal}`)}</p>}
    {saved.kind === 'agent' && current && <AgentModelChoice agent={current} model={saved.model ?? null} models={agents.find(item => keyOf(item) === chosen)?.models ?? []}
      busy={busy} choose={model => updateSettings({ executor: { ...saved, model } })} />}
    {current && <p className="text-xs text-foreground">{t(`work_docs.agent_billing.${current.billing}`, { runtime: current.runtime_name, host: current.host_name ?? '—' })}</p>}
    {(saved.kind === 'agent' || pickable) && <>
      <p className="text-xs text-muted-foreground">{t('work_docs.agent_privacy')}</p>
      <p className="text-xs text-muted-foreground">{t('work_docs.agent_no_fallback')}</p>
    </>}
  </>
}

/** Stands for a choice made before the runtime, provider or computer changed. A blank is never a model's own value. */
const EARLIER_CHOICE = ' '

/**
 * Which of the chosen runtime's models organises. A choice of this Project alone, beside the Agent's own default:
 * saved as the runtime names it, and shown even after the runtime stopped offering it, since nothing stands in for it.
 * Unusable though the list has its name means it was chosen elsewhere (another runtime, provider or computer): the
 * earlier choice and the one offered now are then two entries, and only picking the latter saves it.
 */
function AgentModelChoice({ agent, model, models, busy, choose }: { agent: WorkDocAgentRuntimeDto; model: string | null; models: WorkDocAgentOptionDto['models']; busy: boolean; choose: (model: string | null) => void }) {
  const { t } = useAppTranslation()
  const usable = agent.problem === null || agent.problem === 'agent_offline' || agent.problem === 'agent_model_unavailable'
  const label = (item: WorkDocAgentOptionDto['models'][number]) =>
    models.some(other => other.name === item.name && other.value !== item.value) ? `${item.name} (${item.value})` : item.name
  const offered = model ? models.find(item => item.value === model) : undefined
  const again = agent.problem === 'agent_model_unavailable' ? offered : undefined
  const value = again ? EARLIER_CHOICE : model ?? ''
  const options: SelectOption[] = [
    ...(again ? [{ value: EARLIER_CHOICE, label: t('work_docs.agent_model_earlier', { model }), disabled: true }] : []),
    { value: '', label: agent.model_name ? t('work_docs.agent_model_follow_named', { model: agent.model_name }) : t('work_docs.agent_model_follow') },
    ...models.map(item => ({ value: item.value, label: label(item), groupLabel: item.group ?? undefined })),
  ]
  if (model && !offered) options.push({ value: model, label: agent.problem === 'agent_model_unavailable' ? t('work_docs.agent_model_gone', { model }) : model, disabled: true })
  if (options.length === 1) return usable && <p className="text-xs text-muted-foreground">{t('work_docs.agent_model_none', { runtime: agent.runtime_name })}</p>
  return <div className="space-y-1">
    <div className="flex flex-wrap items-baseline justify-between gap-x-2">
      <Label className="text-xs">{t('work_docs.agent_model')}</Label>
      {model && <Button size="sm" variant="ghost" className="h-6 px-2 pointer-coarse:h-[44px]" disabled={busy} onClick={() => choose(null)}>{t('work_docs.agent_model_reset')}</Button>}
    </div>
    <Select wrapLabels wrapValue portal={false} value={value} disabled={busy || !usable} ariaLabel={t('work_docs.agent_model')} options={options}
      onChange={next => { if (next !== value) choose(next || null) }} />
    {again && <p role="status" className="text-xs text-foreground">{t('work_docs.agent_model_again', { runtime: agent.runtime_name, model: label(again) })}</p>}
    <p className="text-xs text-muted-foreground">{t('work_docs.agent_model_help')}</p>
  </div>
}
