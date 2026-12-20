import { expect, it } from 'vitest'
import { hostTiming, quotaTiming } from '../QuotaProgress'

const now = Date.parse('2026-12-19T12:00:00Z')

it('measures fixed windows from their own reset even across a time zone offset', () => {
  for (const id of ['session', 'five_hour', 'gemini-5h', '3p-5h']) {
    expect(quotaTiming(id, 'Resets 2026-12-19T17:00:00+01:00', now)?.elapsed).toBe(20)
  }
  for (const id of ['week', 'seven_day_sonnet', 'gemini-weekly', 'gemini-argon-wtu-weekly', '3p-weekly']) {
    expect(quotaTiming(id, '2026-12-23T00:00:00Z', now)?.elapsed).toBe(50)
  }
  expect(quotaTiming('limit-1', '2026-12-23T00:00:00Z', now, 'Model · 7d')?.elapsed).toBe(50)
  expect(quotaTiming('limit-2', '2026-12-19T17:00:00Z', now, '5h')?.elapsed).toBe(0)
})

it('only counts down to reliable instants and never invents a duration or rolls a window forward', () => {
  expect(quotaTiming('week', null, now)).toBeNull()
  for (const reset of ['Friday evening', '2026-12-19T14:00:00']) {
    expect(quotaTiming('week', reset, now)).toEqual({ reset, elapsed: null, remaining: null })
  }
  const tomorrow = '2026-12-20T12:00:00Z'
  for (const id of ['cursor_billing_cycle', 'session', 'unknown']) {
    expect(quotaTiming(id, tomorrow, now)).toMatchObject({ elapsed: null, remaining: 86_400_000 })
  }
  expect(quotaTiming('limit-1', tomorrow, now, 'Monthly')?.elapsed).toBeNull()
  expect(quotaTiming('week', '2026-12-18T12:00:00Z', now)).toMatchObject({ elapsed: null, remaining: 0 })
})

it('compares actual Cursor boundaries, without assuming the length of a month', () => {
  const window = { id: 'cursor_billing_cycle', starts_at: '2026-12-12T12:00:00Z', resets: 'Resets 2027-01-09T12:00:00Z' }
  expect(hostTiming(window, now)?.elapsed).toBe(25)
  for (const starts_at of [undefined, 'invalid', '2026-12-20T12:00:00Z', '2027-01-09T12:00:00Z']) {
    expect(hostTiming({ ...window, starts_at }, now)).toMatchObject({ remaining: 21 * 86_400_000, elapsed: null })
  }
})
