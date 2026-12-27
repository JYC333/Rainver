import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useLocalClock, useLocalDay } from './useLocalDay'

const draws = vi.fn()
function Reader({ name }: { name: string }) {
  const day = useLocalDay(), clock = useLocalClock()
  draws(name)
  return <p data-testid={name}>{day} | {clock}</p>
}
const shown = (name = 'a') => screen.getByTestId(name).textContent

// Node re-reads TZ when process.env.TZ is assigned, which is what stubEnv does.
beforeEach(() => { vi.useFakeTimers(); vi.stubEnv('TZ', 'Asia/Shanghai'); vi.setSystemTime(new Date(2026, 11, 23, 23, 58, 30)); draws.mockClear() })
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllEnvs() })

it('tells every reader on the page about the new day at midnight, and nothing before it', () => {
  render(<><Reader name="a" /><Reader name="b" /></>)
  expect(shown()).toBe('2026-12-23 | 2026-12-23 Asia/Shanghai')
  expect(vi.getTimerCount()).toBe(1)
  act(() => { vi.advanceTimersByTime(89_000) })
  expect(draws).toHaveBeenCalledTimes(2)
  act(() => { vi.advanceTimersByTime(1_000) })
  expect(shown('a')).toBe('2026-12-24 | 2026-12-24 Asia/Shanghai')
  expect(shown('b')).toBe(shown('a'))
  cleanup()
  expect(vi.getTimerCount()).toBe(0)
})

it('notices that the reader changed time zone, on return to the page or within a minute of reading on', () => {
  render(<Reader name="a" />)
  vi.stubEnv('TZ', 'America/New_York')
  act(() => { window.dispatchEvent(new Event('focus')) })
  expect(shown()).toBe('2026-12-23 | 2026-12-23 America/New_York')
  vi.stubEnv('TZ', 'Asia/Tokyo')
  act(() => { vi.advanceTimersByTime(60_000) })
  expect(shown()).toBe('2026-12-24 | 2026-12-24 Asia/Tokyo')
})

it('starts from today when read again after nobody was looking', () => {
  render(<Reader name="a" />)
  cleanup()
  vi.setSystemTime(new Date(2026, 11, 26, 9))
  render(<Reader name="a" />)
  expect(shown()).toBe('2026-12-26 | 2026-12-26 Asia/Shanghai')
})
