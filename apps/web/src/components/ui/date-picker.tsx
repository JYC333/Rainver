import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react'
import { cn } from '../../lib/utils'
import { useAppTranslation } from '../../i18n'
import { Popover, PopoverContent, PopoverTrigger } from './popover'

interface DatePickerProps {
  value: string
  onChange: (value: string) => void
  ariaLabel?: string
  placeholder?: string
  min?: string
  max?: string
  disabled?: boolean
  className?: string
  triggerClassName?: string
  /**
   * Render the calendar in a body-level popover with collision handling, for
   * a trigger inside a clipping, scrolling list. Leave it off inside a modal
   * Dialog: the inline calendar stays within the Dialog's focus and pointer scope.
   */
  portal?: boolean
}

/** Monday-first short weekday names in the UI locale (2024-01-01 was a Monday). */
function weekdayNames(locale: string): string[] {
  const format = new Intl.DateTimeFormat(locale, { weekday: 'short' })
  return Array.from({ length: 7 }, (_, index) => format.format(new Date(2024, 0, 1 + index)))
}

// A picker value is a civil date. UTC markers keep even a day skipped by
// the browser's time zone available for formatting and keyboard navigation.
function toIsoDate(date: Date): string {
  return date.toISOString().slice(0, 10)
}

export function parseIsoDate(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
  const date = new Date(`${value}T00:00:00Z`)
  return Number.isNaN(date.getTime()) || toIsoDate(date) !== value ? null : date
}

function localToday(): Date {
  const now = new Date()
  const date = new Date(0)
  date.setUTCFullYear(now.getFullYear(), now.getMonth(), now.getDate())
  return date
}

function dayOfMonth(date: Date, day: number): Date {
  const result = new Date(date)
  result.setUTCDate(day)
  return result
}

function startOfMonth(date: Date, offset = 0): Date {
  const result = new Date(date)
  result.setUTCMonth(date.getUTCMonth() + offset, 1)
  return result
}

function formatDate(value: string, locale: string): string {
  const date = parseIsoDate(value)
  if (!date) return value
  return new Intl.DateTimeFormat(locale, {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(date)
}

function formatMonth(date: Date, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(date)
}

function isDateOutsideRange(value: string, min?: string, max?: string): boolean {
  return (min !== undefined && value < min) || (max !== undefined && value > max)
}

export function DatePicker({
  value,
  onChange,
  ariaLabel,
  placeholder,
  min,
  max,
  disabled = false,
  className,
  triggerClassName,
  portal = false,
}: DatePickerProps) {
  const { t, locale } = useAppTranslation()
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const dialogId = useId()
  const pendingFocus = useRef<string | null>(null)
  const [open, setOpen] = useState(false)
  const [dropUp, setDropUp] = useState(false)
  const [viewDate, setViewDate] = useState(() => startOfMonth(parseIsoDate(value) ?? localToday()))
  const isOpen = open && !disabled

  useEffect(() => {
    if (portal) return undefined
    function closeOnOutsideClick(event: MouseEvent) {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', closeOnOutsideClick)
    return () => document.removeEventListener('mousedown', closeOnOutsideClick)
  }, [portal])

  useLayoutEffect(() => {
    if (!isOpen || portal) return undefined
    function updatePlacement() {
      const rect = rootRef.current?.getBoundingClientRect()
      if (!rect) return
      setDropUp(rect.bottom + 320 > window.innerHeight && rect.top > 320)
    }
    updatePlacement()
    window.addEventListener('resize', updatePlacement)
    window.addEventListener('scroll', updatePlacement, true)
    return () => {
      window.removeEventListener('resize', updatePlacement)
      window.removeEventListener('scroll', updatePlacement, true)
    }
  }, [isOpen, portal])

  // Inline Escape closes only the calendar. A modal Dialog's Escape handler
  // listens on the document in the capture phase, so this window capture
  // listener runs first and keeps the Dialog open.
  useEffect(() => {
    if (!isOpen || portal) return undefined
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || !rootRef.current?.contains(event.target as Node)) return
      event.preventDefault()
      event.stopPropagation()
      closeAndRestoreFocus()
    }
    window.addEventListener('keydown', closeOnEscape, true)
    return () => window.removeEventListener('keydown', closeOnEscape, true)
  })

  const firstDay = (viewDate.getUTCDay() + 6) % 7
  const daysInMonth = dayOfMonth(startOfMonth(viewDate, 1), 0).getUTCDate()
  const days = Array.from({ length: firstDay + daysInMonth }, (_, index) => {
    if (index < firstDay) return null
    return dayOfMonth(viewDate, index - firstDay + 1)
  })
  const today = toIsoDate(localToday())

  function focusPendingDate() {
    if (!pendingFocus.current || !dialogRef.current) return
    const target = dialogRef.current.querySelector<HTMLButtonElement>(
      `[data-date="${pendingFocus.current}"]:enabled`,
    )
    const first = dialogRef.current.querySelector<HTMLButtonElement>('[data-date]:enabled')
    const focusTarget = target ?? first ?? dialogRef.current
    focusTarget.focus()
    pendingFocus.current = null
  }

  // Opening and keyboard moves across months re-render the calendar; focus follows the date.
  useLayoutEffect(() => {
    if (isOpen) focusPendingDate()
  }, [isOpen, viewDate])

  function closeAndRestoreFocus() {
    setOpen(false)
    triggerRef.current?.focus()
  }

  function openCalendar() {
    const preferred = value || today
    const initial = min && preferred < min ? min : max && preferred > max ? max : preferred
    const date = parseIsoDate(initial) ?? localToday()
    pendingFocus.current = toIsoDate(date)
    setViewDate(startOfMonth(date))
    setOpen(true)
  }

  function moveDateFocus(event: React.KeyboardEvent<HTMLButtonElement>, date: Date) {
    const offsets: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }
    const offset = offsets[event.key]
    if (offset === undefined) return
    event.preventDefault()
    const next = dayOfMonth(date, date.getUTCDate() + offset)
    const nextValue = toIsoDate(next)
    if (isDateOutsideRange(nextValue, min, max)) return
    pendingFocus.current = nextValue
    setViewDate(startOfMonth(next))
  }

  function changeMonth(offset: number) {
    setViewDate(current => startOfMonth(current, offset))
  }

  function selectDate(date: Date) {
    const nextValue = toIsoDate(date)
    if (isDateOutsideRange(nextValue, min, max)) return
    onChange(nextValue)
    closeAndRestoreFocus()
  }

  const buttonClassName = cn(
    'flex h-9 w-full items-center justify-between gap-2 rounded-md border border-border',
    'bg-input px-3 text-left text-sm text-foreground transition-colors',
    'hover:bg-accent focus:outline-none focus:ring-1 focus:ring-ring',
    'disabled:cursor-not-allowed disabled:opacity-60',
    triggerClassName,
  )
  const triggerContent = <>
    <span className={cn('truncate', !value && 'text-muted-foreground')}>{value ? formatDate(value, locale) : placeholder ?? t('core_ui.date_picker.placeholder')}</span>
    <CalendarDays className="size-3.5 shrink-0 text-muted-foreground" />
  </>
  const calendarLabel = ariaLabel ?? t('core_ui.date_picker.choose_date')
  const calendar = <>
    <div className="flex items-center justify-between gap-2">
      <button
        type="button"
        aria-label={t('core_ui.date_picker.previous_month')}
        onClick={() => changeMonth(-1)}
        className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
      >
        <ChevronLeft className="size-4" />
      </button>
      <span className="text-sm font-medium text-foreground">{formatMonth(viewDate, locale)}</span>
      <button
        type="button"
        aria-label={t('core_ui.date_picker.next_month')}
        onClick={() => changeMonth(1)}
        className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
      >
        <ChevronRight className="size-4" />
      </button>
    </div>

    <div className="mt-3 grid grid-cols-7 gap-1 text-center text-[11px] font-medium text-muted-foreground">
      {weekdayNames(locale).map(day => <span key={day}>{day}</span>)}
    </div>
    <div className="mt-1 grid grid-cols-7 gap-1">
      {days.map((date, index) => {
        if (!date) return <span key={`empty-${index}`} className="h-8" aria-hidden="true" />
        const dateValue = toIsoDate(date)
        const selected = dateValue === value
        const disabledDate = isDateOutsideRange(dateValue, min, max)
        return (
          <button
            key={dateValue}
            type="button"
            disabled={disabledDate}
            aria-label={new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeZone: 'UTC' }).format(date)}
            aria-pressed={selected}
            data-date={dateValue}
            onKeyDown={event => moveDateFocus(event, date)}
            onClick={() => selectDate(date)}
            className={cn(
              'h-8 rounded-md text-xs transition-colors focus:outline-none focus:ring-1 focus:ring-ring',
              selected
                ? 'bg-accent text-accent-foreground font-semibold'
                : dateValue === today
                  ? 'border border-accent-foreground/40 text-accent-foreground hover:bg-accent'
                  : 'text-foreground hover:bg-accent',
              disabledDate && 'cursor-not-allowed opacity-30 hover:bg-transparent',
            )}
          >
            {date.getUTCDate()}
          </button>
        )
      })}
    </div>

    <div className="mt-3 flex items-center justify-between border-t border-border pt-2">
      <button
        type="button"
        className="text-xs text-accent-foreground hover:underline focus:outline-none focus:ring-1 focus:ring-ring"
        onClick={() => selectDate(localToday())}
        disabled={isDateOutsideRange(today, min, max)}
      >
        {t('core_ui.date_picker.today')}
      </button>
      {value && (
        <button
          type="button"
          className="text-xs text-muted-foreground hover:text-foreground hover:underline focus:outline-none focus:ring-1 focus:ring-ring"
          onClick={() => { onChange(''); closeAndRestoreFocus() }}
        >
          {t('core_ui.date_picker.clear')}
        </button>
      )}
    </div>
  </>

  if (portal) {
    // A body-level popover with collision handling: a clipping list, narrow
    // column or short viewport cannot hide it; it scrolls when it must.
    return (
      <div className={className}>
        <Popover open={isOpen} onOpenChange={next => next ? openCalendar() : setOpen(false)}>
          <PopoverTrigger asChild>
            <button ref={triggerRef} type="button" disabled={disabled} aria-label={ariaLabel} aria-controls={isOpen ? dialogId : undefined} className={buttonClassName}>
              {triggerContent}
            </button>
          </PopoverTrigger>
          <PopoverContent
            ref={dialogRef}
            id={dialogId}
            tabIndex={-1}
            align="start"
            sideOffset={4}
            aria-label={calendarLabel}
            className="z-[1000] w-[min(19rem,calc(100vw-2rem))] rounded-lg"
            onOpenAutoFocus={event => { event.preventDefault(); focusPendingDate() }}
            onEscapeKeyDown={event => { event.preventDefault(); closeAndRestoreFocus() }}
            onCloseAutoFocus={event => event.preventDefault()}
          >
            {calendar}
          </PopoverContent>
        </Popover>
      </div>
    )
  }

  // Inline: the calendar stays in the trigger's DOM subtree, so a surrounding
  // modal Dialog keeps it inside its focus trap and pointer scope.
  return (
    <div
      ref={rootRef}
      className={cn('relative', className)}
      // Focus leaving the whole control (Tab to another field) closes the
      // calendar and leaves focus where the person moved it.
      onBlur={event => {
        const next = event.relatedTarget
        if (next instanceof Node && !event.currentTarget.contains(next)) setOpen(false)
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-controls={isOpen ? dialogId : undefined}
        onClick={() => isOpen ? closeAndRestoreFocus() : openCalendar()}
        className={buttonClassName}
      >
        {triggerContent}
      </button>

      {isOpen && (
        <div
          ref={dialogRef}
          id={dialogId}
          tabIndex={-1}
          role="dialog"
          aria-label={calendarLabel}
          // Calendar buttons have no default action; cancelling it stops a
          // surrounding <label> from forwarding the click to the trigger,
          // which would reopen the calendar after a selection.
          onClick={event => event.preventDefault()}
          className={cn(
            'absolute left-0 z-[1000] w-[min(19rem,calc(100vw-2rem))] rounded-lg border border-border bg-card p-3 shadow-md',
            dropUp ? 'bottom-full mb-1' : 'top-full mt-1',
          )}
        >
          {calendar}
        </div>
      )}
    </div>
  )
}
