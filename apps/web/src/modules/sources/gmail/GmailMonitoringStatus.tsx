import { useEffect, useRef } from 'react'
import type { GmailApplicationCatchUp, GmailMailboxSyncStatus, GmailSharedMonitoring } from '@rainver/protocol'
import { scheduleRuleText } from '../../../i18n/scheduleRuleText'
import { StatusBadge } from '../../../components/ui/badge'
import { useAppTranslation } from '../../../i18n'
import { formatDateTime } from '../../../i18n/format'

const BADGE: Record<GmailMailboxSyncStatus['mode'], string> = {
  realtime: 'active', scheduled: 'inactive', starting: 'inactive', catching_up: 'inactive', off: 'inactive', delayed: 'attention', stopped: 'attention',
}
const every = (seconds: number | null) => Math.max(1, Math.round((seconds ?? 0) / 60))

/**
 * Why new mail is found the way it is; never more than the server established when it was asked. The wordings that name an
 * interval are only used while there is one: failing, paced and waiting checks promise none. Such checks are never called
 * under way either, also at the start or with a backlog.
 */
function explanation(status: GmailMailboxSyncStatus): string {
  if (status.mode === 'stopped') return status.last_error_code === 'gmail_reauth_required' ? 'stopped_reauth' : 'stopped_disconnected'
  // Only daily catch-up checks want this mailbox: no interval is promised, and push decides how soon new mail arrives.
  if (status.daily_only && status.mode === 'realtime') return 'daily_realtime'
  if (!['scheduled', 'starting', 'catching_up'].includes(status.mode)) return status.mode
  if (status.failure_count > 0) return 'retrying'
  if (status.quota_paced) return 'paced'
  if (status.cooling_down) return 'cooling_down'
  // A daily-only mailbox: push failing is asked for again about hourly; without push on this server nothing is retried.
  if (status.daily_only) return status.mode !== 'scheduled' ? status.mode
    : status.push === 'confirmed' ? 'wait_over' : status.push === 'not_configured' ? 'daily_no_push' : 'daily_scheduled'
  if (status.check_interval_seconds === null) return 'wait_over'
  return status.mode === 'scheduled' ? `push_${status.push}` : status.mode
}

/**
 * The owner's view of one mailbox: whether it is monitored in real time, when that was last proven, what comes next and
 * what to do. The same mailbox checks feed new-mail monitors and application updates.
 */
export function GmailMailboxMonitoring({ status, mailbox }: { status: GmailMailboxSyncStatus; mailbox?: string | null }) {
  const { t } = useAppTranslation()
  if (status.mode === 'off') return null
  const why = explanation(status)
  const facts = [
    status.last_success_at ? t('gmail_ui.monitoring.last_success', { date: formatDateTime(status.last_success_at) }) : t('gmail_ui.monitoring.never'),
    status.next_check_at ? t(`gmail_ui.monitoring.${status.failure_count > 0 ? 'next_retry' : 'next_check'}`, { date: formatDateTime(status.next_check_at) }) : null,
    status.push === 'not_configured' || status.mode === 'stopped' ? null
      : status.last_push_at ? t('gmail_ui.monitoring.last_push', { date: formatDateTime(status.last_push_at) }) : t('gmail_ui.monitoring.no_push'),
    status.push_expires_at && status.mode !== 'stopped' ? t('gmail_ui.monitoring.push_until', { date: formatDateTime(status.push_expires_at) }) : null,
  ].filter((fact): fact is string => fact !== null)
  return <div className="space-y-1 text-sm">
    <div className="flex flex-wrap items-center gap-2">
      {mailbox && <p className="min-w-0 break-all font-medium">{mailbox}</p>}
      <StatusBadge status={BADGE[status.mode]} label={t(`gmail_ui.monitoring.mode.${status.mode}`)} />
    </div>
    <p>{t(`gmail_ui.monitoring.why.${why}`, { minutes: every(status.check_interval_seconds) })}</p>
    <p className="text-xs text-muted-foreground">{facts.join(' · ')}</p>
    {status.recovery_partial && <p className="text-xs">{t('gmail_ui.monitoring.partial')}</p>}
  </div>
}

/** How new mail reaches another member's shared automation, without anything that follows their mailbox. */
export function GmailSharedMonitoringLine({ monitoring }: { monitoring: GmailSharedMonitoring }) {
  const { t } = useAppTranslation()
  if (monitoring.mode === 'paused') return null
  const daily = monitoring.daily_check
  // A missed-mail check on any other time rule reads like the daily one, with the rule in the reader's language.
  const rule = monitoring.scheduled_check ? scheduleRuleText(monitoring.scheduled_check, t) : null
  const checked = daily || rule
  const k = (dailyKey: string, ruleKey: string) => rule ? ruleKey : dailyKey
  const key = monitoring.mode === 'delayed' && monitoring.action === 'owner' ? 'stopped'
    : checked && monitoring.mode === 'realtime' ? monitoring.check_interval_seconds === null ? k('realtime_daily', 'realtime_rule') : k('realtime_daily_checks', 'realtime_rule_checks')
    : checked && monitoring.mode === 'scheduled' ? monitoring.check_interval_seconds === null ? k('daily_only', 'rule_only') : k('scheduled_daily', 'scheduled_rule')
    : monitoring.mode === 'scheduled' && monitoring.check_interval_seconds === null ? 'limited' : monitoring.mode
  const values = { minutes: every(monitoring.check_interval_seconds), time: daily?.local_time, zone: daily?.time_zone, rule }
  return <>
    <p role={monitoring.mode === 'delayed' ? 'status' : undefined} className={monitoring.mode === 'delayed' ? undefined : 'text-muted-foreground'}>
      {t(`gmail_ui.monitoring.shared.${key}`, values)}</p>
    {checked && (monitoring.mode === 'starting' || monitoring.mode === 'delayed') && <p className="text-muted-foreground">{t(`gmail_ui.monitoring.shared.${k('daily_setting', 'rule_setting')}`, values)}</p>}
  </>
}

/**
 * The owner's own daily catch-up check of an application update (ADR 0034 §1a): its setting, next and last check and
 * what it added, and an incomplete check. Paused, it says what happens to the paused period instead.
 */
export function GmailApplicationCatchUpLine({ catchUp, paused, limit, days }: { catchUp: GmailApplicationCatchUp; paused: boolean; limit: number; days: number }) {
  const { t } = useAppTranslation()
  const rule = catchUp.schedule ? scheduleRuleText(catchUp.schedule, t) : null
  const values = { time: catchUp.local_time, zone: catchUp.time_zone, rule }
  const k = (key: string) => rule ? `gmail_ui.monitoring.catch_up.${key}_rule` : `gmail_ui.monitoring.catch_up.${key}`
  const facts = [
    catchUp.next_at ? t(k('next'), { date: formatDateTime(catchUp.next_at) }) : null,
    catchUp.last_at ? t(k('last'), { date: formatDateTime(catchUp.last_at), count: catchUp.last_found }) : paused ? null : t(k('never')),
  ].filter((fact): fact is string => fact !== null)
  return <div className="space-y-1" data-testid="gmail-application-catch-up">
    <p>{t(k('setting'), values)}</p>
    {!!facts.length && <p className="text-xs text-muted-foreground">{facts.join(' · ')}</p>}
    {catchUp.running && <p role="status" className="text-xs text-muted-foreground">{t('gmail_ui.monitoring.catch_up.running')}</p>}
    {rule && !paused && !catchUp.running && !catchUp.next_at && <p className="text-xs text-muted-foreground">{t('gmail_ui.monitoring.catch_up.no_further_rule')}</p>}
    {catchUp.partial && <p role="status" className="text-xs">{t('gmail_ui.monitoring.catch_up.partial', { limit, days })}</p>}
    {paused && <p className="text-xs text-muted-foreground">{t('gmail_ui.monitoring.catch_up.paused_gap')}</p>}
  </div>
}

/** A status is only true when it was read: while the page is visible it is read again each minute, and on return to it. */
export function useGmailStatusRefresh(refresh: () => void, enabled = true) {
  const latest = useRef(refresh)
  latest.current = refresh
  useEffect(() => {
    if (!enabled) return
    const read = () => { if (document.visibilityState === 'visible') latest.current() }
    const timer = window.setInterval(read, 60_000)
    document.addEventListener('visibilitychange', read)
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', read) }
  }, [enabled])
}
