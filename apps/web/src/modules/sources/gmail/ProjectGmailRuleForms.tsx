import { useState } from 'react'
import {
  GMAIL_APPLICATION_UPDATE_EFFECTS, type GmailApplicationFallbackCheck, type GmailApplicationUpdateEffect, type GmailProjectApplicationAutomation, type ProjectResourceGrant,
} from '@rainver/protocol'
import { gmailApi } from '../../../api/gmail'
import { ApiRequestError } from '../../../api/transport'
import { Button } from '../../../components/ui/button'
import { Input } from '../../../components/ui/input'
import { Select } from '../../../components/ui/select'
import { useAppTranslation } from '../../../i18n'

/** The refusal codes a rule form explains; anything else reads as a plain failure. */
const KNOWN_REFUSALS = new Set(['gmail_digest_project_edit_required', 'work_outside_authorized_scope', 'work_agent_not_admitted', 'project_resource_own_offer_exceeded',
  'gmail_resource_authorization_ended', 'gmail_digest_connection_changed', 'gmail_digest_execution_unavailable', 'project_resource_grant_changed'])
function refusalKey(error: unknown): string {
  const code = error instanceof ApiRequestError ? (error.payload?.error as { metadata?: { code?: unknown } } | undefined)?.metadata?.code : undefined
  return typeof code === 'string' && KNOWN_REFUSALS.has(code) ? `gmail_ui.digests.rules.refused.${code}` : 'gmail_ui.digests.rules.failed'
}
const browserZone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' } catch { return 'UTC' } }
type Check = 'frequent' | 'daily'
const fallbackFor = (check: Check, time: string, zone: string): GmailApplicationFallbackCheck =>
  check === 'daily' ? { mode: 'daily', local_time: time, time_zone: zone } : { mode: 'frequent' }

function EffectChoices({ value, onChange, disabled, idPrefix }: { value: GmailApplicationUpdateEffect[]; onChange: (next: GmailApplicationUpdateEffect[]) => void; disabled: boolean; idPrefix: string }) {
  const { t } = useAppTranslation()
  return <fieldset className="space-y-1">
    <legend className="font-medium">{t('gmail_ui.digests.rules.effects')}</legend>
    {GMAIL_APPLICATION_UPDATE_EFFECTS.map(effect => <label key={effect} htmlFor={`${idPrefix}-${effect}`} className="flex items-start gap-2 max-md:min-h-[44px]">
      <input id={`${idPrefix}-${effect}`} type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" disabled={disabled} checked={value.includes(effect)}
        onChange={() => onChange(value.includes(effect) ? value.filter(e => e !== effect) : [...value, effect])} />
      <span className="min-w-0">{t(`gmail_ui.execution.effects.${effect}`)}</span>
    </label>)}
  </fieldset>
}

function CheckChoice({ check, time, zone, onChange, disabled }: { check: Check; time: string; zone: string; onChange: (check: Check, time: string) => void; disabled: boolean }) {
  const { t } = useAppTranslation()
  return <div className="flex flex-wrap items-end gap-2">
    <label className="block min-w-48 space-y-1">
      <span className="font-medium">{t('gmail_ui.digests.rules.missed_mail')}</span>
      <Select overlay ariaLabel={t('gmail_ui.digests.rules.missed_mail')} disabled={disabled} value={check} onChange={value => onChange(value as Check, time)}
        options={[{ value: 'frequent', label: t('gmail_ui.digests.rules.check_frequent') }, { value: 'daily', label: t('gmail_ui.digests.rules.check_daily') }]} />
    </label>
    {check === 'daily' && <label className="block space-y-1">
      <span className="font-medium">{t('gmail_ui.digests.rules.check_time', { zone })}</span>
      <Input type="time" value={time} disabled={disabled} onChange={event => onChange(check, event.target.value)} className="w-32" />
    </label>}
  </div>
}

/**
 * ADR 0040: an editor sets up a new Project rule on one offer they choose explicitly (several mailboxes can be offered to
 * a Project; nothing is picked for them). Only offers the server says they may use are listed. Within the offer it is
 * created at once; beyond it only a request goes to the mailbox owner.
 */
export function ProjectGmailRuleCreate({ projectId, spaceId, offers, keyFor, settle, onDone }: {
  projectId: string; spaceId: string; offers: ProjectResourceGrant[]; keyFor: (intent: string) => string; settle: (intent: string) => void; onDone: () => void
}) {
  const { t } = useAppTranslation()
  const [open, setOpen] = useState(false)
  const [grantId, setGrantId] = useState('')
  const [effects, setEffects] = useState<GmailApplicationUpdateEffect[]>([])
  const [sent, setSent] = useState(false)
  const [check, setCheck] = useState<Check>('frequent')
  const [time, setTime] = useState('08:00')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ tone: 'status' | 'alert'; key: string } | null>(null)
  const offer = offers.find(o => o.grant_id === grantId)
  const sentAllowed = offer ? offer.read_scope.mail !== 'inbox' : false
  if (!offers.length) return null
  const choose = (id: string) => {
    const next = offers.find(o => o.grant_id === id)
    setGrantId(id)
    // Start from what the offer allows: its facts (none named: the standard ones), and sent mail where it covers it.
    setEffects(next ? ((next.outputs as GmailApplicationUpdateEffect[] | null) ?? GMAIL_APPLICATION_UPDATE_EFFECTS.filter(e => e !== 'item_progress')) : [])
    setSent(!!next && next.read_scope.mail !== 'inbox')
  }
  const submit = async () => {
    if (!offer || !effects.length || busy) return
    const fallback = fallbackFor(check, time, browserZone())
    const intent = `create:${offer.grant_id}:${[...effects].sort().join(',')}:${sent}:${JSON.stringify(fallback)}`
    setBusy(true)
    setMessage(null)
    try {
      const result = await gmailApi.createProjectApplicationUpdate({ project_id: projectId, grant_id: offer.grant_id, effects, include_sent: sent, fallback_check: fallback }, keyFor(intent), { spaceId })
      settle(intent)
      setMessage({ tone: 'status', key: result.state === 'created' ? 'gmail_ui.digests.rules.created' : 'gmail_ui.digests.rules.requested' })
      if (result.state === 'created') setOpen(false)
      onDone()
    } catch (error) { setMessage({ tone: 'alert', key: refusalKey(error) }) } finally { setBusy(false) }
  }
  return <div className="space-y-2 border-t border-border pt-3 text-sm">
    {!open && <Button size="sm" variant="outline" className="max-md:min-h-[44px]" onClick={() => { setOpen(true); setMessage(null); if (!grantId && offers.length === 1) choose(offers[0]!.grant_id) }}>
      {t('gmail_ui.digests.rules.new')}
    </Button>}
    {open && <form className="space-y-3" aria-label={t('gmail_ui.digests.rules.new')} onSubmit={event => { event.preventDefault(); void submit() }}>
      <label className="block space-y-1">
        <span className="font-medium">{t('gmail_ui.digests.rules.offer')}</span>
        <Select overlay ariaLabel={t('gmail_ui.digests.rules.offer')} disabled={busy} value={grantId} onChange={choose}
          options={[...(offer ? [] : [{ value: '', label: t('gmail_ui.digests.rules.offer_choose'), disabled: true }]), ...offers.map(o => ({ value: o.grant_id, label: [o.resource_label, o.owner_name ? t('gmail_ui.digests.project.owner', { owner: o.owner_name }) : t('gmail_ui.digests.project.owner_unknown'), o.execution_label].filter(Boolean).join(' · ') }))]} />
      </label>
      {offer && <>
        <EffectChoices idPrefix="new-rule" value={effects} onChange={setEffects} disabled={busy} />
        <label className="flex items-start gap-2 max-md:min-h-[44px]">
          <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" disabled={busy} checked={sent} onChange={() => setSent(!sent)} />
          <span>{t(sentAllowed ? 'gmail_ui.digests.rules.include_sent' : 'gmail_ui.digests.rules.include_sent_request')}</span>
        </label>
        <CheckChoice check={check} time={time} zone={browserZone()} disabled={busy} onChange={(c, v) => { setCheck(c); setTime(v) }} />
        <p className="text-xs text-muted-foreground">{t('gmail_ui.digests.rules.create_hint')}</p>
      </>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" className="max-md:min-h-[44px]" disabled={busy || !offer || !effects.length}>{t('gmail_ui.digests.rules.create')}</Button>
        <Button type="button" size="sm" variant="ghost" className="max-md:min-h-[44px]" disabled={busy} onClick={() => setOpen(false)}>{t('gmail_ui.digests.rules.cancel')}</Button>
      </div>
    </form>}
    {message && <p role={message.tone} className={message.tone === 'alert' ? 'text-destructive' : 'text-muted-foreground'}>{t(message.key)}</p>}
  </div>
}

/**
 * ADR 0040 §6: an editor whom the server lets manage this rule changes its facts or sent-mail coverage (within the offer at
 * once, beyond it as a request while the rule keeps running on its current facts) and, separately, when it looks for missed
 * mail. The two are independent saves, each with its own result, so one can never half-succeed with the other: a facts
 * change waiting for the mailbox owner's approval leaves the shown facts and schedule as the server reports them.
 */
export function ProjectGmailRuleEdit({ projectId, spaceId, item, keyFor, settle, onDone, onClose }: {
  projectId: string; spaceId: string; item: GmailProjectApplicationAutomation; keyFor: (intent: string) => string; settle: (intent: string) => void
  onDone: () => void; onClose: () => void
}) {
  const { t } = useAppTranslation()
  const [effects, setEffects] = useState<GmailApplicationUpdateEffect[]>(item.effects)
  const [sent, setSent] = useState(!!item.include_sent)
  const daily = item.monitoring.daily_check
  const [check, setCheck] = useState<Check>(daily ? 'daily' : 'frequent')
  const [time, setTime] = useState(daily?.local_time ?? '08:00')
  // A daily check keeps the time zone it was set in; a new one takes the browser's.
  const zone = daily?.time_zone ?? browserZone()
  const [busy, setBusy] = useState(false)
  const [factsMessage, setFactsMessage] = useState<{ tone: 'status' | 'alert'; key: string } | null>(null)
  const [scheduleMessage, setScheduleMessage] = useState<{ tone: 'status' | 'alert'; key: string } | null>(null)
  const changedFacts = [...effects].sort().join(',') !== [...item.effects].sort().join(',') || sent !== !!item.include_sent
  const changedSchedule = check !== (daily ? 'daily' : 'frequent') || (check === 'daily' && time !== daily?.local_time)
  const saveFacts = async () => {
    if (busy || !effects.length) return
    if (!changedFacts) { setFactsMessage({ tone: 'status', key: 'gmail_ui.digests.rules.unchanged' }); return }
    setBusy(true)
    setFactsMessage(null)
    try {
      const intent = `change:${item.digest_id}:${[...effects].sort().join(',')}:${sent}`
      const result = await gmailApi.changeProjectApplicationUpdate({ project_id: projectId, digest_id: item.digest_id, effects, include_sent: sent }, keyFor(intent), { spaceId })
      settle(intent)
      if (result.state === 'requested') {
        // Nothing changed yet: the form shows the facts the rule still records until the owner approves.
        setEffects(item.effects)
        setSent(!!item.include_sent)
      }
      setFactsMessage({ tone: 'status', key: result.state === 'requested' ? 'gmail_ui.digests.rules.change_requested'
        : result.state === 'changed' ? 'gmail_ui.digests.rules.changed' : 'gmail_ui.digests.rules.unchanged' })
      onDone()
    } catch (error) { setFactsMessage({ tone: 'alert', key: refusalKey(error) }) } finally { setBusy(false) }
  }
  const saveSchedule = async () => {
    if (busy || !item.can_change_schedule) return
    if (!changedSchedule) { setScheduleMessage({ tone: 'status', key: 'gmail_ui.digests.rules.unchanged' }); return }
    setBusy(true)
    setScheduleMessage(null)
    try {
      const fallback = fallbackFor(check, time, zone)
      const intent = `schedule:${item.digest_id}:${JSON.stringify(fallback)}`
      const result = await gmailApi.setProjectApplicationUpdateSchedule(projectId, item.digest_id, fallback, keyFor(intent), { spaceId })
      settle(intent)
      setScheduleMessage({ tone: 'status', key: result.changed === false ? 'gmail_ui.digests.rules.unchanged' : 'gmail_ui.digests.rules.schedule_changed' })
      onDone()
    } catch (error) { setScheduleMessage({ tone: 'alert', key: refusalKey(error) }) } finally { setBusy(false) }
  }
  const note = (message: { tone: 'status' | 'alert'; key: string } | null) => message &&
    <p role={message.tone} className={message.tone === 'alert' ? 'text-destructive' : 'text-muted-foreground'}>{t(message.key)}</p>
  return <div className="space-y-3 rounded-md border border-border p-3 text-sm">
    <form className="space-y-3" aria-label={t('gmail_ui.digests.rules.effects')} onSubmit={event => { event.preventDefault(); void saveFacts() }}>
      <EffectChoices idPrefix={`edit-${item.digest_id}`} value={effects} onChange={setEffects} disabled={busy} />
      <label className="flex items-start gap-2 max-md:min-h-[44px]">
        <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" disabled={busy} checked={sent} onChange={() => setSent(!sent)} />
        <span>{t('gmail_ui.digests.rules.include_sent')}</span>
      </label>
      <p className="text-xs text-muted-foreground">{t('gmail_ui.digests.rules.change_hint')}</p>
      <Button type="submit" size="sm" className="max-md:min-h-[44px]" disabled={busy || !effects.length}>{t('gmail_ui.digests.rules.save_facts')}</Button>
      {note(factsMessage)}
    </form>
    {item.can_change_schedule && <form className="space-y-3 border-t border-border pt-3" aria-label={t('gmail_ui.digests.rules.missed_mail')} onSubmit={event => { event.preventDefault(); void saveSchedule() }}>
      <CheckChoice check={check} time={time} zone={zone} disabled={busy} onChange={(c, v) => { setCheck(c); setTime(v) }} />
      <p className="text-xs text-muted-foreground">{t('gmail_ui.digests.rules.schedule_hint')}</p>
      <Button type="submit" size="sm" variant="outline" className="max-md:min-h-[44px]" disabled={busy}>{t('gmail_ui.digests.rules.save_schedule')}</Button>
      {note(scheduleMessage)}
    </form>}
    <Button type="button" size="sm" variant="ghost" className="max-md:min-h-[44px]" disabled={busy} onClick={onClose}>{t('gmail_ui.digests.rules.close')}</Button>
  </div>
}
