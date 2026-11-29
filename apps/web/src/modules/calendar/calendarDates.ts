import type { CalendarEvent } from '@rainver/protocol'
import type { EventInput } from '@fullcalendar/core'

type Schedule = CalendarEvent['schedule']
const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone

export function addCalendarDays(day: string, amount: number) {
  const date = new Date(`${day}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + amount)
  return date.toISOString().slice(0, 10)
}

export function localDateTime(date: Date) {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${String(date.getFullYear()).padStart(4, '0')}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function localDay(date: Date) {
  return localDateTime(date).slice(0, 10)
}

export function newSchedule(date: Date, allDay: boolean): Schedule {
  const day = localDay(date)
  return allDay
    ? { kind: 'all_day', start_date: day, end_date: addCalendarDays(day, 1) }
    : { kind: 'timed', starts_at: date.toISOString(), ends_at: new Date(+date + 3_600_000).toISOString(), time_zone: browserZone() }
}

export function defaultEventTime(day: string) {
  return new Date(`${day}T09:00:00`)
}

export function scheduleFields(schedule: Schedule) {
  if (schedule.kind === 'all_day') {
    return { start: schedule.start_date, end: addCalendarDays(schedule.end_date, -1) }
  }
  return {
    start: localDateTime(new Date(schedule.starts_at)),
    end: localDateTime(new Date(schedule.ends_at)),
  }
}

function readLocalInstant(value: string, original?: string) {
  // Preserve seconds and the exact fold occurrence for an untouched field.
  if (original && localDateTime(new Date(original)) === value) return original
  const date = new Date(value)
  // A nonexistent wall time (during a DST gap) normalizes to a different value.
  return Number.isFinite(+date) && localDateTime(date) === value ? date.toISOString() : null
}

export function timedLastDay(start: string, end: string, original: Schedule) {
  const endDay = end.slice(0, 10)
  if (endDay <= start.slice(0, 10) || !end.endsWith('T00:00')) return endDay
  const instant = readLocalInstant(end, original.kind === 'timed' ? original.ends_at : undefined)
  if (!instant) return endDay
  // Subtract from the actual instant to handle repeated midnight and untouched seconds.
  return localDay(new Date(Date.parse(instant) - 1))
}

export function scheduleFromFields(allDay: boolean, start: string, end: string, original: Schedule): Schedule | null {
  if (allDay) {
    if (!start || !end || start > end) return null
    return { kind: 'all_day', start_date: start, end_date: addCalendarDays(end, 1) }
  }
  const previous = original.kind === 'timed' ? original : undefined
  const starts_at = readLocalInstant(start, previous?.starts_at)
  const ends_at = readLocalInstant(end, previous?.ends_at)
  if (!starts_at || !ends_at || Date.parse(starts_at) >= Date.parse(ends_at)) return null
  return { kind: 'timed', starts_at, ends_at, time_zone: previous?.time_zone ?? browserZone() }
}

export function calendarEventInput(event: CalendarEvent): EventInput {
  return {
    id: event.id, title: event.title,
    ...(event.schedule.kind === 'all_day'
      ? { allDay: true, start: event.schedule.start_date, end: event.schedule.end_date }
      : { allDay: false, start: event.schedule.starts_at, end: event.schedule.ends_at }),
  }
}
