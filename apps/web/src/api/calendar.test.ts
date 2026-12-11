import { expect, it, vi } from 'vitest'
import { calendarApi } from './calendar'
import { get } from './transport'

vi.mock(import('./transport'), async original => ({ ...await original(), get: vi.fn() }))

it.each([true, false])('follows the continuation returned by the server (cursor support %s)', async supportsCursor => {
  const first = { items: [{ id: 'first' }], next_offset: supportsCursor ? null : 200 }
  vi.mocked(get).mockClear().mockResolvedValueOnce(supportsCursor ? { ...first, next_cursor: 'after-first' } : first)
    .mockResolvedValueOnce({ items: [{ id: 'last' }], next_offset: null })
  const range = { start_date: '2026-10-25', end_date: '2026-10-26', time_zone: 'Europe/London' }
  const items = await calendarApi.list('synthetic', range, new AbortController().signal)
  expect(items.map(event => event.id)).toEqual(['first', 'last'])
  const pages = vi.mocked(get).mock.calls.map(([path]) => new URL(path, 'https://fixture.invalid').searchParams)
  expect(pages[0]?.get('cursor')).toBe('')
  expect(pages[1]?.get('cursor')).toBe(supportsCursor ? 'after-first' : null)
  expect(pages[1]?.get('offset')).toBe(supportsCursor ? null : '200')
})
