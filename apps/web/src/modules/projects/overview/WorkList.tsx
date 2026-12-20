import { Children, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, CircleCheck, CircleAlert, CircleHelp, Clock3, Compass, type LucideIcon } from 'lucide-react'
import { cn } from '../../../lib/utils'
import { useAppTranslation } from '../../../i18n'

/**
 * The one way a Project page lists work: a bordered list of divided rows, each
 * saying in words and an icon what its colour says. Shared by the general
 * overview and, through the plugin host port, by package overviews.
 *
 * urgent — late or blocked; decision — waits on a person's answer; schedule —
 * has a time; done — finished; neutral — anything else.
 */
export type WorkTone = 'urgent' | 'decision' | 'schedule' | 'done' | 'neutral'

const tones: Record<WorkTone, { bar: string; text: string; icon: LucideIcon }> = {
  urgent: { bar: 'before:bg-destructive bg-linear-to-r from-destructive/7 to-transparent to-60%', text: 'text-destructive', icon: CircleAlert },
  decision: { bar: 'before:bg-warning', text: 'text-warning', icon: CircleHelp },
  schedule: { bar: 'before:bg-info', text: 'text-info', icon: Clock3 },
  done: { bar: 'before:bg-success', text: 'text-success', icon: CircleCheck },
  neutral: { bar: 'before:bg-border', text: 'text-muted-foreground', icon: Compass },
}

/** A row’s action is finger-sized on a phone and compact beside a mouse. */
export const rowTouch = 'max-md:min-h-[44px]'

export function WorkSection({ title, count, action, children, testId, headingId }: {
  title: ReactNode
  count?: number
  action?: ReactNode
  children: ReactNode
  testId?: string
  headingId: string
}) {
  return <section aria-labelledby={headingId} data-testid={testId} className="space-y-2.5">
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
      <h2 id={headingId} className="flex items-baseline gap-2 text-lg font-semibold">{title}
        {count !== undefined && count > 0 && <span className="text-sm font-normal tabular-nums text-muted-foreground">{count}</span>}</h2>
      {action}
    </div>
    {children}
  </section>
}

/** With a `limit`, the first rows show and the rest come on request with their count; nothing is dropped. */
export function WorkList({ children, className, limit = Infinity }: { children: ReactNode; className?: string; limit?: number }) {
  const { t } = useAppTranslation()
  const [all, setAll] = useState(false)
  const rows = Children.toArray(children)
  const hidden = rows.length - limit
  return <ul className={cn('@container divide-y divide-border overflow-hidden rounded-lg border border-border bg-card', className)}>
    {all ? rows : rows.slice(0, limit)}
    {hidden > 0 && <li><button type="button" aria-expanded={all} onClick={() => setAll(value => !value)}
      className="flex w-full items-center justify-center gap-1.5 px-4 py-2.5 text-sm text-accent-foreground hover:bg-accent/50 max-md:min-h-[44px]">
      {t(all ? 'project_ui.overview.show_less' : 'project_ui.overview.show_more', { count: hidden })}
      <ChevronDown className={cn('size-4', all && 'rotate-180')} aria-hidden />
    </button></li>}
  </ul>
}

export function WorkRow({ tone = 'neutral', icon, status, title, basis, hint, actions, testId, quiet = false, stack = false }: {
  tone?: WorkTone
  icon?: LucideIcon
  /** The time or state in words; the colour only repeats it. */
  status?: ReactNode
  title: ReactNode
  /** Why it is here, in one line. */
  basis?: ReactNode
  /** What is still missing, or how to do it; never cut off with a long basis. */
  hint?: ReactNode
  actions?: ReactNode
  testId?: string
  /** A supporting row: no colour bar. */
  quiet?: boolean
  /** Several actions: they go under the text where the list is narrow. */
  stack?: boolean
}) {
  const look = tones[tone], Icon = icon ?? look.icon
  return <li data-testid={testId} data-tone={tone} className={cn('relative px-4 py-3', !quiet && `before:absolute before:inset-y-0 before:left-0 before:w-1 ${look.bar}`)}>
    {/* Beside the text while it leaves the text a readable column, else on a line of its own:
        a paused state or a refusal is wider than the one button it grew from. */}
    <div className={cn('flex gap-3 @lg:items-center @lg:gap-4', stack ? 'flex-col gap-2 @lg:flex-row' : 'flex-wrap items-center @lg:flex-nowrap')}>
      <div className={cn('min-w-0 flex-1 space-y-0.5', !stack && 'basis-44 @lg:basis-0')}>
        {status && <p className={cn('flex items-center gap-1.5 text-xs font-medium', look.text)}><Icon className="size-3.5 shrink-0" aria-hidden /><span className="min-w-0 break-words">{status}</span></p>}
        <div className="line-clamp-2 break-words text-sm font-medium">{title}</div>
        {basis && <p className="line-clamp-2 break-words text-xs text-muted-foreground">{basis}</p>}
        {hint && <p className="break-words text-xs text-muted-foreground">{hint}</p>}
      </div>
      {actions && <div className="flex max-w-full flex-wrap items-center gap-2 @lg:max-w-3/5 @lg:shrink-0 @lg:justify-end">{actions}</div>}
    </div>
  </li>
}

/** One dated line: the day, its time, what it is, and where it opens. The whole row is the link. */
export function ScheduleRow({ day, time, title, detail, icon: Icon = Clock3, link, testId }: {
  day: string
  /** Absent for a whole day. */
  time?: string | null
  title: string
  detail?: ReactNode
  icon?: LucideIcon
  link: (props: { className: string; children: ReactNode }) => ReactNode
  testId?: string
}) {
  return <li data-testid={testId} data-tone="schedule">{link({
    className: 'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-4 py-2.5 hover:bg-muted/60 @lg:grid-cols-[12rem_minmax(0,1fr)_auto] @2xl:grid-cols-[15rem_minmax(0,1fr)_auto]',
    children: <>
      {/* The time drops under its day rather than running over the title. */}
      <span className="col-span-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs @lg:col-span-1">
        <span className="whitespace-nowrap text-muted-foreground">{day}</span>
        <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-md bg-info/10 px-1.5 py-0.5 font-medium tabular-nums text-info"><Icon className="size-3" aria-hidden />{time}</span>
      </span>
      <span className="min-w-0 @xl:flex @xl:items-baseline @xl:gap-3">
        <span className={cn('line-clamp-2 break-words text-sm font-medium', detail && '@xl:max-w-3/4 @xl:shrink-0')}>{title}</span>
        {detail && <span className="line-clamp-2 break-words text-xs text-muted-foreground @xl:line-clamp-1">{detail}</span>}
      </span>
      <ChevronRight className="size-4 text-muted-foreground" aria-hidden />
    </>,
  })}</li>
}

/** A titled group that stays one line until opened. */
export function WorkDisclosure({ title, count, children, defaultOpen = false, testId }: {
  title: ReactNode
  count?: number
  children: ReactNode
  defaultOpen?: boolean
  testId?: string
}) {
  const [open, setOpen] = useState(defaultOpen)
  // Read on first opening, then kept: closing must not drop something half-typed inside.
  const [opened, setOpened] = useState(defaultOpen)
  return <div data-testid={testId} className="rounded-lg border border-border bg-card">
    <button type="button" aria-expanded={open} onClick={() => { setOpen(value => !value); setOpened(true) }} className="flex w-full items-center gap-2 rounded-lg px-4 py-3 text-left text-sm font-medium hover:bg-muted">
      <span className="min-w-0 flex-1 break-words">{title}</span>
      {count !== undefined && <span className="text-xs font-normal tabular-nums text-muted-foreground">{count}</span>}
      {open ? <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden /> : <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
    </button>
    {opened && <div hidden={!open} className="border-t border-border p-4">{children}</div>}
  </div>
}
