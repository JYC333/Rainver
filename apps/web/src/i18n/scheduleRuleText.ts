import type { ScheduleSpec } from '@rainver/protocol'
import { formatDateTime } from './format'

type Translate = (key: string, values?: Record<string, unknown>) => string

/**
 * Any stored time rule (`ScheduleSpec`, server `scheduler/scheduleSpec.ts`) in the reader's language: an interval, a once,
 * wall-clock times on every day, chosen weekdays, month days or nth weekdays (optionally in some months), or cron lists,
 * with the rule's own time zone. Rendered from the rule itself, never from the server's English description.
 */
export function scheduleRuleText(spec: ScheduleSpec, t: Translate): string {
  const sep = t('schedule_rule.list_separator')
  const zone = (rule: string, tz: string | undefined) => tz ? t('schedule_rule.zone', { rule, zone: tz }) : rule
  if (spec.kind === 'once') return zone(t('schedule_rule.once', { at: spec.at.includes('Z') || /[+-]\d\d:\d\d$/.test(spec.at) ? formatDateTime(spec.at) : spec.at.replace('T', ' ') }), spec.timezone)
  if (spec.kind === 'interval') {
    const n = spec.every_minutes
    const rule = n % 1440 === 0 ? t('schedule_rule.every_days', { count: n / 1440 }) : n % 60 === 0 ? t('schedule_rule.every_hours', { count: n / 60 }) : t('schedule_rule.every_minutes', { count: n })
    return spec.anchor_at ? t('schedule_rule.from', { rule, start: formatDateTime(spec.anchor_at) }) : rule
  }
  if (spec.kind === 'cron') return zone(t('schedule_rule.cron', { expressions: spec.expressions.join(' | ') }), spec.timezone)
  const times = spec.times.join(sep)
  let rule: string
  if (spec.weekdays) {
    const days = [...spec.weekdays].sort().join(',')
    const named = days === '1,2,3,4,5' ? t('schedule_rule.workdays') : days === '6,7' ? t('schedule_rule.weekend') : spec.weekdays.map((d) => t(`schedule_rule.weekday.${d}`)).join(sep)
    rule = t('schedule_rule.weekdays', { days: named, times })
  } else if (spec.month_days) {
    rule = t('schedule_rule.month_days', { days: spec.month_days.map((d) => d === -1 ? t('schedule_rule.last_day') : String(d)).join(sep), times })
  } else if (spec.nth_weekdays) {
    rule = t('schedule_rule.nth_weekdays', { days: spec.nth_weekdays.map((d) => `${t(`schedule_rule.nth.${d.nth}`)} ${t(`schedule_rule.weekday.${d.weekday}`)}`).join(sep), times })
  } else rule = t('schedule_rule.daily', { times })
  if (spec.months) rule = t('schedule_rule.in_months', { rule, months: spec.months.map((m) => t(`schedule_rule.month.${m}`)).join(sep) })
  return zone(rule, spec.timezone)
}
