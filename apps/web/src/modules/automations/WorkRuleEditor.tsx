import { useState } from 'react'
import type { ScheduleSpec } from '@rainver/protocol'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { useAppTranslation } from '../../i18n'
import { scheduleRuleText } from '../../i18n/scheduleRuleText'

type Kind = 'calendar' | 'interval' | 'cron'
const selectCls = 'flex h-8 rounded-md border border-border bg-input px-2 text-sm'
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/

/**
 * Changes one item's time rule in the automation center, keeping what the stored rule means: an interval stays an
 * interval (its minutes are edited, its anchor and bounds kept), a calendar rule keeps its weekdays, month days, nth
 * weekdays, months and bounds (its times are edited), a cron rule its expressions, and every rule its own time zone.
 * Nothing is turned into a daily time unless the person picks that. A `once` rule is replaced only by a choice made here.
 * Where the server holds no readable rule for it (none set, or it could not be read), it says so and prefills nothing.
 * The server normalizes and refuses an invalid rule; this never decides what is allowed.
 */
export function WorkRuleEditor({ id, current, busy, onApply, onCancel }: {
  id: string; current: ScheduleSpec | null; busy: boolean; onApply: (rule: ScheduleSpec) => void; onCancel: () => void
}) {
  const { t } = useAppTranslation()
  const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  const initialKind: Kind = current?.kind === 'interval' || current?.kind === 'cron' ? current.kind : 'calendar'
  const [kind, setKind] = useState<Kind>(initialKind)
  // Only the stored rule fills the fields: without one nothing is prefilled (no 09:00, no hourly), so nothing replaces a
  // rule the person did not see; the zone shown is the rule's own, else the browser's, visibly.
  const [times, setTimes] = useState(current?.kind === 'calendar' ? current.times.join(', ') : '')
  const [minutes, setMinutes] = useState(current?.kind === 'interval' ? String(current.every_minutes) : '')
  const [expressions, setExpressions] = useState(current?.kind === 'cron' ? current.expressions.join('\n') : '')
  const [zone, setZone] = useState(current && 'timezone' in current && current.timezone ? current.timezone : browserZone)
  const [invalid, setInvalid] = useState(false)

  const build = (): ScheduleSpec | null => {
    const tz = zone.trim() || browserZone
    if (kind === 'interval') {
      const every = Number(minutes)
      if (!Number.isInteger(every) || every < 1) return null
      // The same interval rule: its anchor (phase) and bounds stay unless the kind changed.
      const kept = current?.kind === 'interval' ? { ...current } : { kind: 'interval' as const }
      return { ...kept, every_minutes: every, timezone: tz } as ScheduleSpec
    }
    if (kind === 'cron') {
      const list = expressions.split('\n').map(line => line.trim()).filter(Boolean)
      if (!list.length) return null
      const kept = current?.kind === 'cron' ? { ...current } : { kind: 'cron' as const }
      return { ...kept, expressions: list, timezone: tz } as ScheduleSpec
    }
    const list = times.split(/[,，\s]+/).map(time => time.trim()).filter(Boolean)
    if (!list.length || list.some(time => !HHMM.test(time))) return null
    // The same calendar rule: its day selector, months and bounds stay.
    const kept = current?.kind === 'calendar' ? { ...current } : { kind: 'calendar' as const }
    return { ...kept, times: list, timezone: tz } as ScheduleSpec
  }

  return (
    <form className="w-full space-y-2 rounded-md border border-border p-2" aria-label={t('work_center.rule.title')}
      onSubmit={(event) => { event.preventDefault(); const rule = build(); setInvalid(!rule); if (rule) onApply(rule) }}>
      {current ? <p className="text-xs text-muted-foreground">{t('work_center.rule.current', { rule: scheduleRuleText(current, t) })}</p>
        : <p role="status" className="text-xs text-muted-foreground" data-testid="work-rule-unknown">{t('work_center.rule.current_unknown')}</p>}
      <div className="flex flex-wrap items-end gap-2">
        <label className="space-y-1 text-xs text-muted-foreground">
          <span className="block">{t('work_center.rule.kind_label')}</span>
          <select className={selectCls} value={kind} onChange={(event) => setKind(event.target.value as Kind)}>
            <option value="calendar">{t('work_center.rule.kind.calendar')}</option>
            <option value="interval">{t('work_center.rule.kind.interval')}</option>
            <option value="cron">{t('work_center.rule.kind.cron')}</option>
          </select>
        </label>
        {kind === 'calendar' && <label className="space-y-1 text-xs text-muted-foreground" htmlFor={`${id}-times`}>
          <span className="block">{current?.kind === 'calendar' && (current.weekdays || current.month_days || current.nth_weekdays) ? t('work_center.rule.times_kept_days') : t('work_center.rule.times')}</span>
          <Input id={`${id}-times`} value={times} onChange={(event) => setTimes(event.target.value)} className="h-8 w-40" placeholder="08:15, 17:40" />
        </label>}
        {kind === 'interval' && <label className="space-y-1 text-xs text-muted-foreground" htmlFor={`${id}-minutes`}>
          <span className="block">{t('work_center.rule.every_minutes')}</span>
          <Input id={`${id}-minutes`} type="number" min={1} value={minutes} onChange={(event) => setMinutes(event.target.value)} className="h-8 w-28" />
        </label>}
        {kind === 'cron' && <label className="space-y-1 text-xs text-muted-foreground" htmlFor={`${id}-cron`}>
          <span className="block">{t('work_center.rule.cron')}</span>
          <textarea id={`${id}-cron`} value={expressions} onChange={(event) => setExpressions(event.target.value)} rows={2}
            className="w-56 rounded-md border border-border bg-input px-2 py-1 font-mono text-xs" />
        </label>}
        <label className="space-y-1 text-xs text-muted-foreground" htmlFor={`${id}-zone`}>
          <span className="block">{t('work_center.rule.zone')}</span>
          <Input id={`${id}-zone`} value={zone} onChange={(event) => setZone(event.target.value)} className="h-8 w-44" />
        </label>
      </div>
      {invalid && <p role="alert" className="text-xs text-destructive">{t('work_center.rule.invalid')}</p>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" type="submit" disabled={busy}>{t('work_center.reschedule_apply')}</Button>
        <Button size="sm" type="button" variant="ghost" onClick={onCancel}>{t('work_center.reschedule_cancel')}</Button>
      </div>
    </form>
  )
}
