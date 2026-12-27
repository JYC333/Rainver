import { useState, type ReactNode } from 'react'
import type { ConversationQuotaDisplayWindow } from '@rainver/protocol'
import { ChevronRight, RefreshCw } from 'lucide-react'
import { Button } from '../../components/ui/button'
import { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'
import { cn } from '../../lib/utils'
import { countdownParts, elapsedPercent, hostTiming } from '../usage/QuotaProgress'
import { readingFreshness } from './quotaDismissal'

type Window = ConversationQuotaDisplayWindow
type Translate = ReturnType<typeof useAppTranslation>['t']

/** A stroke twice the inner radius fills the sector all the way to its centre. */
export function UsageRing({ value, elapsed }: { value: number | null; elapsed?: number | null }) {
  const pct = Math.min(100, Math.max(0, value ?? 0))
  return <svg aria-hidden="true" viewBox="0 0 24 24" className={`size-6 shrink-0 -rotate-90 ${value === null ? 'text-muted-foreground' : pct >= 90 ? 'text-destructive' : pct >= 70 ? 'text-warning' : 'text-primary'}`}>
    <circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" strokeWidth="2.5" className="opacity-20"/>
    {value !== null && pct > 0 && <circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" strokeWidth="2.5"
      pathLength="100" strokeDasharray={`${pct} 100`} />}
    {elapsed != null && <g className="text-quota-time">
      <circle cx="12" cy="12" r="7" fill="currentColor" className="opacity-15" />
      <circle cx="12" cy="12" r="3.5" fill="none" stroke="currentColor" strokeWidth="7"
        pathLength="100" strokeDasharray={`${elapsed} 100`} />
    </g>}
  </svg>
}

export const windowExpired = (window: Window, now: number) => hostTiming(window, now)?.remaining === 0

/** A short or weekly window, and whose it is where it is not the whole account's: a model family, a model or a plan's part. */
function known(window: Window): { name?: string; kind: 'session' | 'week' } | null {
  if (window.id === 'session' || window.id === 'five_hour') return { kind: 'session' }
  if (window.id === 'week' || window.id === 'seven_day') return { kind: 'week' }
  const antigravity = /^(gemini|3p)-(5h|weekly)$/.exec(window.id)
  if (antigravity) return { name: antigravity[1] === 'gemini' ? 'Gemini' : 'Claude / GPT', kind: antigravity[2] === '5h' ? 'session' : 'week' }
  // Vendors' own limits come named: "Fable weekly", "Gemini 4 Argon · Weekly", "Video · 7d".
  const named = /^(.+?)(?: ·)? (weekly|session|5h|7d)$/i.exec(window.label)
  return named && { name: named[1], kind: /^(weekly|7d)$/i.test(named[2]!) ? 'week' : 'session' }
}

/** Vendor windows this product knows are named in the reader's language; any other keeps the vendor's name. */
export function usageWindowLabel(window: Window, t: Translate): string {
  if (window.id === 'cursor_billing_cycle') return t('subscription_usage.billing_cycle')
  if (window.id === 'cursor_own_models' || window.id === 'cursor_other_models') return t(`conversation_ui.usage.${window.group === 'native' ? 'native' : 'third_party'}`)
  const found = known(window)
  return found ? [found.name, t(`conversation_ui.usage.${found.kind}`)].filter(Boolean).join(' · ') : window.label
}

/** The line a window belongs to and its name there: "Gemini" + "Weekly". What Cursor reports for the account shares one line. */
function place(window: Window, t: Translate): { line: string; name?: string; item?: string } {
  if (window.id === 'cursor_billing_cycle') return { line: '', item: t('subscription_usage.billing_cycle') }
  if (window.id === 'cursor_own_models') return { line: '', item: t('conversation_ui.accounts.pool_native') }
  if (window.id === 'cursor_other_models') return { line: '', item: t('conversation_ui.accounts.pool_third_party') }
  const found = known(window)
  return found ? { line: found.name?.toLowerCase() ?? '', name: found.name, item: t(`conversation_ui.usage.${found.kind}_short`) } : { line: `window:${window.id}`, name: window.label }
}

/** Every window of one account, one line per allowance. Nothing is folded; exact times are in `UsageTimes`. */
export function UsageMeters({ windows, now }: { windows: Window[]; now: number }) {
  const { t } = useAppTranslation()
  const lines = new Map<string, { name?: string; items: Array<{ window: Window; label?: string }> }>()
  for (const window of windows) {
    const { line, name, item } = place(window, t)
    const held = lines.get(line)
    if (held) held.items.push({ window, label: item })
    else lines.set(line, { name, items: [{ window, label: item }] })
  }
  const stale = windows.filter(window => readingFreshness(window.checked_at, now) === 'stale')
  return <div className="space-y-1 text-xs">
    {[...lines].map(([key, { name, items }]) => <div key={key} className="flex items-start gap-3">
      {name && <span className="max-w-[40%] shrink-0 break-words leading-4.5 sm:min-w-20">{name}</span>}
      <div className="flex min-w-0 flex-1 flex-wrap gap-x-4 gap-y-1">{items.map(({ window, label }) => {
        const timing = hostTiming(window, now)
        const value = windowExpired(window, now) ? null : window.utilization
        const wait = timing?.remaining === 0 ? t('conversation_ui.usage.awaiting')
          : timing?.remaining ? countdownParts(timing.remaining).map(part => t(`conversation_ui.usage.left_${part.unit}`, { value: part.value })).join(' ') : null
        return <span key={window.id} className="inline-flex items-center gap-1 whitespace-nowrap [&>svg]:size-4.5">
          <UsageRing value={value} elapsed={timing?.elapsed} />
          {label && <span>{label}</span>}
          <span className={cn('font-medium tabular-nums', value !== null && value >= 90 && 'text-destructive')}>{value === null ? '—' : <>
            <span aria-hidden="true">{Math.round(value)}%</span><span className="sr-only">{t('conversation_ui.usage.used', { pct: Math.round(value) })}</span></>}</span>
          {timing?.elapsed != null && <span className="font-medium tabular-nums text-quota-time">{t('conversation_ui.usage.time_elapsed', { pct: elapsedPercent(timing.elapsed) })}</span>}
          {wait && <span className="tabular-nums text-muted-foreground">· {wait}</span>}
        </span>
      })}</div>
    </div>)}
    {stale.length > 0 && <p className="text-warning">
      {stale.length < windows.length && `${stale.map(window => usageWindowLabel(window, t)).join(', ')} · `}{t('conversation_ui.usage.stale')}</p>}
  </div>
}

/** When each window resets and when it was read; the reading time once where all share it. */
export function UsageTimes({ windows, now }: { windows: Window[]; now: number }) {
  const { t } = useAppTranslation()
  const read = (window: Window) => window.checked_at ? t('conversation_ui.usage.updated', { time: formatDateTime(window.checked_at) }) : t('conversation_ui.usage.unknown')
  const together = new Set(windows.map(read)).size === 1
  return <div className="space-y-1 text-xs text-muted-foreground">
    {windows.map(window => {
      const timing = hostTiming(window, now)
      const parts = [
        ...(timing?.remaining === 0 && window.utilization !== null ? [t('subscription_usage.previous_used', { percent: Math.round(window.utilization) })] : []),
        ...(timing ? [timing.remaining === 0 ? t('subscription_usage.reset_passed')
          : t('subscription_usage.resets', { time: typeof timing.reset === 'number' ? formatDateTime(timing.reset) : timing.reset })] : []),
        ...(together ? [] : [read(window)]),
      ]
      return parts.length > 0 && <p key={window.id} className="break-words"><span className="text-foreground">{usageWindowLabel(window, t)}</span> · {parts.join(' · ')}</p>
    })}
    {together && windows[0] && <p>{read(windows[0])}</p>}
  </div>
}

/** One account: its name, who uses it and refresh on one row, its allowances below, and exact times behind the name. */
export function AccountUsage({ name, users, windows, now, refresh, details, children }: {
  name: string; users?: ReactNode; windows: Window[]; now: number
  refresh?: ReactNode; /** Shown with the exact times. */ details?: ReactNode; /** Problems and results: always shown. */ children?: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const foldable = windows.length > 0 || Boolean(details)
  return <div className="space-y-1.5">
    <div className="flex items-start gap-2">
      <div className="flex min-h-7 min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
        {foldable ? <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
          className="inline-flex min-w-0 cursor-pointer items-center gap-1 rounded-sm text-left text-sm max-md:min-h-11">
          <ChevronRight aria-hidden="true" className={cn('size-3.5 shrink-0 text-muted-foreground', open && 'rotate-90')} /><span className="min-w-0 break-words">{name}</span></button>
          : <span className="min-w-0 break-words text-sm">{name}</span>}
        {users}
      </div>
      {refresh}
    </div>
    {windows.length > 0 && <UsageMeters windows={windows} now={now} />}
    {children}
    {open && <>{details}{windows.length > 0 && <UsageTimes windows={windows} now={now} />}</>}
  </div>
}

/** Reads one account again. */
export function RefreshButton({ label, account, busy, onClick }: { label: string; account: string; busy?: boolean; onClick: () => void }) {
  const { t } = useAppTranslation()
  const name = busy ? t('conversation_ui.usage.refreshing') : label
  return <Button type="button" size="icon-sm" variant="ghost" className="shrink-0 max-md:size-11" aria-label={name} aria-description={account} title={name} disabled={busy} onClick={onClick}>
    <RefreshCw aria-hidden="true" className={cn('size-3.5', busy && 'motion-safe:animate-spin')} /></Button>
}
