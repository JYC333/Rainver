import { QuotaRecoverySchema } from '@rainver/protocol'
import type { Run } from '../../types/api'
import { Button } from '../../components/ui/button'
import { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'
import type { PanelScope } from '../conversation/scopeIdentity'
import { useShownRun, useShownRuns } from './shownRuns'
import { useRunActions } from './useRunActions'

export function runQuotaRecovery(run: Run) {
  if (run.status !== 'queued') return null
  const marker = run.output_json?.waiting_for_quota
  if (!marker || typeof marker !== 'object' || Array.isArray(marker)) return null
  const record = marker as Record<string, unknown>
  const parsed = QuotaRecoverySchema.safeParse(record.recovery)
  return parsed.success ? { ...parsed.data, resets_at: typeof record.resets_at === 'string' ? record.resets_at : null } : null
}

/** Same canonical commands in the transcript, bottom activity bar and Run detail. */
export function RunQuotaRecoveryControls({ run: supplied, scope, canControl, onChanged }: {
  run: Run; scope: PanelScope; canControl: boolean; onChanged?: (run: Run) => void | Promise<void>
}) {
  const { t } = useAppTranslation()
  const runs = useShownRuns(scope)
  const run = useShownRun(runs, supplied.id, supplied)
  const actions = useRunActions(runs, supplied.id, scope, next => onChanged?.(next))
  const recovery = run && runQuotaRecovery(run)
  if (!recovery) return null
  // Three states, told apart: the account is out of quota, the account is
  // fine but this conversation is mid-turn, or the wait needs a person to
  // decide. A queue behind a turn has no time to name: it ends when it ends.
  const automatic = recovery.auto_continue
  const busy = recovery.turn_busy === true
  const nextCheck = automatic && !busy ? formatDateTime(recovery.next_check_at, { fallback: '' }) : ''
  const reset = busy || recovery.resets_estimated ? '' : formatDateTime(recovery.resets_at, { fallback: '' })
  const state = busy
    ? t('conversation_ui.run.quota_turn_busy')
    : t(automatic ? 'conversation_ui.run.quota_waiting' : 'conversation_ui.run.quota_paused')
  return <div className="flex flex-wrap items-center gap-2 text-xs" data-testid={`quota-recovery-${run.id}`}>
    <span>{state}
      {nextCheck ? ` · ${t('conversation_ui.run.quota_check_after', { time: nextCheck })}` : ''}
      {reset ? ` · ${t('conversation_ui.run.quota_reset_at', { time: reset })}`
        : automatic && !busy ? ` · ${t('conversation_ui.run.quota_unknown')}` : ''}</span>
    {recovery.pause_reason && recovery.pause_reason !== 'user' && <span>{t(`conversation_ui.run.quota_reason_${recovery.pause_reason}`)}</span>}
    {canControl && <Button type="button" size="sm" variant="outline" className="h-7" disabled={Boolean(actions.busy)}
      onClick={() => void actions.perform({ kind: 'quota_recovery', autoContinue: !recovery.auto_continue })}>
      {t(recovery.auto_continue ? 'conversation_ui.run.quota_cancel' : 'conversation_ui.run.quota_enable')}
    </Button>}
    {recovery.switched_account && <span>{t('conversation_ui.run.quota_account_switched', { account: recovery.switched_account })}</span>}
    {recovery.switched_model && <span>{t('conversation_ui.run.quota_switched', { model: recovery.switched_model })}</span>}
    {canControl && recovery.can_switch_model && !recovery.switched_model && <Button type="button" size="sm" variant="outline"
      className="h-auto min-h-7 whitespace-normal text-left" disabled={Boolean(actions.busy)}
      onClick={() => void actions.perform({ kind: 'quota_recovery', autoContinue: true, switchModel: true })}>
      {t('conversation_ui.run.quota_switch')}
    </Button>}
    {actions.error && <span role="alert" className="text-destructive">{actions.error}</span>}
    {actions.refreshError && <span role="status" className="text-muted-foreground">{t('conversation_ui.run.refresh_failed', { message: actions.refreshError })}</span>}
  </div>
}
