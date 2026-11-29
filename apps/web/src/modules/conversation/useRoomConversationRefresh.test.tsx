import { act, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { roomsApi } from '../../api/client'
import { useRoomConversationRefresh } from './useRoomConversationRefresh'

vi.mock('../../api/client', () => ({ roomsApi: { conversations: vi.fn() } }))
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks() })

it('refreshes non-selected threads and discards an old Room response after switching', async () => {
  vi.useFakeTimers()
  let finish!: (value: never) => void
  vi.mocked(roomsApi.conversations).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  const refreshed = vi.fn()
  const { rerender, unmount } = renderHook(({ id }) => useRoomConversationRefresh(id, refreshed), { initialProps: { id: 'old' } })
  await act(async () => { vi.advanceTimersByTime(5000) })
  const signal = vi.mocked(roomsApi.conversations).mock.lastCall?.[2]?.signal
  expect(signal?.aborted).toBe(false)
  rerender({ id: 'new' })
  expect(signal?.aborted).toBe(true)
  const oldPage = Array.from({ length: 100 }, (_, index) => ({ id: `old-thread-${index}` }))
  await act(async () => { finish({ items: oldPage, total: 101 } as never) })
  expect(roomsApi.conversations).toHaveBeenCalledTimes(1)
  expect(refreshed).not.toHaveBeenCalled()
  vi.mocked(roomsApi.conversations).mockResolvedValue({ items: [
    { id: 'empty', created_at: '2026-01-02T01:00:00+01:00' },
    { id: 'z-empty', created_at: '2026-01-02T00:00:00Z' },
    { id: 'active', created_at: '2026-01-01T00:00:00Z', last_message_at: '2026-01-03T00:00:00Z', is_running: true },
  ], total: 3 } as never)
  await act(async () => { vi.advanceTimersByTime(5000) })
  expect(refreshed.mock.calls[0][0].map((item: { id: string }) => item.id)).toEqual(['active', 'z-empty', 'empty'])
  unmount()
})

it('stops listing a Room it is refused and hands the refusal to the owner of the list', async () => {
  vi.useFakeTimers()
  const refusal = Object.assign(new Error('Room not found'), { status: 404 })
  vi.mocked(roomsApi.conversations)
    // A failed connection is not a refusal: the last view stays and the poll goes on.
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockRejectedValueOnce(refusal)
    .mockResolvedValue({ items: [{ id: 'late', created_at: '2026-01-01T00:00:00Z' }], total: 1 } as never)
  const refreshed = vi.fn()
  const refused = vi.fn()
  const { rerender, unmount } = renderHook(({ id }) => useRoomConversationRefresh(id, refreshed, undefined, refused), { initialProps: { id: 'room' } })
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(refused).not.toHaveBeenCalled()
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(refused).toHaveBeenCalledTimes(1)
  expect(refused).toHaveBeenCalledWith(refusal)
  // Asking again changes nothing, so this Room is not asked again.
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
  expect(roomsApi.conversations).toHaveBeenCalledTimes(2)
  expect(refreshed).not.toHaveBeenCalled()
  // Another Room is a new question.
  rerender({ id: 'other' })
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(refreshed).toHaveBeenCalledTimes(1)
  unmount()
})
