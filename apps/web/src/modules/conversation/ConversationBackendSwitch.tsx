import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import type { ConversationBackendChange, ConversationBackendIdentity } from '@rainver/protocol'
import { Button } from '../../components/ui/button'
import { useAppTranslation } from '../../i18n'

/**
 * A started conversation keeps the backend it froze when its Agent is bound to
 * another one. Says which one answers now and offers the switch; nothing moves,
 * and nobody is billed elsewhere, until the person presses it.
 */
export function ConversationBackendSwitch({ agentName, change, onAdopt, disabled }: {
  agentName: string
  change: ConversationBackendChange
  /** Absent for a reader who may not change this conversation. */
  onAdopt?: (backend: ConversationBackendIdentity) => Promise<void>
  disabled?: boolean
}) {
  const { t } = useAppTranslation()
  const [switching, setSwitching] = useState(false)
  const [error, setError] = useState('')
  const changeKey = JSON.stringify([change.pinned, change.current, change.blocked])
  useEffect(() => { setError('') }, [changeKey])
  const name = (backend: ConversationBackendChange['current']) => backend.backend_mode === 'runtime_native'
    ? t('conversation_ui.backend_switch.native')
    : [backend.provider_name ?? t('conversation_ui.backend_switch.provider'), backend.model_name].filter(Boolean).join(' · ')
  const current = name(change.current)
  const adopt = async () => {
    if (!onAdopt) return
    const { backend_mode, model_provider_id, model_name } = change.current
    setSwitching(true)
    setError('')
    try {
      await onAdopt({ backend_mode, model_provider_id, model_name })
      toast.success(t('conversation_ui.backend_switch.done', { agent: agentName, backend: current }))
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally { setSwitching(false) }
  }
  return <div role="group" aria-label={t('conversation_ui.backend_switch.label', { agent: agentName })} className="space-y-2 rounded-md bg-muted p-3 text-sm">
    <p className="font-medium leading-snug text-foreground">{t('conversation_ui.backend_switch.title', { pinned: name(change.pinned), agent: agentName, current })}</p>
    {change.blocked ? <p role="note" className="text-xs text-warning">{t(`conversation_ui.backend_switch.${change.blocked}`)}</p> : <>
      <p className="text-xs text-muted-foreground">{t('conversation_ui.backend_switch.effect')} {t(change.current.backend_mode === 'model_provider' ? 'conversation_ui.backend_switch.billed_provider' : 'conversation_ui.backend_switch.billed_native')}</p>
      {onAdopt && <Button type="button" size="sm" variant="outline" className="h-auto min-h-8 max-w-full whitespace-normal text-left" disabled={disabled || switching} onClick={() => void adopt()}>
        {switching ? t('conversation_ui.backend_switch.switching') : t('conversation_ui.backend_switch.action', { backend: current })}
      </Button>}
    </>}
    <p className="text-xs text-muted-foreground">{t('conversation_ui.backend_switch.alternative')}</p>
    {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
  </div>
}
