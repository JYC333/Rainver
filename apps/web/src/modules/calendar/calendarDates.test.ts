// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { CalendarEvent } from '@rainver/protocol'
import { calendarEventInput, scheduleFields, scheduleFromFields } from './calendarDates'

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

  it('keeps untouched instants and their original zone even when inputs display minute precision', () => {
    const schedule = {
      kind: 'timed', starts_at: '2026-10-25T01:10:42.300Z', ends_at: '2026-10-25T01:10:58.678Z', time_zone: 'Europe/London',
    } as const
    const fields = scheduleFields(schedule)
    expect(fields.start).toBe(fields.end)
    expect(scheduleFromFields(false, fields.start, fields.end, schedule)).toEqual(schedule)
  })

  it('rejects inverted ranges and normalized wall times', () => {
    const original = { kind: 'all_day', start_date: '2026-03-28', end_date: '2026-03-29' } as const
    expect(scheduleFromFields(true, '2026-03-29', '2026-03-28', original)).toBeNull()
    expect(scheduleFromFields(false, '2026-02-30T10:00', '2026-03-03T10:00', original)).toBeNull()
    expect(scheduleFromFields(false, '2026-03-28T12:00', '2026-03-28T11:00', original)).toBeNull()
  })
})
