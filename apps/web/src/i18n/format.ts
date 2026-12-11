import i18n from './index'

/**
 * Locale-aware formatting for UI text. Every helper reads the current UI
 * locale from the one i18n instance, so it works in components, plain
 * utilities and async callbacks alike; nothing here keeps its own locale.
 *
 * A business day (a digest's day, a capture's day) is decided by its stored
 * time zone, never by the UI locale: pass `timeZone` where the value belongs
 * to one. Changing the locale changes only how the value is written.
 */

export type DateInput = string | number | Date | null | undefined

function currentLocale(): string {
  return i18n.resolvedLanguage ?? i18n.language ?? 'en'
}

function toDate(value: DateInput): Date | null {
  if (value === null || value === undefined || value === '') return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

/** A date and time, e.g. "Oct 14, 2026, 3:05 PM" / "2026年10月14日 15:05". Empty input gives `fallback`. */
export function formatDateTime(value: DateInput, options: { timeZone?: string; fallback?: string; timeStyle?: 'short' | 'medium' } = {}): string {
  const date = toDate(value)
  if (!date) return options.fallback ?? '—'
  return new Intl.DateTimeFormat(currentLocale(), {
    dateStyle: 'medium',
    timeStyle: options.timeStyle ?? 'short',
    ...(options.timeZone ? { timeZone: options.timeZone } : {}),
  }).format(date)
}

/** A calendar date, e.g. "Oct 14, 2026". */
export function formatDate(value: DateInput, options: { timeZone?: string; fallback?: string } = {}): string {
  const date = toDate(value)
  if (!date) return options.fallback ?? '—'
  return new Intl.DateTimeFormat(currentLocale(), {
    dateStyle: 'medium',
    ...(options.timeZone ? { timeZone: options.timeZone } : {}),
  }).format(date)
}

/** A time of day, e.g. "3:05 PM" / "15:05". */
export function formatTime(value: DateInput, options: { timeZone?: string; fallback?: string } = {}): string {
  const date = toDate(value)
  if (!date) return options.fallback ?? '—'
  return new Intl.DateTimeFormat(currentLocale(), {
    timeStyle: 'short',
    ...(options.timeZone ? { timeZone: options.timeZone } : {}),
  }).format(date)
}

/** Keep the clock time and add calendar context for older transcript messages. */
export function formatConversationTimestamp(value: DateInput, now = new Date()): string {
  const date = toDate(value)
  if (!date) return '—'
  // Compare local calendar days rather than elapsed hours across midnight or DST.
  const calendarDay = (at: Date) => Date.UTC(at.getFullYear(), at.getMonth(), at.getDate())
  const daysAgo = (calendarDay(now) - calendarDay(date)) / 86_400_000
  if (daysAgo < 0 || daysAgo >= 365) return formatDateTime(date)
  const time = formatTime(date)
  if (daysAgo === 0) return time
  const relative = new Intl.RelativeTimeFormat(currentLocale(), { numeric: daysAgo === 1 ? 'auto' : 'always' })
  const dayLabel = daysAgo < 7 ? relative.format(-daysAgo, 'day')
    : daysAgo < 30 ? relative.format(-Math.floor(daysAgo / 7), 'week')
    : relative.format(-Math.floor(daysAgo / 30), 'month')
  return `${dayLabel} · ${time}`
}

/** A moment written with explicit parts, e.g. `{ month: 'short', day: 'numeric' }`. */
export function formatDateParts(value: DateInput, options: Intl.DateTimeFormatOptions, fallback = '—'): string {
  const date = toDate(value)
  if (!date) return fallback
  return new Intl.DateTimeFormat(currentLocale(), options).format(date)
}

/**
 * A stored calendar day ("2026-10-14"), written in the UI locale. The day is
 * formatted as itself, so neither the locale nor the browser's time zone can
 * move it to a neighbouring day.
 */
export function formatCalendarDay(
  day: string,
  options: Intl.DateTimeFormatOptions = { weekday: 'short', month: 'short', day: 'numeric' },
): string {
  const date = toDate(`${day}T00:00:00Z`)
  if (!date) return day
  return new Intl.DateTimeFormat(currentLocale(), { ...options, timeZone: 'UTC' }).format(date)
}

/** A number with the locale's grouping, e.g. "12,345". */
export function formatNumber(value: number, options: Intl.NumberFormatOptions = {}): string {
  return new Intl.NumberFormat(currentLocale(), options).format(value)
}

const RELATIVE_UNITS: Array<[Intl.RelativeTimeFormatUnit, number]> = [
  ['year', 365 * 24 * 60 * 60],
  ['month', 30 * 24 * 60 * 60],
  ['week', 7 * 24 * 60 * 60],
  ['day', 24 * 60 * 60],
  ['hour', 60 * 60],
  ['minute', 60],
  ['second', 1],
]

/** How long ago (or until) a moment is, e.g. "3 minutes ago" / "3分钟前". */
export function formatRelativeTime(value: DateInput, now: Date = new Date(), fallback = '—'): string {
  const date = toDate(value)
  if (!date) return fallback
  const seconds = (date.getTime() - now.getTime()) / 1000
  const magnitude = Math.abs(seconds)
  const direction = Math.sign(seconds)
  const formatter = new Intl.RelativeTimeFormat(currentLocale(), { numeric: 'auto' })
  let largerUnit: (typeof RELATIVE_UNITS)[number] | undefined
  for (const [unit, size] of RELATIVE_UNITS) {
    if (magnitude >= size || unit === 'second') {
      const rounded = Math.round(magnitude / size)
      if (largerUnit && rounded * size >= largerUnit[1]) {
        return formatter.format(direction, largerUnit[0])
      }
      return formatter.format(direction * rounded, unit)
    }
    largerUnit = [unit, size]
  }
  return formatter.format(0, 'second')
}

/** A byte size in the locale's number format, e.g. "1.5 MB". */
export function formatBytes(bytes: number): string {
  const units = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte'] as const
  let value = bytes
  let unit = 0
  const precision = (unit: number) => unit === 0 ? 0 : 1
  while (unit < units.length - 1) {
    const scale = 10 ** precision(unit)
    const reachesNextUnit = Math.round(Math.abs(value) * scale) >= 1024 * scale
    if (!reachesNextUnit) break
    value /= 1024
    unit += 1
  }
  return new Intl.NumberFormat(currentLocale(), {
    style: 'unit',
    unit: units[unit],
    unitDisplay: unit === 0 ? 'narrow' : 'short',
    maximumFractionDigits: precision(unit),
  }).format(value)
}
