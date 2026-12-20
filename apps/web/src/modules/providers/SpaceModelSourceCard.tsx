import { useCallback, useEffect, useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { agentsApi, hostsApi, type ModelProviderOut } from '../../api/client'
import { Button } from '../../components/ui/button'
import { Card } from '../../components/ui/card'
import { useAppTranslation } from '../../i18n'
import { errMsg } from '../../lib/utils'
import { nativeSourceText, type NativeSourceCopy } from './nativeSource'
import ProviderSelector, { type ProviderSelection } from './ProviderSelector'

type SpaceDefault = Awaited<ReturnType<typeof agentsApi.getSpaceRuntimeDefault>>

const RUNTIME = 'opencode'

function selectionOf(saved: SpaceDefault): ProviderSelection | null {
  return saved?.backend_mode === 'model_provider' ? { provider_id: saved.model_provider_id ?? '', model: saved.model_name ?? '' } : null
}

/**
 * The model source new Agents of this Space start with: the same choice, in
 * the same words, as an Agent's own. It never rewrites an existing Agent or
 * conversation. Mounted once per Space, so nothing of another Space is shown.
 */
export default function SpaceModelSourceCard({ canChange, services, onProviderAdded }: {
  /** Space owner or admin, or a role that could not be read: then the server's answer decides. */
  canChange: boolean
  /** The page's own list: names the current choice for a viewer, and has the choice read again when it changes. */
  services: readonly ModelProviderOut[]
  onProviderAdded: (provider: ModelProviderOut) => void
}) {
  const { t } = useAppTranslation()
  const [saved, setSaved] = useState<SpaceDefault | undefined>(undefined)
  const [selection, setSelection] = useState<ProviderSelection | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [copy, setCopy] = useState<NativeSourceCopy | null>(null)
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])

  const apply = useCallback((next: SpaceDefault) => { setSaved(next); setSelection(selectionOf(next)) }, [])
  const load = useCallback(async () => {
    setError(null)
    try {
      const next = await agentsApi.getSpaceRuntimeDefault()
      if (alive.current) apply(next)
    } catch (caught) {
      if (alive.current) setError(errMsg(caught))
    }
  }, [apply])
  useEffect(() => { void load() }, [load])

  useEffect(() => {
    let live = true
    // Only describes the native choice; without it the choice is still offered, without claiming a login state.
    hostsApi.executionTargets(null).then(({ targets }) => {
      const host = targets.find(target => target.host_kind === 'server')
      const runtime = host?.runtimes.find(candidate => candidate.runtime_key === RUNTIME)
      if (live && host && runtime) {
        setCopy({ hostName: host.host_name, hostKind: 'server', runtimeKey: RUNTIME, runtimeName: runtime.display_name, installation: runtime.installations[0] ?? null })
      }
    }).catch(() => undefined)
    return () => { live = false }
  }, [])

  const native = nativeSourceText(t, copy)
  const servicesKey = services.map(service => `${service.id}:${service.enabled}:${service.updated_at ?? ''}`).join('|')
  const current = selection
    ? [services.find(service => service.id === selection.provider_id)?.name ?? t('model_source.saved_service_missing'), selection.model].filter(Boolean).join(' · ')
    : native.label
  const needsRepair = saved?.state === 'needs_repair'
  const complete = selection === null || Boolean(selection.provider_id && selection.model.trim())

  async function save() {
    if (!canChange || saving || saved === undefined || !complete) return
    setSaving(true)
    try {
      const next = await agentsApi.setSpaceRuntimeDefault(selection
        ? { runtime_key: RUNTIME, backend_mode: 'model_provider', model_provider_id: selection.provider_id, model_name: selection.model.trim() }
        : { runtime_key: RUNTIME, backend_mode: 'runtime_native', model_provider_id: null, model_name: null })
      if (!alive.current) return
      apply(next)
      toast.success(t('model_source.space_saved'))
    } catch (caught) {
      if (alive.current) toast.error(errMsg(caught))
    } finally {
      if (alive.current) setSaving(false)
    }
  }

  return (
    <Card className="space-y-3 p-4" aria-label={t('model_source.space_title')}>
      <div>
        <h2 className="text-sm font-medium">{t('model_source.space_title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t('model_source.scope_space')}</p>
      </div>
      {error ? (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 text-sm text-destructive">
          <span className="min-w-0 break-words">{t('model_source.space_load_failed', { detail: error })}</span>
          <Button size="sm" variant="outline" onClick={() => void load()}>{t('model_source.retry')}</Button>
        </div>
      ) : saved === undefined ? (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />{t('model_source.loading')}</p>
      ) : (
        <>
          {needsRepair && <p role="alert" className="text-sm text-destructive">{t('model_source.space_needs_repair')}</p>}
          {canChange ? (
            <>
              <ProviderSelector key={servicesKey} value={selection} onChange={setSelection} native={native} requireVendorCompatible
                disabled={saving} onProviderAdded={onProviderAdded} />
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" onClick={() => void save()} disabled={saving || !complete}>{t(saving ? 'model_source.space_saving' : 'model_source.space_save')}</Button>
                {!complete && <span className="text-sm text-muted-foreground">{t('model_source.space_incomplete')}</span>}
              </div>
            </>
          ) : (
            <>
              <p className="break-words text-sm">{t('model_source.space_current', { source: current })}</p>
              {!selection && <p className="text-sm text-muted-foreground">{native.hint}</p>}
              <p className="text-sm text-muted-foreground">{t('model_source.space_read_only')}</p>
            </>
          )}
        </>
      )}
    </Card>
  )
}
