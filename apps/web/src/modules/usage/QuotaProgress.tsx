import { useEffect, useRef, useState } from 'react'
import { useAppTranslation } from '../../i18n'
import { formatDateTime, formatNumber } from '../../i18n/format'

const minute = 60_000
const hour = 60 * minute
const day = 24 * hour

/** One local clock per surface. Returning to a suspended PWA never triggers a vendor probe. */
export function useQuotaClock() {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const update = () => { if (!document.hidden) setNow(Date.now()) }
    const timer = window.setInterval(update, minute)
    document.addEventListener('visibilitychange', update)
    window.addEventListener('pageshow', update)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', update)
      window.removeEventListener('pageshow', update)
    }
  }, [])
  return now
}

// Host quotaWindows uses stable ids. API plan collectors also emit normalized 5h/7d
// labels for indexed limits. A billing end alone cannot establish the cycle length.
function duration(id: string, planLabel?: string) {
  if (planLabel !== undefined) {
    if (/(?:^| · )5h$/.test(planLabel)) return 5 * hour
    if (/(?:^| · )7d$/.test(planLabel)) return 7 * day
    return null
  }
  if (['session', 'five_hour', 'gemini-5h', '3p-5h'].includes(id)) return 5 * hour
  if (['week', 'seven_day', 'gemini-weekly', 'gemini-argon-wtu-weekly', '3p-weekly'].includes(id)
    || id.startsWith('seven_day_')) return 7 * day
  return null
}

type HostWindow = { id: string; resets: string | null; starts_at?: string }

export function hostTiming(window: HostWindow, now: number) {
  return quotaTiming(window.id, window.resets, now, undefined, window.starts_at)
}

// Give the server's minute pass time to publish. A single cached read covers
// simultaneous resets and cannot launch a vendor probe or loop on stale data.
export function useResetCacheRead(windows: HostWindow[], now: number, read: () => void) {
  const checked = useRef(now)
  useEffect(() => {
    if (document.hidden || now <= checked.current) return
    const since = checked.current
    checked.current = now
    if (windows.some(window => {
      const end = hostTiming(window, now)?.reset
      return typeof end === 'number' && end + 75_000 > since && end + 75_000 <= now
    })) read()
  }, [windows, now, read])
}

export function quotaTiming(id: string, resets: string | null | undefined, now: number, planLabel?: string, startsAt?: string) {
  const raw = resets?.trim().replace(/^Resets\s+/i, '')
  if (!raw) return null
  // Vendor-local clocks or relative text have no reliable instant in the browser.
  const end = /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/i.test(raw) ? Date.parse(raw) : NaN
  if (!Number.isFinite(end)) return { reset: raw, remaining: null, elapsed: null }
  const remaining = Math.max(0, end - now)
  const length = id === 'cursor_billing_cycle' && startsAt && startsAt.endsWith('Z')
    ? end - Date.parse(startsAt) : duration(id, planLabel)
  const elapsed = length && remaining > 0 && remaining <= length ? 100 * (length - remaining) / length : null
  return { reset: end, remaining, elapsed }
}

type Timing = ReturnType<typeof quotaTiming>

/** The two largest units of a wait, without the empty ones. */
export function countdownParts(ms: number): Array<{ value: number; unit: 'day' | 'hour' | 'minute' }> {
  const minutes = Math.ceil(ms / minute)
  const hours = Math.floor(minutes / 60)
  const parts = hours >= 24
    ? [{ value: Math.floor(hours / 24), unit: 'day' as const }, { value: hours % 24, unit: 'hour' as const }]
    : [{ value: hours, unit: 'hour' as const }, { value: minutes % 60, unit: 'minute' as const }]
  return parts.filter(part => part.value)
}

function countdown(ms: number) {
  return countdownParts(ms).map(({ value, unit }) => formatNumber(value, { style: 'unit', unit, unitDisplay: 'narrow' })).join(' ')
}

/** Never 100 % before the window has ended. */
export const elapsedPercent = (elapsed: number) => Math.min(99, Math.round(elapsed))

export function timeSummary(timing: Timing, t: ReturnType<typeof useAppTranslation>['t']) {
  if (!timing || timing.remaining === null) return ''
  if (!timing.remaining) return t('subscription_usage.reset_passed')
  const left = t('subscription_usage.time_left', { time: countdown(timing.remaining) })
  return timing.elapsed === null ? left
    : t('subscription_usage.elapsed', { percent: elapsedPercent(timing.elapsed) }) + ' · ' + left
}

export function QuotaReset({ timing }: { timing: Timing }) {
  const { t } = useAppTranslation()
  if (!timing) return null
  const summary = timeSummary(timing, t)
  return <div className="break-words text-xs text-muted-foreground">
    {summary && <p className={timing.elapsed !== null ? 'text-balance font-medium text-quota-time' : undefined}>{summary}</p>}
    {timing.remaining !== 0 && <p>{t('subscription_usage.resets', { time: typeof timing.reset === 'number' ? formatDateTime(timing.reset) : timing.reset })}</p>}
  </div>
}

export function QuotaProgress({ label, used, timing }: { label: string; used: number | null; timing: Timing }) {
  const elapsed = timing?.elapsed
  return <>
    {used !== null && <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100}
      aria-valuenow={Math.min(100, used)} className="relative h-2 rounded-full bg-muted">
      <div className={`h-full rounded-full ${used >= 100 ? 'bg-destructive' : 'bg-primary'}`} style={{ width: `${Math.min(100, used)}%` }} />
      {elapsed != null && <span aria-hidden="true" className="absolute -inset-y-1 w-[3px] -translate-x-1/2 rounded-full bg-quota-time ring-1 ring-card"
        style={{ left: `${elapsed}%` }} />}
    </div>}
    <QuotaReset timing={timing} />
  </>
}
