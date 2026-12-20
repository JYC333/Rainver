import { useCallback, useEffect, useMemo, useState } from 'react'
import { Loader2 } from 'lucide-react'
import type { InformationAlertOverview, InformationAlertRule, InformationAlertRuleKind, InformationFollow } from '@rainver/protocol'
import { informationCenterApi } from '../../api/informationCenter'
import { refusalCode } from '../../api/transport'
import { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'
import { Button } from '../../components/ui/button'
import { ConfirmDialog, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { Input } from '../../components/ui/input'
import { Select } from '../../components/ui/select'
import { readFailure, type ReadFailure } from './readFailure'

const KINDS: readonly InformationAlertRuleKind[] = ['topic', 'source', 'keyword', 'important_change']

function Toggle({ checked, disabled, onChange, children }: { checked: boolean; disabled?: boolean; onChange: (checked: boolean) => void; children: React.ReactNode }) {
  return (
    <label className="flex min-h-[44px] items-start gap-2 text-sm sm:min-h-0">
      <input type="checkbox" className="mt-0.5 shrink-0 accent-primary" checked={checked} disabled={disabled} onChange={e => onChange(e.target.checked)} />
      <span className="min-w-0">{children}</span>
    </label>
  )
}

/**
 * The person's own Information Center alerts: how they are alerted (proactive alerts, quiet hours with an urgent
 * exception, WeChat), their explicit conditions (add, pause/resume, urgent, remove) and their recent alerts. Every
 * change is saved on the server and re-read; a failed or refused read never leaves an earlier answer on screen.
 * `follows` are the person's own follows (already read by the page), offered as a rule's topic or Source.
 */
export function AlertsDialog({ open, onOpenChange, follows, onOpenItem }: {
  open: boolean; onOpenChange: (open: boolean) => void; follows: InformationFollow[]; onOpenItem: (key: string) => void
}) {
  const { t } = useAppTranslation()
  const [overview, setOverview] = useState<InformationAlertOverview | null>(null)
  const [state, setState] = useState<'loading' | 'ready' | ReadFailure>('loading')
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const [cancelling, setCancelling] = useState<InformationAlertRule | null>(null)
  const [quiet, setQuiet] = useState<InformationAlertOverview['settings']['quiet_hours'] | null>(null)
  // `duplicate`: the server refused the edited keyword as another live rule's condition in the same scope.
  const [editing, setEditing] = useState<{ id: string; keyword: string; duplicate?: boolean } | null>(null)
  const [draft, setDraft] = useState<{ kind: InformationAlertRuleKind; goal: string; source: string; keyword: string; urgent: boolean }>({ kind: 'topic', goal: '', source: '', keyword: '', urgent: false })

  const load = useCallback(async (signal?: AbortSignal) => {
    setState('loading')
    try {
      const next = await informationCenterApi.alerts(signal)
      if (signal?.aborted) return
      setOverview(next)
      setQuiet(next.settings.quiet_hours)
      setState('ready')
    } catch (error) {
      if (signal?.aborted) return
      setOverview(null)
      setState(readFailure(error))
    }
  }, [])
  useEffect(() => {
    if (!open) { setOverview(null); setCancelling(null); setEditing(null); return }
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [open, load])
  // `refusedHere` takes a refusal the caller shows itself (and returns true), so it is not a generic failure.
  const save = (write: () => Promise<unknown>, after?: () => void, refusedHere?: (error: unknown) => boolean) => {
    setSaving(true)
    setFailed(false)
    write().then(async () => { after?.(); await load() }, error => {
      if (refusedHere?.(error)) return
      if (readFailure(error) === 'refused') { setOverview(null); setState('refused') } else setFailed(true)
    }).finally(() => setSaving(false))
  }

  const topics = useMemo(() => follows.filter(follow => !follow.merged), [follows])
  const sources = useMemo(() => {
    const seen = new Map<string, { space_id: string; id: string; name: string }>()
    for (const follow of topics) for (const source of follow.sources) {
      // Only a Source the server named: it names one only to a person who reads it themselves (another member's
      // private Source of a shared Project topic stays unnamed and is never offered; the server refuses it anyway).
      if (!source.name) continue
      const key = `${follow.space.id}:${source.source_connection_id}`
      if (!seen.has(key)) seen.set(key, { space_id: follow.space.id, id: source.source_connection_id, name: source.name })
    }
    return [...seen.entries()].map(([value, s]) => ({ value, ...s }))
  }, [topics])
  const topicName = (follow: InformationFollow) => follow.title ?? follow.summary ?? '—'
  const kindOptions = KINDS.map(value => ({ value, label: t(`information_alerts.rules.kind.${value}`) }))
  const topicOptions = [
    { value: '', label: t(draft.kind === 'topic' ? 'information_alerts.add.pick_topic' : 'information_alerts.add.any_topic') },
    ...topics.map(follow => ({ value: follow.goal_id, label: topicName(follow) })),
  ]
  const sourceOptions = [{ value: '', label: t('information_alerts.add.pick_source') }, ...sources.map(s => ({ value: s.value, label: s.name }))]
  const keywordOk = draft.keyword.trim().length >= 2
  const canAdd = draft.kind === 'topic' ? !!draft.goal : draft.kind === 'source' ? !!draft.source : draft.kind === 'keyword' ? keywordOk : true
  const add = () => {
    const goal = topics.find(follow => follow.goal_id === draft.goal)
    const source = sources.find(s => s.value === draft.source)
    const input = draft.kind === 'source'
      ? { kind: draft.kind, space_id: source!.space_id, source_connection_id: source!.id, urgent: draft.urgent }
      : { kind: draft.kind, ...(goal ? { space_id: goal.space.id, goal_id: goal.goal_id } : {}), ...(draft.kind === 'keyword' ? { keyword: draft.keyword.trim() } : {}), urgent: draft.urgent }
    save(() => informationCenterApi.createAlertRule(input), () => setDraft(d => ({ ...d, goal: '', source: '', keyword: '', urgent: false })))
  }
  const ruleLabel = (rule: InformationAlertRule) => {
    const kind = t(`information_alerts.rules.kind.${rule.kind}`)
    // A scoped rule names its topic only while the person reads it; an unread one shows no name.
    const scoped = !rule.goal_id ? t('information_alerts.rules.anywhere') : rule.target_name ? t('information_alerts.rules.in_topic', { name: rule.target_name }) : '—'
    const target = rule.kind === 'keyword' ? `“${rule.keyword}” ${scoped}` : rule.kind === 'important_change' ? scoped : (rule.target_name ?? '—')
    return t('information_alerts.rules.label', { kind, target })
  }
  const settings = overview?.settings

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-h-[90dvh] w-[calc(100vw-1rem)] max-w-2xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t('information_alerts.title')}</DialogTitle>
            <DialogDescription>{t('information_alerts.description')}</DialogDescription>
          </DialogHeader>
          {state === 'loading' && !overview && <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" aria-hidden />{t('information_center.loading')}</p>}
          {(state === 'retry' || state === 'refused') && (
            <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-destructive/40 p-3 text-sm">
              <span>{t(state === 'refused' ? 'information_center.refused' : 'information_center.failed')}</span>
              <Button variant="outline" size="sm" onClick={() => void load()}>{t('information_center.retry')}</Button>
            </div>
          )}
          {overview && settings && quiet && (
            <div className="space-y-5" aria-busy={saving || state === 'loading'}>
              {failed && <p role="alert" className="text-sm text-destructive">{t('information_alerts.failed')}</p>}

              <section className="space-y-2">
                <h3 className="text-sm font-semibold">{t('information_alerts.settings.title')}</h3>
                <div className="space-y-2 rounded-lg border border-border p-3">
                  <Toggle checked={settings.proactive} disabled={saving} onChange={proactive => save(() => informationCenterApi.setAlertSettings({ proactive }))}>{t('information_alerts.settings.proactive')}</Toggle>
                  <Toggle checked={quiet.enabled} disabled={saving} onChange={enabled => setQuiet({ ...quiet, enabled })}>{t('information_alerts.settings.quiet')}</Toggle>
                  <div className="grid gap-2 sm:grid-cols-3">
                    <label className="space-y-1 text-xs text-muted-foreground">{t('information_alerts.settings.quiet_from')}
                      <Input type="time" value={quiet.start} disabled={saving} onChange={e => setQuiet({ ...quiet, start: e.target.value })} />
                    </label>
                    <label className="space-y-1 text-xs text-muted-foreground">{t('information_alerts.settings.quiet_to')}
                      <Input type="time" value={quiet.end} disabled={saving} onChange={e => setQuiet({ ...quiet, end: e.target.value })} />
                    </label>
                    <label className="space-y-1 text-xs text-muted-foreground">{t('information_alerts.settings.time_zone')}
                      <Input value={quiet.time_zone} disabled={saving} onChange={e => setQuiet({ ...quiet, time_zone: e.target.value })} />
                    </label>
                  </div>
                  <Button variant="outline" size="sm" disabled={saving || !quiet.time_zone.trim() || JSON.stringify(quiet) === JSON.stringify(settings.quiet_hours)}
                    onClick={() => save(() => informationCenterApi.setAlertSettings({ quiet_hours: { ...quiet, time_zone: quiet.time_zone.trim() } }))}>{t('information_alerts.settings.save_quiet')}</Button>
                  <Toggle checked={settings.urgent_during_quiet} disabled={saving} onChange={urgent_during_quiet => save(() => informationCenterApi.setAlertSettings({ urgent_during_quiet }))}>{t('information_alerts.settings.urgent_during_quiet')}</Toggle>
                  <div className="space-y-1 border-t border-border pt-2">
                    <p className="text-sm text-muted-foreground">{t('information_alerts.settings.in_app')}</p>
                    <Toggle checked={settings.channels.wechat} disabled={saving || (!settings.channels.wechat_connected && !settings.channels.wechat)} onChange={wechat => save(() => informationCenterApi.setAlertSettings({ wechat }))}>{t('information_alerts.settings.wechat')}</Toggle>
                    {!settings.channels.wechat_connected && <p className="text-xs text-muted-foreground">{t('information_alerts.settings.wechat_not_connected')}</p>}
                    <p className="text-xs text-muted-foreground">{t('information_alerts.settings.email_unavailable')}</p>
                  </div>
                </div>
              </section>

              <section className="space-y-2">
                <h3 className="text-sm font-semibold">{t('information_alerts.rules.title')}</h3>
                {!overview.rules.length && <p className="text-sm text-muted-foreground">{t('information_alerts.rules.empty')}</p>}
                <ul className="divide-y divide-border rounded-lg border border-border">
                  {overview.rules.map(rule => (
                    <li key={rule.id} className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between">
                      <div className="min-w-0 space-y-0.5">
                        <p className="text-sm font-medium break-words">{ruleLabel(rule)}</p>
                        <p className="text-xs text-muted-foreground">
                          {[rule.status === 'paused' ? t('information_alerts.rules.paused') : null, rule.urgent ? t('information_alerts.rules.urgent') : null, formatDateTime(rule.created_at)].filter(Boolean).join(' · ')}
                        </p>
                        {!rule.available && <p className="text-xs text-muted-foreground">{t('information_alerts.rules.unavailable')}</p>}
                        {editing?.id === rule.id && (
                          // A new keyword applies to what this rule already has waiting too: the server judges each again.
                          <form className="flex flex-col gap-2 pt-1 sm:flex-row sm:items-center" onSubmit={event => {
                            event.preventDefault()
                            const keyword = editing.keyword.trim()
                            // Another live rule already has this keyword in the same scope: say so here and keep the
                            // typed keyword for another edit.
                            if (keyword.length >= 2) save(() => informationCenterApi.updateAlertRule(rule.id, { keyword }), () => setEditing(null), error => {
                              if (refusalCode(error) !== 'information_alert_rule_duplicate') return false
                              setEditing(current => current?.id === rule.id ? { ...current, duplicate: true } : current)
                              return true
                            })
                          }}>
                            <Input className="sm:max-w-xs" aria-label={t('information_alerts.rules.keyword_input')} maxLength={100} value={editing.keyword} disabled={saving}
                              aria-invalid={editing.duplicate || undefined} aria-describedby={editing.duplicate ? `alert-keyword-duplicate-${rule.id}` : undefined}
                              onChange={event => setEditing({ id: rule.id, keyword: event.target.value })} />
                            <div className="flex gap-2">
                              <Button type="submit" size="sm" disabled={saving || editing.keyword.trim().length < 2 || editing.keyword.trim() === rule.keyword}>{t('information_alerts.rules.save_keyword')}</Button>
                              <Button type="button" variant="outline" size="sm" disabled={saving} onClick={() => setEditing(null)}>{t('information_alerts.rules.cancel_edit')}</Button>
                            </div>
                          </form>
                        )}
                        {editing?.id === rule.id && editing.duplicate && <p id={`alert-keyword-duplicate-${rule.id}`} role="alert" className="text-xs text-destructive">{t('information_alerts.rules.keyword_duplicate')}</p>}
                        {editing?.id === rule.id && <p className="text-xs text-muted-foreground">{t('information_alerts.rules.keyword_note')}</p>}
                      </div>
                      <div className="flex shrink-0 flex-wrap gap-2">
                        {rule.kind === 'keyword' && editing?.id !== rule.id && (
                          <Button variant="outline" size="sm" disabled={saving} onClick={() => setEditing({ id: rule.id, keyword: rule.keyword ?? '' })}>{t('information_alerts.rules.edit_keyword')}</Button>
                        )}
                        <Button variant="outline" size="sm" disabled={saving} onClick={() => save(() => informationCenterApi.updateAlertRule(rule.id, { status: rule.status === 'active' ? 'paused' : 'active' }))}>
                          {t(rule.status === 'active' ? 'information_alerts.rules.pause' : 'information_alerts.rules.resume')}
                        </Button>
                        <Button variant="outline" size="sm" disabled={saving} onClick={() => save(() => informationCenterApi.updateAlertRule(rule.id, { urgent: !rule.urgent }))}>
                          {t(rule.urgent ? 'information_alerts.rules.unmark_urgent' : 'information_alerts.rules.mark_urgent')}
                        </Button>
                        <Button variant="destructive" size="sm" disabled={saving} onClick={() => setCancelling(rule)}>{t('information_alerts.rules.cancel')}</Button>
                      </div>
                    </li>
                  ))}
                </ul>
              </section>

              <section className="space-y-2">
                <h3 className="text-sm font-semibold">{t('information_alerts.add.title')}</h3>
                <div className="grid gap-2 rounded-lg border border-border p-3 sm:grid-cols-2">
                  <Select size="sm" ariaLabel={t('information_alerts.add.kind')} options={kindOptions} value={draft.kind} disabled={saving} onChange={value => setDraft(d => ({ ...d, kind: value as InformationAlertRuleKind, goal: '', source: '' }))} />
                  {draft.kind === 'source'
                    ? <Select size="sm" ariaLabel={t('information_alerts.add.source')} options={sourceOptions} value={draft.source} disabled={saving} onChange={source => setDraft(d => ({ ...d, source }))} />
                    : <Select size="sm" ariaLabel={t('information_alerts.add.topic')} options={topicOptions} value={draft.goal} disabled={saving} onChange={goal => setDraft(d => ({ ...d, goal }))} />}
                  {draft.kind === 'keyword' && (
                    <Input className="sm:col-span-2" aria-label={t('information_alerts.add.keyword')} placeholder={t('information_alerts.add.keyword_placeholder')} maxLength={100} value={draft.keyword} disabled={saving} onChange={e => setDraft(d => ({ ...d, keyword: e.target.value }))} />
                  )}
                  <div className="sm:col-span-2"><Toggle checked={draft.urgent} disabled={saving} onChange={urgent => setDraft(d => ({ ...d, urgent }))}>{t('information_alerts.add.urgent')}</Toggle></div>
                  <div className="sm:col-span-2"><Button size="sm" disabled={saving || !canAdd} onClick={add}>{t('information_alerts.add.submit')}</Button></div>
                </div>
              </section>

              <section className="space-y-2">
                <h3 className="text-sm font-semibold">{t('information_alerts.recent.title')}</h3>
                {!overview.alerts.length && <p className="text-sm text-muted-foreground">{t('information_alerts.recent.empty')}</p>}
                <ul className="divide-y divide-border rounded-lg border border-border">
                  {overview.alerts.map(alert => (
                    <li key={alert.id} className="flex flex-wrap items-center justify-between gap-2 p-3">
                      <div className="min-w-0">
                        <p className="text-sm break-words">{alert.title ?? '—'}</p>
                        <p className="text-xs text-muted-foreground">
                          {[t(`information_alerts.recent.reason.${alert.reason}`), t(`information_alerts.recent.priority.${alert.priority}`), t(`information_alerts.recent.status.${alert.status}`), formatDateTime(alert.sent_at ?? alert.created_at)].join(' · ')}
                        </p>
                      </div>
                      <Button variant="outline" size="sm" onClick={() => { onOpenChange(false); onOpenItem(alert.key) }}>{t('information_alerts.recent.open')}</Button>
                    </li>
                  ))}
                </ul>
                {overview.hidden_alerts > 0 && <p className="text-xs text-muted-foreground">{t('information_alerts.recent.hidden', { count: overview.hidden_alerts })}</p>}
              </section>

              <div className="flex justify-end border-t border-border pt-4">
                <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>{t('information_alerts.done')}</Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
      <ConfirmDialog open={!!cancelling} onOpenChange={next => { if (!next) setCancelling(null) }} title={t('information_alerts.rules.cancel_title')} description={t('information_alerts.rules.cancel_body')}
        confirmLabel={t('information_alerts.rules.cancel_confirm')} onConfirm={() => { const rule = cancelling; setCancelling(null); if (rule) save(() => informationCenterApi.cancelAlertRule(rule.id)) }} />
    </>
  )
}
