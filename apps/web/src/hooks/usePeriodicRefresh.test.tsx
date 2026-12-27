import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

it('reads once for a return to the tab, whatever a read from before it was hidden still waits for, and piles nothing up', async () => {
  vi.useFakeTimers()
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  const turn = (state: 'visible' | 'hidden') => act(async () => { visibility.mockReturnValue(state); document.dispatchEvent(new Event('visibilitychange')) })
  const refresh = vi.fn((_signal: AbortSignal) => new Promise<void>(() => {}))
  const out = () => refresh.mock.calls.filter(([signal]) => !signal.aborted).length
  const { unmount } = renderHook(() => usePeriodicRefresh(refresh, 1_000))
  try {
    await act(() => vi.advanceTimersByTimeAsync(1_000))
    expect(refresh).toHaveBeenCalledTimes(1)
    await turn('hidden')
    await act(() => vi.advanceTimersByTimeAsync(10_000))
    expect(refresh).toHaveBeenCalledTimes(1)
    await turn('visible')
    expect(refresh).toHaveBeenCalledTimes(2)
    expect(refresh.mock.calls[0]![0].aborted).toBe(true)
    expect(out()).toBe(1)
    // The one of the return is waited for like any other.
    await act(() => vi.advanceTimersByTimeAsync(2_000))
    expect(refresh).toHaveBeenCalledTimes(2)
    for (let index = 0; index < 5; index++) { await turn('hidden'); await turn('visible'); expect(out()).toBe(1) }
    expect(refresh).toHaveBeenCalledTimes(7)
  } finally {
    unmount()
    expect(out()).toBe(0)
    visibility.mockRestore()
    vi.useRealTimers()
  }
})

describe('a round and what ends it', () => {
  let visibility: { mockReturnValue: (state: DocumentVisibilityState) => unknown; mockRestore: () => void }
  const turn = (...states: DocumentVisibilityState[]) => act(async () => {
    for (const state of states) { visibility.mockReturnValue(state); document.dispatchEvent(new Event('visibilitychange')) }
  })
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
  const hanging = () => vi.fn((_signal: AbortSignal, _resumes: boolean) => new Promise<void>(() => {}))
  beforeEach(() => { vi.useFakeTimers(); visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible') })
  afterEach(() => { cleanup(); visibility.mockRestore(); vi.useRealTimers() })

  it('goes on when the pace changes, which the next ones follow', async () => {
    const refresh = hanging()
    const { rerender } = renderHook(({ every }) => usePeriodicRefresh(refresh, every), { initialProps: { every: 10_000 } })
    await pass(10_000)
    rerender({ every: 1_000 })
    await pass(2_000)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(refresh.mock.calls[0]![0].aborted).toBe(false)
    await pass(1_000)
    expect(refresh).toHaveBeenCalledTimes(2)
    expect(refresh.mock.calls[0]![0].aborted).toBe(false)
  })

  it('is ended by another refresh, which reads something else', async () => {
    const first = hanging(), second = hanging()
    const { rerender } = renderHook(({ refresh }) => usePeriodicRefresh(refresh, 1_000), { initialProps: { refresh: first } })
    await pass(1_000)
    rerender({ refresh: second })
    expect(first.mock.calls[0]![0].aborted).toBe(true)
    await turn('hidden', 'visible')
    // Nothing of its own was left unread.
    expect(second.mock.calls).toEqual([[expect.any(AbortSignal), false]])
  })

  it('is ended by a return alone, not by a browser that says visible twice', async () => {
    const refresh = hanging()
    renderHook(() => usePeriodicRefresh(refresh, 1_000))
    await pass(1_000)
    await turn('visible', 'visible')
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(refresh.mock.calls[0]![0].aborted).toBe(false)
    await turn('hidden', 'visible', 'visible')
    expect(refresh.mock.calls.map(([signal, resumes]) => [signal.aborted, resumes])).toEqual([[true, false], [false, true]])
  })

  it('says to the return whether anything was left unread, also by a round that ran out of time behind it', async () => {
    const refresh = hanging()
    refresh.mockResolvedValueOnce(undefined)
    renderHook(() => usePeriodicRefresh(refresh, 1_000))
    await pass(1_000)
    refresh.mockResolvedValueOnce(undefined)
    await turn('hidden', 'visible')
    expect(refresh.mock.calls.map(call => call[1])).toEqual([false, false])
    await pass(1_000)
    expect(refresh).toHaveBeenCalledTimes(3)
    await turn('hidden')
    await pass(7_000)
    expect(refresh.mock.calls[2]![0].aborted).toBe(true)
    refresh.mockResolvedValueOnce(undefined)
    await turn('visible')
    expect(refresh.mock.calls.map(call => call[1])).toEqual([false, false, false, true])
    await turn('hidden', 'visible')
    expect(refresh.mock.lastCall![1]).toBe(false)
  })

  it('says why it ended: out of time only in front of the person, cancelled by everything else', async () => {
    const refresh = hanging()
    const ends = () => refresh.mock.calls.map(([signal]) => signal.aborted ? (signal.reason as DOMException).name : 'out')
    const { unmount } = renderHook(() => usePeriodicRefresh(refresh, 1_000))
    await pass(7_000)
    expect(ends()).toEqual(['TimeoutError', 'out', 'out'])
    await turn('hidden')
    await pass(4_000)
    expect(ends()).toEqual(['TimeoutError', 'AbortError', 'out'])
    await turn('visible')
    expect(ends()).toEqual(['TimeoutError', 'AbortError', 'AbortError', 'out'])
    unmount()
    expect(ends().at(-1)).toBe('AbortError')
  })

  it('leaves nothing unread where the retry of a round that hangs has come to its end', async () => {
    const refresh = hanging()
    renderHook(() => usePeriodicRefresh(refresh, 1_000))
    await pass(3_000)
    refresh.mockResolvedValueOnce(undefined)
    await pass(1_000)
    expect(refresh).toHaveBeenCalledTimes(2)
    await turn('hidden', 'visible')
    expect(refresh.mock.calls.map(([signal, resumes]) => [signal.aborted, resumes])).toEqual([[true, false], [true, false], [false, false]])
  })
})
