// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CalendarEvent } from '@rainver/protocol'
import { calendarEventInput, scheduleFields, scheduleFromFields, timedLastDay } from './calendarDates'

afterEach(() => vi.unstubAllEnvs())

describe('calendar event schedules', () => {
  it('displays an inclusive last day while writing an exclusive end across month boundaries', () => {
    const schedule = { kind: 'all_day', start_date: '2026-10-31', end_date: '2026-11-02' } as const
    const fields = scheduleFields(schedule)
    expect(fields).toEqual({ start: '2026-10-31', end: '2026-11-01' })
    expect(scheduleFromFields(true, fields.start, fields.end, schedule)).toEqual(schedule)
    const event: CalendarEvent = {
      id: 'event', title: 'Test', description: null, space_id: 'space', created_by_user_id: null,
      schedule, created_at: '2026-10-31T00:00:00.000Z', updated_at: '2026-10-31T00:00:00.000Z',
    }
    expect(calendarEventInput(event)).toMatchObject({ allDay: true, start: '2026-10-31', end: '2026-11-02' })
  })

  it.each([
    ['Europe/London', '2026-11-26T00:00:00Z', '2026-11-25'],
    ['America/Santiago', '2026-09-06T04:00:00Z', '2026-09-05'],
    ['America/Santiago', '2026-09-06T04:00:00.001Z', '2026-09-06'],
  ])('converts an exclusive end in %s at %s to the last occupied date', (zone, end, expected) => {
    vi.stubEnv('TZ', zone)
    const schedule = { kind: 'timed', starts_at: new Date(Date.parse(end) - 3_600_000).toISOString(),
      ends_at: end, time_zone: zone } as const
    expect(timedLastDay(scheduleFields(schedule).end, schedule)).toBe(expected)
  })

  it('keeps untouched instants and their original zone even when inputs display minute precision', () => {
    const schedule = {
      kind: 'timed', starts_at: '2026-10-25T01:10:42.300Z', ends_at: '2026-10-25T01:10:58.678Z', time_zone: 'Europe/London',
    } as const
    const fields = scheduleFields(schedule)
    expect(fields.start).toBe(fields.end)
    expect(scheduleFromFields(false, fields.start, fields.end, schedule)).toEqual(schedule)
  })

  it.each(['00', '01'])('edits either endpoint within the London fold at %s UTC', hour => {
    vi.stubEnv('TZ', 'Europe/London')
    const day = '2026-10-25'
    const schedule = {
      kind: 'timed', starts_at: `${day}T${hour}:10:42.300Z`, ends_at: `${day}T${hour}:40:58.678Z`, time_zone: 'Europe/London',
    } as const
    const { start, end } = scheduleFields(schedule)
    expect(scheduleFromFields(false, `${day}T01:20`, end, schedule))
      .toEqual({ ...schedule, starts_at: `${day}T${hour}:20:00.000Z` })
    expect(scheduleFromFields(false, start, `${day}T01:30`, schedule))
      .toEqual({ ...schedule, ends_at: `${day}T${hour}:30:00.000Z` })
    expect(scheduleFromFields(false, start, `${day}T01:05`, schedule)).toBeNull()
    expect(scheduleFromFields(false, '2026-03-29T01:15', end, schedule)).toBeNull()
  })

  it('orders endpoints independently across the two London occurrences', () => {
    vi.stubEnv('TZ', 'Europe/London')
    const schedule = {
      kind: 'timed', starts_at: '2026-10-25T00:40:00Z', ends_at: '2026-10-25T01:15:00Z', time_zone: 'Europe/London',
    } as const
    expect(scheduleFromFields(false, '2026-10-25T01:45', '2026-10-25T01:05', schedule))
      .toEqual({ ...schedule, starts_at: '2026-10-25T00:45:00.000Z', ends_at: '2026-10-25T01:05:00.000Z' })
  })

  it('rejects inverted ranges and normalized wall times', () => {
    const original = { kind: 'all_day', start_date: '2026-03-28', end_date: '2026-03-29' } as const
    expect(scheduleFromFields(true, '2026-03-29', '2026-03-28', original)).toBeNull()
    expect(scheduleFromFields(false, '2026-02-30T10:00', '2026-03-03T10:00', original)).toBeNull()
    expect(scheduleFromFields(false, '2026-03-28T12:00', '2026-03-28T11:00', original)).toBeNull()
  })
})
