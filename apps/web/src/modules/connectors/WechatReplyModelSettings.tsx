import { useEffect, useState } from 'react'
import type { WechatReplyModel, WechatReplyModelSettings as Settings } from '@rainver/protocol'
import { wechatConnectorApi } from '../../api/notifications'
import { Button } from '../../components/ui/button'
import { Select } from '../../components/ui/select'
import { useAppTranslation } from '../../i18n'
import { errMsg } from '../../lib/utils'

const automatic = { mode: 'automatic' } as const

function fields(selection: WechatReplyModel) {
  return selection.mode === 'automatic'
    ? { mode: selection.mode, config: '', model: '', fallback: false }
    : { mode: selection.mode, config: selection.runtime_profile_id,
        model: selection.model, fallback: selection.fallback }
}

export function WechatReplyModelSettings({ disabled, refresh }: { disabled: boolean; refresh: number }) {
  const { t } = useAppTranslation()
  const [settings, setSettings] = useState<Settings>()
  const [draft, setDraft] = useState(fields(automatic))
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState('')
  const [loadError, setLoadError] = useState(false)
  const [loading, setLoading] = useState(true)
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setLoadError(false)
    setError('')
    void wechatConnectorApi.model(controller.signal).then(result => {
      if (controller.signal.aborted) return
      setSettings(result)
      setDraft(fields(result.selection))
      setLoading(false)
    }, () => {
      if (controller.signal.aborted) return
      setSettings(undefined)
      setLoadError(true)
      setLoading(false)
    })
    return () => controller.abort()
  }, [refresh, retry])

  const options = settings?.options ?? []
  const configurations = options
  const configuration = configurations.find(item => item.id === draft.config)
  const models = configuration?.models ?? []
  const modelAvailable = models.some(model => model.id === draft.model)
  const canUseAutomatic = options.some(item => item.free_model_ids?.length)
  const unavailable = !settings || settings.availability === 'not_connected' || disabled || saving || loading
  const configLabel = t('notifications.replyCli')
  const modelLabel = t('notifications.replyModelChoice')
  const canSave = !unavailable && JSON.stringify(draft) !== JSON.stringify(fields(settings.selection))
    && (draft.mode === 'automatic' || modelAvailable)

  function edit(change: Partial<typeof draft>) {
    setDraft({ ...draft, ...change })
    setSaved(false)
    setError('')
  }

  async function save() {
    setSaving(true)
    setSaved(false)
    setError('')
    const { mode, config, model } = draft
    const fallback = draft.fallback
    const selection: WechatReplyModel = mode === 'automatic' ? automatic
      : { mode, runtime_profile_id: config, model, fallback }
    try {
      const result = await wechatConnectorApi.setModel(selection)
      setSettings(result)
      setDraft(fields(result.selection))
      setSaved(true)
    } catch (failure) {
      setError(errMsg(failure))
    } finally {
      setSaving(false)
    }
  }

  if (loadError) return (
    <div className="space-y-2">
      <p className="text-sm text-destructive" role="alert">{t('notifications.replyLoadError')}</p>
      <Button size="sm" variant="outline" disabled={disabled} onClick={() => setRetry(value => value + 1)}>
        {t('notifications.retry')}
      </Button>
    </div>
  )
  if (loading || !settings) {
    return <p className="text-sm text-muted-foreground" role="status">{t('notifications.replyLoading')}</p>
  }

  return (
    <form className="space-y-2 pt-2" aria-label={t('notifications.replyModel')} onSubmit={event => {
      event.preventDefault()
      if (canSave) void save()
    }}>
      <p className="text-sm text-muted-foreground">{t('notifications.replyHelp')}</p>
      {settings.availability === 'uninitialized' && <p className="text-sm text-muted-foreground" role="status">{t('notifications.replyUninitialized')}</p>}
      {settings.availability === 'not_connected' && <p className="text-sm text-muted-foreground" role="status">{t('notifications.replyNotConnected')}</p>}
      <p className="break-words text-sm text-muted-foreground">
        {settings.last_reply ? t('notifications.replyLastModel', {
          model: settings.last_reply.model ?? t('notifications.replyUnknownModel'),
        }) : t('notifications.replyNoSuccessfulReply')}
      </p>
      <Select overlay ariaLabel={t('notifications.replyModel')} className="w-full" value={draft.mode} disabled={unavailable}
        onChange={value => edit({ mode: value as typeof draft.mode, config: '', model: '', fallback: false })}
        options={[
          { value: 'automatic', label: t(settings.availability === 'ready' && !canUseAutomatic ? 'notifications.replyAutomaticUnavailable' : 'notifications.replyAutomatic') },
          { value: 'cli', label: t('notifications.replyCli'), disabled: draft.mode !== 'cli' && !options.some(item => item.mode === 'cli') },
        ]} />
      {draft.mode !== 'automatic' && <>
        <Select overlay className="w-full" ariaLabel={configLabel} disabled={unavailable} value={configuration ? draft.config : ''}
          onChange={config => edit({ config, model: '', fallback: false })}
          options={[{ value: '', label: t('notifications.replyChooseConfig') },
            ...configurations.map(item => ({ value: item.id, label: item.name }))]} />
        <Select overlay className="w-full" ariaLabel={modelLabel} disabled={unavailable || !models.length} value={modelAvailable ? draft.model : ''}
          onChange={model => edit({ model, fallback: false })}
          options={[{ value: '', label: t('notifications.replyChooseModel') },
            ...models.map(item => ({ value: item.id, label: item.name }))]} />
        {draft.model && <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={draft.fallback} disabled={unavailable}
            onChange={event => edit({ fallback: event.target.checked })} />
          {t('notifications.replyFallback')}
        </label>}
        {draft.model && <p className="text-sm text-muted-foreground">{t('notifications.replyFallbackHelp')}</p>}
        {draft.model && !modelAvailable && <p className="text-sm text-muted-foreground">{t('notifications.replySelectionUnavailable')}</p>}
      </>}
      <Button size="sm" variant="outline" disabled={!canSave}>{t('notifications.replySave')}</Button>
      {saved && <p className="text-sm" role="status">{t('notifications.replySaved')}</p>}
      {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
    </form>
  )
}
