import { Link } from 'react-router-dom'
import type { GmailConnection, GmailConnectionFault } from '@rainver/protocol'
import { Button } from '../../../components/ui/button'
import { StatusBadge } from '../../../components/ui/badge'
import { useAppTranslation } from '../../../i18n'
import { formatDateTime } from '../../../i18n/format'

/**
 * A mailbox that is connected again while automatic application updates that its lost authorization ended are still
 * owed: reconnecting does not restart them (nothing revoked comes back by itself), so the owner confirms a new card.
 */
export function GmailNewCardNotice({ connection, rulesHref }: { connection: GmailConnection; rulesHref?: string }) {
  const { t } = useAppTranslation()
  const count = connection.application_updates_need_new_card ?? 0
  if (connection.status !== 'active' || count === 0) return null
  return <div role="status" className="space-y-2 rounded-md border border-border bg-muted/40 p-3 text-sm">
    <p>{t('gmail_ui.health.new_card', { count })}</p>
    {rulesHref && <Button size="sm" variant="outline" className="max-md:min-h-[44px]" asChild>
      <Link to={rulesHref}>{t('gmail_ui.health.new_card_open')}</Link>
    </Button>}
  </div>
}

const IMPACT_KEYS = ['active_monitors', 'application_updates_ended', 'digests_ended', 'read_consents_ended'] as const

function FaultEntry({ fault }: { fault: GmailConnectionFault }) {
  const { t } = useAppTranslation()
  const open = fault.resolved_at === null
  const impact = [
    fault.impact.credential_removed ? t('gmail_ui.health.impact.credential_removed') : null,
    ...IMPACT_KEYS.map(key => fault.impact[key] > 0 ? t(`gmail_ui.health.impact.${key}`, { count: fault.impact[key] }) : null),
  ].filter((part): part is string => part !== null)
  return <li className="space-y-1 border-t border-border pt-2 text-xs first:border-t-0 first:pt-0">
    <div className="flex flex-wrap items-center gap-2">
      <span className="font-medium">{t(`gmail_ui.health.class.${fault.fault_class}`)}</span>
      <StatusBadge status={open ? 'attention' : 'inactive'} label={t(open ? 'gmail_ui.health.open' : `gmail_ui.health.resolution.${fault.resolution}`)} />
    </div>
    <p className="text-muted-foreground">{[
      t('gmail_ui.health.first_at', { date: formatDateTime(fault.first_at) }),
      fault.occurrences > 1 ? t('gmail_ui.health.repeated', { count: fault.occurrences, date: formatDateTime(fault.last_at) }) : null,
      fault.resolved_at ? t('gmail_ui.health.resolved_at', { date: formatDateTime(fault.resolved_at) }) : null,
    ].filter(Boolean).join(' · ')}</p>
    {impact.length > 0 && <p className="text-muted-foreground">{t('gmail_ui.health.impact.label', { impact: impact.join(', ') })}</p>}
    {fault.next_step !== 'none' && <p>{t(`gmail_ui.health.next.${fault.next_step}`)}</p>}
  </li>
}

/**
 * The mailbox's own fault history, kept after it recovers, reconnects or restarts: when, what kind, what it stopped and
 * how it ended. Only what Rainver observed is listed; nothing before the history started is guessed.
 */
export function GmailConnectionFaultHistory({ connection }: { connection: GmailConnection }) {
  const { t } = useAppTranslation()
  const faults = connection.faults ?? []
  if (!faults.length) return null
  const open = faults.some(fault => fault.resolved_at === null)
  return <details className="rounded-md border border-border p-3 text-sm" open={open}>
    <summary className="cursor-pointer font-medium">{t('gmail_ui.health.title', { count: faults.length })}</summary>
    <p className="mt-1 text-xs text-muted-foreground">{t('gmail_ui.health.intro')}</p>
    <ul className="mt-2 space-y-2" aria-label={t('gmail_ui.health.title', { count: faults.length })}>
      {faults.map(fault => <FaultEntry key={`${fault.fault_class}:${fault.first_at}`} fault={fault} />)}
    </ul>
  </details>
}
