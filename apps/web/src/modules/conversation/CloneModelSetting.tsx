import { useId, useState } from 'react'
import { Select } from '../../components/ui/select'
import { useAppTranslation } from '../../i18n'
import type { RuntimeSessionConfigOption, RuntimeSessionConfigSelection } from '../../types/api'

type SelectOption = Extract<RuntimeSessionConfigOption, { type: 'select' }>

const choicesOf = (options: RuntimeSessionConfigOption[], category: string) =>
  options.find((option): option is SelectOption => option.category === category && option.type === 'select' && option.options.length > 0)

/**
 * What an Agent uses when it starts a clone of itself: the same as the Agent
 * (null), or one model and, where the CLI offers it, an effort. A CLI that
 * reports no model list leaves nothing to choose, so the row is absent.
 */
export function CloneModelSetting({ agentName, options, value, onChange, disabled }: {
  agentName: string
  options: RuntimeSessionConfigOption[]
  value: RuntimeSessionConfigSelection[] | null
  /** A returned promise is shown as saving, and its refusal as the row's error. */
  onChange: (value: RuntimeSessionConfigSelection[] | null) => void | Promise<void>
  disabled?: boolean
}) {
  const { t } = useAppTranslation()
  const labelId = useId()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const model = choicesOf(options, 'model')
  const effort = choicesOf(options, 'thought_level')
  if (!model) return null
  const chosenModel = value?.find(item => item.category === 'model')
  const chosenEffort = value?.find(item => item.category === 'thought_level')
  const change = async (next: RuntimeSessionConfigSelection[] | null) => {
    setError('')
    try {
      const saved = onChange(next)
      if (!saved) return
      setSaving(true)
      await saved
    }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)) }
    finally { setSaving(false) }
  }
  const pick = (option: SelectOption, picked: string): RuntimeSessionConfigSelection =>
    ({ id: option.id, type: 'select', category: option.category, value: picked })
  const listed = (option: SelectOption, saved: RuntimeSessionConfigSelection | undefined) => [
    // Kept as saved; the list may only be missing it for now.
    ...(saved && !option.options.some(choice => choice.value === saved.value) ? [{ value: String(saved.value), label: String(saved.value), disabled: true }] : []),
    ...option.options.map(choice => ({
      value: choice.value,
      label: option.category === 'model' && choice.value === 'default'
        ? t('conversation_ui.model.runtime_default')
        : `${choice.group ? `${choice.group} · ` : ''}${choice.name ?? choice.value}`,
    })),
  ]
  return (
    <div role="group" aria-labelledby={labelId} className="space-y-1">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span id={labelId}>{t('conversation_ui.clone.label')}</span>
        <Select size="sm" wrapLabels className="max-w-56" disabled={disabled || saving}
          ariaLabel={t('conversation_ui.clone.model', { agent: agentName })}
          value={String(chosenModel?.value ?? '')}
          options={[{ value: '', label: t('conversation_ui.clone.same') }, ...listed(model, chosenModel)]}
          onChange={next => void change(next ? [pick(model, next)] : null)} />
        {chosenModel && effort && <Select size="sm" className="max-w-40" disabled={disabled || saving}
          ariaLabel={t('conversation_ui.clone.effort', { agent: agentName })}
          value={String(chosenEffort?.value ?? '')}
          options={[{ value: '', label: t('conversation_ui.clone.effort_default') }, ...listed(effort, chosenEffort)]}
          onChange={next => void change(next ? [chosenModel, pick(effort, next)] : [chosenModel])} />}
        {saving && <span role="status">{t('conversation_ui.session_config.saving')}</span>}
      </div>
      <p className="text-xs text-muted-foreground">{t('conversation_ui.clone.hint')}</p>
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </div>
  )
}
