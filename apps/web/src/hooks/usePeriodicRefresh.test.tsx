import { act, renderHook } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { usePeriodicRefresh } from './usePeriodicRefresh'

it('retries a hung refresh and keeps waiting for its replacement when the old read finishes', async () => {
  vi.useFakeTimers()
  let finishOld!: () => void
  let finishNew!: () => void
  const refresh = vi.fn()
    .mockReturnValueOnce(new Promise<void>(resolve => { finishOld = resolve }))
    .mockReturnValueOnce(new Promise<void>(resolve => { finishNew = resolve }))
    .mockResolvedValue(undefined)
  const { unmount } = renderHook(() => usePeriodicRefresh(refresh, 1_000))
  try {
    await act(() => vi.advanceTimersByTimeAsync(3_000))
    expect(refresh).toHaveBeenCalledTimes(1)
    await act(() => vi.advanceTimersByTimeAsync(1_000))
    expect(refresh).toHaveBeenCalledTimes(2)
    await act(async () => finishOld())
    await act(() => vi.advanceTimersByTimeAsync(1_000))
    expect(refresh).toHaveBeenCalledTimes(2)
    await act(async () => finishNew())
    await act(() => vi.advanceTimersByTimeAsync(1_000))
    expect(refresh).toHaveBeenCalledTimes(3)
  } finally {
    unmount()
    vi.useRealTimers()
  }
})

it('aborts expired reads and cancels the remaining read on unmount', async () => {
  vi.useFakeTimers()
  const refresh = vi.fn((_signal: AbortSignal) => new Promise<void>(() => {}))
  const { unmount } = renderHook(() => usePeriodicRefresh(refresh, 1_000))
  try {
    await act(() => vi.advanceTimersByTimeAsync(7_000))
    const signals = refresh.mock.calls.map(([signal]) => signal)
    expect(signals.map(signal => signal.aborted)).toEqual([true, false, false])
    unmount()
    expect(signals.every(signal => signal.aborted)).toBe(true)
  } finally {
    unmount()
    vi.useRealTimers()
  }
})
