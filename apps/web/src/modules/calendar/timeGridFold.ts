import type { EventInput } from '@fullcalendar/core'
import type { CalendarEvent } from '@rainver/protocol'
import { formatDateParts } from '../../i18n/format'
import { calendarEventInput, localDay } from './calendarDates'

type Fold = { at: number; width: number }

// The visible TimeGrid range is at most one week. Include the neighbouring
// hours so a repeated midnight at either edge is handled on both dates.
export function visibleFold(startDay: string, endDay: string): Fold | null {
  let lo = +new Date(startDay + 'T00:00') - 86_400_000
  let hi = +new Date(endDay + 'T00:00') + 86_400_000
  const offset = new Date(lo).getTimezoneOffset()
  const width = (new Date(hi).getTimezoneOffset() - offset) * 60_000
  if (width <= 0) return null
  while (hi - lo > 1) {
    const mid = lo + Math.floor((hi - lo) / 2)
    if (new Date(mid).getTimezoneOffset() === offset) lo = mid
    else hi = mid
  }
  return { at: hi, width }
}

function clock(instant: number, includeDate: boolean) {
  return formatDateParts(instant, {
    ...(includeDate && { month: 'short', day: 'numeric' }),
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'shortOffset',
  })
}

export function timeGridInputs(event: CalendarEvent, fold: Fold | null): EventInput[] {
  const input = calendarEventInput(event)
  if (!fold || event.schedule.kind !== 'timed') return [input]
  const start = Date.parse(event.schedule.starts_at)
  const end = Date.parse(event.schedule.ends_at)
  if (end < fold.at - fold.width || start >= fold.at + fold.width) return [input]

  const includeDate = localDay(new Date(start)) !== localDay(new Date(end))
  const from = clock(start, includeDate)
  const to = clock(end, includeDate)
  const range = from + ' – ' + to
  function part(label: string, endpoint?: 'start' | 'end'): EventInput {
    return { ...input, extendedProps: { sourceId: event.id, foldLabel: label, foldRange: range, endpoint } }
  }
  if (start >= fold.at || end < fold.at) return [part(range)]

  // FullCalendar lays out local wall-clock markers on a 24-hour axis.
  // Close the first piece at the old clock's boundary using a floating
  // wall time. The second piece starts at the new clock's actual reading.
  const oldOffset = new Date(fold.at - 1).getTimezoneOffset()
  const wallEnd = new Date(fold.at - oldOffset * 60_000).toISOString().slice(0, -1)
  if (end === fold.at) return [{ ...part(range), end: wallEnd }]
  return [
    { ...part(from, 'start'), end: wallEnd },
    { ...part(to, 'end'), id: event.id + '/after-fold', start: new Date(fold.at) },
  ]
}
