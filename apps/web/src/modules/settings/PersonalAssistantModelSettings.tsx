import { useEffect, useState } from 'react'
import type { PersonalAssistantModelSettings as ModelSettings, WechatReplyModel } from '@rainver/protocol'
import { personalAssistantApi } from '../../api/personalAssistant'
import { Button } from '../../components/ui/button'
import { useAppTranslation } from '../../i18n'

export function PersonalAssistantModelSettings() {
  const { t } = useAppTranslation()
  const [models, setModels] = useState<ModelSettings>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    void personalAssistantApi.models(controller.signal).then(result => {
      if (!controller.signal.aborted) setModels(result)
    }).catch(err => {
      if (!controller.signal.aborted) setError(String(err.message ?? err))
    })
    return () => controller.abort()
  }, [retry])

  async function select(selection: WechatReplyModel) {
    setSaving(true)
    setError('')
    try {
      setModels(await personalAssistantApi.select(selection))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const selection = models?.selection
  const choices = models?.options.flatMap(option => option.models.map(model => ({
    key: JSON.stringify([option.id, model.id]),
    label: `${option.name} · ${model.name}`,
    value: { mode: 'cli', runtime_profile_id: option.id, model: model.id, fallback: false } as const,
  }))) ?? []
  const selected = selection?.mode === 'cli' ? JSON.stringify([selection.runtime_profile_id, selection.model]) : ''
  const unavailable = !!selected && !choices.some(choice => choice.key === selected)

  return (
    <div className="space-y-2">
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {!models && (error
        ? <Button variant="outline" size="sm" onClick={() => { setError(''); setRetry(value => value + 1) }}>{t('notifications.retry')}</Button>
        : <p role="status" className="text-sm text-muted-foreground">{t('personal_assistant.loading')}</p>)}
      {models && (
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex min-w-0 flex-1 items-center gap-2 text-xs text-muted-foreground">
            {t('personal_assistant.model')}
            <select aria-label={t('personal_assistant.model')} className="min-w-0 flex-1 truncate rounded-md border border-input bg-background px-2 py-1.5 text-foreground"
              value={selected} disabled={saving} onChange={event => {
                const choice = choices.find(item => item.key === event.target.value)
                void select(choice?.value ?? { mode: 'automatic' })
              }}>
              <option value="">{t('personal_assistant.automatic')}</option>
              {unavailable && <option value={selected} disabled>{selection?.mode === 'cli' && selection.model}</option>}
              {choices.map(choice => <option key={choice.key} value={choice.key}>{choice.label}</option>)}
            </select>
          </label>
          {!models.ready && <Button variant="outline" size="sm" disabled={saving}
            onClick={() => void select({ mode: 'automatic' })}>{t('personal_assistant.load_models')}</Button>}
          {selection?.mode === 'cli' && <label className="flex items-center gap-1 text-xs">
            <input type="checkbox" checked={selection.fallback} disabled={saving || unavailable}
              onChange={event => void select({ ...selection, fallback: event.target.checked })} />
            {t('personal_assistant.fallback')}
          </label>}
        </div>
      )}
    </div>
  )
}
