import { useId, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, Loader2 } from 'lucide-react'
import { Button } from '../../components/ui/button'
import { Card, CardTitle } from '../../components/ui/card'
import { useAppTranslation } from '../../i18n'
import { cn } from '../../lib/utils'
import HostExecutionTargetPicker from '../command_center/HostExecutionTargetPicker'
import { nativeSourceText } from '../providers/nativeSource'
import ProviderSelector from '../providers/ProviderSelector'
import RuntimeTrialPanel from './RuntimeTrialPanel'
import type { NewAgentSource } from './useNewAgentSource'

/**
 * Where a new Agent's model comes from, with the same source, Host and trial
 * controls its own settings use. The Space's default needs no further choice;
 * a choice of one's own starts from it.
 */
export default function NewAgentSourceCard({ source, spaceId, spaceName, projectId, disabled }: {
  source: NewAgentSource
  spaceId: string | null
  /** Which Space's default and services these are: often not the one on screen. */
  spaceName: string
  projectId: string | null
  disabled: boolean
}) {
  const { t } = useAppTranslation()
  const name = useId()
  const [whereOpen, setWhereOpen] = useState(false)
  const { mode, preset, own, ownCopy, ownRuntime, trial } = source
  const presetNative = nativeSourceText(t, preset.copy)
  const native = nativeSourceText(t, ownCopy)
  const installation = ownCopy?.installation
  // Nothing runs without it, so a missing choice is never left folded away.
  const showWhere = whereOpen || own?.execution === null

  const option = (value: 'default' | 'own', label: string, body: ReactNode) => (
    <label className={cn('flex cursor-pointer items-start gap-3 rounded-md border p-3', mode === value ? 'border-primary bg-primary/5' : 'border-border')}>
      <input type="radio" name={name} className="mt-1" checked={mode === value} disabled={disabled} onChange={() => source.choose(value)} />
      <span className="min-w-0 space-y-1"><span className="block text-sm font-medium">{label}</span>{body}</span>
    </label>
  )

  return (
    <Card className="space-y-4 p-4" data-testid="new-agent-source">
      <CardTitle>{t('new_agent.source')}</CardTitle>
      <div role="radiogroup" aria-label={t('new_agent.source')} className="space-y-2">
        {option('default', spaceName ? t('new_agent.source_default', { space: spaceName }) : t('model_source.default_source'), <span className="block min-w-0 break-words text-sm text-muted-foreground [overflow-wrap:anywhere]">
          {preset.broken ? t('new_agent.source_default_broken')
            : preset.loading ? (source.error ? t('new_agent.source_default_failed', { detail: source.error }) : t('new_agent.source_default_loading'))
              : t('new_agent.source_default_note', { host: preset.hostName, runtime: preset.runtimeName, source: preset.service ? `${preset.service.name} · ${preset.service.model}` : preset.copy ? presetNative.label : t('new_agent.source_default_native') })}
        </span>)}
        {option('own', t('new_agent.source_own'), <span className="block text-sm text-muted-foreground">{t('new_agent.source_own_note')}</span>)}
      </div>
      {source.error && <Button type="button" size="sm" variant="outline" onClick={source.reload}>{t('model_source.retry')}</Button>}
      {source.notice && <p role="status" className="rounded-md border border-border bg-muted px-3 py-2 text-sm">{source.notice}</p>}

      {mode === 'default' && !preset.loading && !preset.broken && (
        preset.problem === null
          ? !preset.service && <p className="text-sm text-muted-foreground">{presetNative.hint}</p>
          : <p role="status" className="flex items-start gap-2 rounded-md border border-border bg-muted px-3 py-2 text-sm">{preset.preparing && <Loader2 className="mt-0.5 size-4 shrink-0 animate-spin" aria-hidden />}{preset.problem}</p>
      )}

      {mode === 'own' && own && spaceId && (
        <div className="space-y-4">
          <ProviderSelector
            key={spaceId}
            spaceId={spaceId}
            spaceName={spaceName}
            value={own.provider}
            onChange={source.setProvider}
            disabled={disabled}
            native={{ label: native.label, hint: native.hint }}
            servicesUnsupported={ownRuntime?.supports_model_provider === false ? t('model_source.services_unsupported', { runtime: ownRuntime.display_name }) : null}
            requireClaudeCompatible={ownRuntime?.provider_api === 'claude_compatible'}
            requireOpenAiCompatible={ownRuntime?.provider_api === 'openai_compatible'}
            requireVendorCompatible={ownRuntime?.provider_api === 'vendor'}
          />
          <div className="space-y-2">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1">
              <p className="min-w-0 break-words text-sm [overflow-wrap:anywhere]">
                <span className="text-muted-foreground">{t('new_agent.where')}</span>{' '}
                {ownCopy && installation
                  ? t('new_agent.where_summary', { host: ownCopy.hostName, runtime: ownCopy.runtimeName, version: installation.runtime_version ?? installation.version ?? installation.id })
                  : t('new_agent.where_unset')}
              </p>
              {own.execution && (
                <Button type="button" size="sm" variant="ghost" aria-expanded={showWhere} onClick={() => setWhereOpen(open => !open)}>
                  {showWhere ? <ChevronDown className="size-3.5" aria-hidden /> : <ChevronRight className="size-3.5" aria-hidden />}
                  {t(showWhere ? 'new_agent.where_hide' : 'new_agent.where_change')}
                </Button>
              )}
            </div>
            {/* Kept mounted: it is what reads the chosen copy, and an install it started goes on while folded. */}
            <div hidden={!showWhere}>
              <HostExecutionTargetPicker
                managedOnly
                backendMode={own.provider ? 'model_provider' : 'runtime_native'}
                value={own.execution}
                onChange={source.setExecution}
                onRuntimeChange={source.setRuntime}
                onCopyChange={source.setPickedCopy}
                disabled={disabled}
              />
            </div>
          </div>
        </div>
      )}

      {spaceId && trial && (
        <div className="space-y-2">
          <p className="text-sm font-medium">{t('runtime_trial.title')}</p>
          <RuntimeTrialPanel key={spaceId} placement={{ spaceId, projectId }} draft={trial} disabled={disabled} />
        </div>
      )}
    </Card>
  )
}
