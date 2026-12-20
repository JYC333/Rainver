import { formatTime } from '../../../i18n/format'

type Translate = (key: string, options?: Record<string, unknown>) => string
const noon = (day: string) => new Date(`${day}T12:00:00`)
export const dayDistance = (day: string, today: string) => Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000)

/** "Today", "Tomorrow", else "Wed, Dec 16". */
export function dayLabel(t: Translate, locale: string, day: string, today: string): string {
  const distance = dayDistance(day, today)
  if (distance === 0) return t('project_ui.overview.today')
  if (distance === 1) return t('project_ui.overview.tomorrow')
  return new Intl.DateTimeFormat(locale, { weekday: 'short', month: 'short', day: 'numeric' }).format(noon(day))
}

export function localDay(value: string): string {
  const date = new Date(value)
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-')
}

/** "Today · 5:30 PM"; a whole day has no clock time. */
export function moment(t: Translate, locale: string, day: string, instant: string | null, today: string): string {
  const label = dayLabel(t, locale, day, today)
  return instant ? `${label} · ${formatTime(instant)}` : label
}
