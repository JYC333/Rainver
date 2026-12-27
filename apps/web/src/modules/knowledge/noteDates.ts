import { formatDateParts, formatTime } from '../../i18n/format'

const day = (at: Date) => Date.UTC(at.getFullYear(), at.getMonth(), at.getDate()) / 86_400_000

/** Local days from the time to now: 0 is today. Undefined where there is no time. */
export function daysSince(value: string, now = new Date()): number | undefined {
  const at = new Date(value)
  return Number.isFinite(at.getTime()) && at.getTime() > 0 ? day(now) - day(at) : undefined
}

/** As short as a list needs: the clock today, then "yesterday", the day, and with another year that year. */
export function noteDate(value: string, yesterday: string, now = new Date()): string {
  const days = daysSince(value, now)
  if (days === undefined) return ''
  if (days <= 0) return formatTime(value)
  if (days === 1) return yesterday
  const sameYear = new Date(value).getFullYear() === now.getFullYear()
  return formatDateParts(value, { month: 'short', day: 'numeric', ...(!sameYear && { year: 'numeric' }) })
}
