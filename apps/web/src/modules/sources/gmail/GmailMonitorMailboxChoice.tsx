import { useEffect, useRef, useState } from 'react'
import type { GmailMonitorMailboxOptions } from '@rainver/protocol'
import { gmailApi, gmailConsentUrl, gmailFailure } from '../../../api/gmail'
import { SafeExternalLink } from '../../../components/SafeExternalLink'
import { Button } from '../../../components/ui/button'
import { Select } from '../../../components/ui/select'
import { useAppTranslation } from '../../../i18n'
import { errMsg } from '../../../lib/utils'

/** What the card can decide now: whether a mailbox is chosen and saved, and the card revision that shows it. */
export interface GmailMonitorMailboxState { applies: boolean; chosen: boolean; revision: string | null; summary: string | null; saving: boolean }
export const gmailMonitorMailboxAcceptable = (state: GmailMonitorMailboxState | null) => Boolean(state && (!state.applies || (state.chosen && state.revision && !state.saving)))

/**
 * On the owner's own pending Gmail monitor card drafted where others read: which of their mailboxes it watches. The
 * addresses come from the owner's own connections when the card is shown, only to them; the Agent and the other
 * readers never see them. A choice is rechecked and saved by the server, which redraws the card; acceptance names
 * the revision shown here. Only the latest request's answer is shown.
 *
 * With no mailbox connected in this Space the card offers to connect one in place: Google's consent page opens in a
 * new tab on the owner's own click (the same start as Connectors → Gmail, for the card's Space), and the choices are
 * read again when they come back to this tab or ask for it — the card then continues as usual, no new card needed.
 */
export function GmailMonitorMailboxChoice({ proposalId, scope, onState, reloadKey = 0 }: {
  proposalId: string
  scope: { spaceId?: string; signal?: AbortSignal }
  onState: (state: GmailMonitorMailboxState) => void
  reloadKey?: number
}) {
  const { t } = useAppTranslation()
  const [options, setOptions] = useState<GmailMonitorMailboxOptions | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reload, setReload] = useState(0)
  const [consent, setConsent] = useState<{ kind: 'preparing' } | { kind: 'ready'; url: string } | { kind: 'failed'; error: string } | null>(null)
  const latest = useRef(0)
  const stateOf = (out: GmailMonitorMailboxOptions, busy = false): GmailMonitorMailboxState =>
    ({ applies: out.applies, chosen: out.choices.some(c => c.selected && c.available), revision: out.card_revision, summary: out.summary, saving: busy })

  useEffect(() => {
    const request = ++latest.current
    setLoadFailed(false)
    onState({ applies: true, chosen: false, revision: null, summary: null, saving: true })
    gmailApi.monitorMailboxOptions(proposalId, scope).then(out => {
      if (request !== latest.current) return
      setOptions(out); onState(stateOf(out))
    }).catch(() => {
      if (request !== latest.current) return
      setLoadFailed(true); onState({ applies: true, chosen: false, revision: null, summary: null, saving: false })
    })
    return () => { if (request === latest.current) latest.current += 1 }
    // onState is the parent's setter; reloading on its identity would refetch on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proposalId, scope, reloadKey, reload])

  // Waiting for a mailbox to be connected (in another tab): read the choices again when the owner comes back here.
  const waiting = Boolean(options?.applies && !options.choices.some(c => c.available))
  useEffect(() => {
    if (!waiting) return
    const again = () => { if (document.visibilityState === 'visible') setReload(value => value + 1) }
    window.addEventListener('focus', again)
    document.addEventListener('visibilitychange', again)
    return () => { window.removeEventListener('focus', again); document.removeEventListener('visibilitychange', again) }
  }, [waiting])

  const connect = async () => {
    if (consent?.kind === 'preparing') return
    setConsent({ kind: 'preparing' })
    try {
      const out = await gmailApi.startOAuth({}, { spaceId: scope.spaceId, signal: scope.signal })
      // Only Google's own consent page becomes a link, whatever the reply says.
      const url = gmailConsentUrl(out.authorize_url)
      setConsent(url ? { kind: 'ready', url } : { kind: 'failed', error: t('gmail_ui.errors.consent_invalid') })
    } catch (failure) {
      setConsent({ kind: 'failed', error: t(`gmail_ui.errors.${gmailFailure(failure)}`) })
    }
  }

  if (loadFailed) return <p role="alert" className="mt-2 text-xs text-destructive">{t('gmail_ui.monitors.choices_failed')}</p>
  if (!options) return null
  if (!options.applies) return null
  if (waiting) return <div className="mt-2 space-y-2">
    <p role="status" className="text-xs text-muted-foreground">{t('gmail_ui.monitors.no_choices')}</p>
    <div className="flex flex-wrap items-center gap-2">
      {consent?.kind === 'ready'
        ? <Button size="sm" asChild><SafeExternalLink href={consent.url}>{t('gmail_ui.monitors.connect_continue')}</SafeExternalLink></Button>
        : <Button size="sm" disabled={consent?.kind === 'preparing'} onClick={() => void connect()}>
          {consent?.kind === 'preparing' ? t('gmail_ui.monitors.connect_preparing') : t('gmail_ui.monitors.connect_here')}
        </Button>}
      <Button size="sm" variant="outline" onClick={() => setReload(value => value + 1)}>{t('gmail_ui.monitors.connect_refresh')}</Button>
    </div>
    {consent?.kind === 'ready' && <p className="text-[11px] text-muted-foreground">{t('gmail_ui.monitors.connect_hint')}</p>}
    {consent?.kind === 'failed' && <p role="alert" className="text-xs text-destructive">{t('gmail_ui.monitors.connect_failed', { error: consent.error })}</p>}
  </div>
  const selected = options.choices.find(c => c.selected)?.connection_id ?? ''
  const choose = async (connectionId: string) => {
    if (saving || !connectionId || connectionId === selected) return
    const request = ++latest.current
    setSaving(true); setError(null)
    if (options) onState(stateOf(options, true))
    try {
      const out = await gmailApi.selectMonitorMailbox(proposalId, connectionId, crypto.randomUUID(), scope)
      if (request !== latest.current) return
      setOptions(out); onState(stateOf(out))
    } catch (failure) {
      if (request !== latest.current) return
      setError(t('gmail_ui.monitors.choice_failed', { error: errMsg(failure) }))
      if (options) onState(stateOf(options))
    } finally {
      if (request === latest.current) setSaving(false)
    }
  }
  return <div className="mt-2 space-y-1">
    <p className="text-xs font-medium">{t('gmail_ui.monitors.choose_mailbox')}</p>
    <Select
      size="sm"
      ariaLabel={t('gmail_ui.monitors.choose_mailbox')}
      value={selected}
      disabled={saving}
      wrapLabels
      onChange={value => void choose(value)}
      options={[
        ...(selected ? [] : [{ value: '', label: t('gmail_ui.monitors.choose_mailbox_placeholder'), disabled: true }]),
        ...options.choices.map(c => ({ value: c.connection_id, label: c.available ? c.mailbox_email : t('gmail_ui.monitors.mailbox_unavailable', { email: c.mailbox_email }), disabled: !c.available })),
      ]}
    />
    <p className="text-[11px] text-muted-foreground">{t('gmail_ui.monitors.choose_mailbox_hint')}</p>
    {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
  </div>
}
