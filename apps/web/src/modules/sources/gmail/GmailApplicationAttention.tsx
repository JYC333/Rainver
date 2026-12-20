import { useEffect } from 'react'
import { Link, useLocation } from 'react-router-dom'
import type { GmailDigest, GmailMailboxSyncStatus } from '@rainver/protocol'
import { Button } from '../../../components/ui/button'
import { StatusBadge } from '../../../components/ui/badge'
import { spacePath } from '../../../core/navigation'
import { useAppTranslation } from '../../../i18n'
import { formatDateTime } from '../../../i18n/format'
import { gmailDigestReason } from './gmailDigestStatus'
import { GMAIL_APPLICATION_RULES_ANCHOR } from './navigation'

const seg = encodeURIComponent
const MOVES = ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const

/**
 * The owner's automatic application updates that do not follow new mail although they should: which, why and what to do.
 * Kept apart from the mailbox status, because either can work without the other. The server decides what belongs here, by
 * the same rule as the Inbox notice that links to this section. A Project the owner can no longer read is neither named
 * nor linked.
 */
export function GmailApplicationAttention({ spaceId, digests, sync, mailbox }: {
  spaceId: string; digests: GmailDigest[]; sync: GmailMailboxSyncStatus[]; mailbox: (connectionId: string) => string | null
}) {
  const { t } = useAppTranslation()
  const { hash } = useLocation()
  const rules = digests.filter(digest => digest.attention)
  const found = rules.length > 0
  useEffect(() => {
    if (!found || hash !== `#${GMAIL_APPLICATION_RULES_ANCHOR}`) return
    const show = () => document.getElementById(GMAIL_APPLICATION_RULES_ANCHOR)?.scrollIntoView()
    show()
    // The cards above may still be loading and would push it out of view again, until the person moves the page themselves.
    const page = document.getElementById('gmail')
    if (!page || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(show)
    const stop = () => { observer.disconnect(); for (const event of MOVES) window.removeEventListener(event, stop) }
    observer.observe(page)
    for (const event of MOVES) window.addEventListener(event, stop, { passive: true })
    const timer = window.setTimeout(stop, 5_000)
    return () => { window.clearTimeout(timer); stop() }
  }, [found, hash])
  if (!found) return null
  return <section id={GMAIL_APPLICATION_RULES_ANCHOR} className="space-y-2" aria-labelledby="gmail-application-attention">
    <h3 id="gmail-application-attention" className="text-sm font-medium">{t('gmail_ui.attention.title')}</h3>
    <p className="text-xs text-muted-foreground">{t('gmail_ui.attention.intro')}</p>
    <ul className="space-y-2">{rules.map(digest => {
      const attention = digest.attention!
      const reason = gmailDigestReason(digest)
      const status = sync.find(status => status.connection_id === digest.connection_id)
      const checks = !status || attention === 'new_card' || status.mode === 'stopped' || status.mode === 'delayed' ? null
        : status.mode === 'off' ? 'off' : status.check_interval_seconds === null ? 'limited' : 'on'
      const email = mailbox(digest.connection_id)
      return <li key={digest.id} className="space-y-1 rounded-md border border-border p-3 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <p className="min-w-0 break-words font-medium">{digest.project_name ?? t('gmail_ui.digests.application')}</p>
          <StatusBadge status="attention" label={t(`gmail_ui.attention.state.${attention}`)} />
        </div>
        {reason.text && <p>{t('gmail_ui.attention.reason', { reason: t(reason.text) })}</p>}
        {reason.nextStep && <p>{t(`gmail_ui.attention.next.${attention}`)}</p>}
        {checks && <p className="text-xs text-muted-foreground">{t(`gmail_ui.attention.mailbox_${checks}`)}</p>}
        <p className="break-words text-xs text-muted-foreground">{[
          email ? t('gmail_ui.monitors.mailbox', { email }) : null,
          digest.mail_items && digest.status !== 'ended' ? t('gmail_ui.digests.mail_items', digest.mail_items) : null,
          digest.retry_at ? t('gmail_ui.digests.retry_at', { date: formatDateTime(digest.retry_at) }) : null,
        ].filter(Boolean).join(' · ')}</p>
        {digest.project_name && <Button size="sm" variant="outline" asChild><Link to={spacePath(spaceId, digest.room_id
          ? `/projects/${seg(digest.project_id)}/rooms?room=${seg(digest.room_id)}&conversation=${seg(digest.session_id)}`
          : `/projects/${seg(digest.project_id)}/agents/${seg(digest.agent_id)}/chat?session=${seg(digest.session_id)}`)}>
          {t(digest.room_id ? 'gmail_ui.digests.open_room_conversation' : 'gmail_ui.private_read.open')}</Link></Button>}
      </li>
    })}</ul>
  </section>
}
