import { useEffect, useId, useState, type FormEvent } from 'react'
import { Mic } from 'lucide-react'
import { instanceOperationsApi } from '../../api/client'
import { Button } from '../../components/ui/button'
import { Card, CardTitle } from '../../components/ui/card'
import { Input } from '../../components/ui/input'
import { Select } from '../../components/ui/select'
import { Label } from '../../components/ui/label'
import { useAppTranslation } from '../../i18n'
import type { InstanceOperationsSettings } from '../../types/api'


export function VoiceTranscriptionSettings() {
  const { t } = useAppTranslation()
  const titleId = useId()
  const keyId = useId()
  const [settings, setSettings] = useState<NonNullable<InstanceOperationsSettings['voice_transcription']> | null>(null)
  const [provider, setProvider] = useState('')
  const [model, setModel] = useState('')
  const [cleanupProvider, setCleanupProvider] = useState('')
  const [cleanupModel, setCleanupModel] = useState('')
  const [cleanupEnabled, setCleanupEnabled] = useState(false)
  const [enabled, setEnabled] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [apiKey, setApiKey] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveFailed, setSaveFailed] = useState(false)
  const [saved, setSaved] = useState(false)
  const key = apiKey.trim()
  const selected = settings?.providers?.find(item => item.id === provider)
  const hasKey = Boolean(settings?.has_api_key && provider === settings.provider)
  const cleanupOption = settings?.cleanup_providers?.find(item => item.id === cleanupProvider)
  const validCleanup = Boolean(cleanupOption?.models.includes(cleanupModel))
  const cleanupChanged = Boolean(settings && (
    cleanupProvider !== (settings.cleanup_selection?.provider_id ?? '') ||
    cleanupModel !== (settings.cleanup_selection?.model ?? '')
  ))
  const canSave = Boolean(settings && selected?.models.some(item => item.id === model) && !saving
    && (!enabled || key || hasKey) && (!cleanupEnabled || validCleanup)
    && (!cleanupChanged || !cleanupProvider || validCleanup)
    && (enabled !== settings.enabled || provider !== settings.provider || model !== settings.model || cleanupChanged || cleanupEnabled !== Boolean(settings.cleanup_enabled) || key))

  function apply(next: InstanceOperationsSettings['voice_transcription']) {
    if (!next?.providers?.length) throw new Error('Voice provider catalog missing from response')
    setSettings(next)
    setProvider(next.provider ?? '')
    setModel(next.model ?? '')
    setEnabled(next.enabled)
    const binding = next.cleanup_selection
    setCleanupProvider(binding?.provider_id ?? '')
    setCleanupModel(binding?.model ?? '')
    setCleanupEnabled(Boolean(binding && next.cleanup_enabled))
  }

  function clearFeedback() {
    setSaved(false)
    setSaveFailed(false)
  }

  useEffect(() => {
    let active = true
    void instanceOperationsApi.get().then(result => {
      if (!active) return
      apply(result.voice_transcription)
    }).catch(() => {
      if (active) setLoadFailed(true)
    })
    return () => { active = false }
  }, [loadAttempt])

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!canSave) return
    setSaving(true)
    setSaveFailed(false)
    setSaved(false)
    try {
      const result = await instanceOperationsApi.update({
        voice_transcription_enabled: enabled,
        voice_transcription_provider: provider,
        voice_transcription_model: model,
        ...(cleanupEnabled !== Boolean(settings?.cleanup_enabled) ? { voice_transcription_cleanup_enabled: cleanupEnabled } : {}),
        ...(cleanupChanged ? { voice_transcription_cleanup_selection: cleanupProvider
          ? { provider_id: cleanupProvider, model: cleanupModel } : null } : {}),
        ...(key ? { voice_transcription_api_key: key } : {}),
      })
      apply(result.voice_transcription)
      setApiKey('')
      setSaved(true)
    } catch {
      setSaveFailed(true)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card role="region" aria-labelledby={titleId}>
      <CardTitle id={titleId} className="flex items-center gap-2">
        <Mic className="size-3.5" aria-hidden="true" /> {t('settings.voice.title')}
      </CardTitle>
      <p className="mt-1 text-sm text-muted-foreground">{t('settings.voice.description')}</p>
      <div className="mt-4 rounded-md border border-border p-3">
        {!settings && !loadFailed && <p role="status" className="mt-2 text-sm text-muted-foreground">{t('settings.voice.loading')}</p>}
        {loadFailed && <div className="mt-2 flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-destructive">{t('settings.voice.load_failed')}</p>
          <Button type="button" size="sm" variant="outline" onClick={() => {
            setLoadFailed(false)
            setLoadAttempt(attempt => attempt + 1)
          }}>{t('settings.voice.retry')}</Button>
        </div>}
        {settings && <form className="mt-3 space-y-3" onSubmit={save}>
          <label className="flex items-center justify-between gap-3 rounded-md border border-border p-3 text-sm">
            <span>{t('settings.voice.enable')}</span>
            <input type="checkbox" role="switch" checked={enabled} disabled={saving}
              onChange={event => { setEnabled(event.target.checked); setSaved(false); setSaveFailed(false) }} />
          </label>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="min-w-0 space-y-1.5">
              <p className="text-sm font-medium">{t('settings.voice.provider')}</p>
              <Select ariaLabel={t('settings.voice.provider')} className="w-full"
                value={provider} disabled={saving} options={settings.providers?.map(item => ({ value: item.id, label: item.label })) ?? []}
                onChange={value => {
                  if (value === provider) return
                  setProvider(value)
                  setModel(settings.providers?.find(item => item.id === value)?.models[0]?.id ?? '')
                  setApiKey('')
                  clearFeedback()
                }} />
            </div>
            <div className="min-w-0 space-y-1.5">
              <p className="text-sm font-medium">{t('settings.voice.model')}</p>
              <Select ariaLabel={t('settings.voice.model')} className="w-full"
                value={model} disabled={saving || !selected} options={selected?.models.map(item => ({ value: item.id, label: item.label })) ?? []}
                onChange={value => { setModel(value); clearFeedback() }} />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={keyId}>{hasKey ? t('settings.voice.replace_key') : t('settings.voice.api_key')}</Label>
            <Input id={keyId} type="password" autoComplete="off" value={apiKey} disabled={saving} maxLength={4096}
              onChange={event => { setApiKey(event.target.value); setSaveFailed(false); setSaved(false) }} />
          </div>
          {enabled && !hasKey && !key && <p className="text-sm text-muted-foreground">{t('settings.voice.key_required')}</p>}
          <div className="space-y-1.5">
            <label className="flex items-center justify-between gap-3 rounded-md border border-border p-3 text-sm">
              <span>{t('settings.voice.cleanup_enable')}</span>
              <input type="checkbox" role="switch" checked={cleanupEnabled} disabled={saving || (!validCleanup && !cleanupEnabled)}
                onChange={event => { setCleanupEnabled(event.target.checked); clearFeedback() }} />
            </label>
            <p className="text-sm text-muted-foreground">{t('settings.voice.cleanup_instance_description')}</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="min-w-0 space-y-1.5">
                <p className="text-sm font-medium">{t('settings.voice.cleanup_provider')}</p>
                <Select className="w-full" ariaLabel={t('settings.voice.cleanup_provider')} value={cleanupProvider}
                  options={[{ value: '', label: t('settings.voice.cleanup_raw') },
                    ...(settings.cleanup_providers ?? []).map(item => ({ value: item.id, label: `${item.name} · ${item.space_name}` }))]}
                  disabled={saving} onChange={value => {
                    setCleanupProvider(value)
                    setCleanupModel(settings.cleanup_providers?.find(item => item.id === value)?.models[0] ?? '')
                    if (!value) setCleanupEnabled(false)
                    clearFeedback()
                  }} />
              </div>
              {cleanupProvider && <div className="min-w-0 space-y-1.5">
                <p className="text-sm font-medium">{t('settings.voice.cleanup_model')}</p>
                <Select className="w-full" ariaLabel={t('settings.voice.cleanup_model')} value={cleanupModel}
                  options={cleanupOption?.models.map(value => ({ value, label: value })) ?? []}
                  disabled={saving || !cleanupOption} onChange={value => { setCleanupModel(value); clearFeedback() }} />
              </div>}
            </div>
            {!settings.cleanup_providers?.length && <p className="text-sm text-muted-foreground">{t('settings.voice.cleanup_no_providers')}</p>}
          </div>
          <Button type="submit" variant="outline" disabled={!canSave}>
            {t(saving ? 'settings.voice.saving' : 'settings.voice.save')}
          </Button>
          {saveFailed && <p role="alert" className="text-sm text-destructive">{t('settings.voice.save_failed')}</p>}
          {saved && <p role="status" className="text-sm text-muted-foreground">{t('settings.voice.saved')}</p>}
        </form>}
      </div>
    </Card>
  )
}
