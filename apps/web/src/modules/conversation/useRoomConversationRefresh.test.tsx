import { act, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { roomsApi } from '../../api/client'
import { readRoomConversations, useRoomConversationRefresh, type RoomConversationRefresh } from './useRoomConversationRefresh'

vi.mock('../../api/client', () => ({ roomsApi: { conversations: vi.fn() } }))
/** The Shell's attention store, as far as the poll knows it: a version that Agent work changes. */
const attention = vi.hoisted(() => ({ store: null as null | { state: { version: string }; subscribe: (listener: () => void) => () => void } }))
vi.mock('../agent_work/AgentAttentionProvider', () => ({ useOptionalAttention: () => attention.store && attention }))
afterEach(() => { attention.store = null; vi.useRealTimers(); vi.clearAllMocks() })

it('brings a backed-off poll back to its base interval when Agent work changes, and never below it', async () => {
  vi.useFakeTimers()
  let changed = () => {}
  const store = { state: { version: 'v1' }, subscribe: (listener: () => void) => { changed = listener; return () => { changed = () => {} } } }
  attention.store = store
  vi.mocked(roomsApi.conversations)
    .mockResolvedValueOnce({ items: [{ id: 'one', created_at: '2026-01-01T00:00:00Z' }], total: 1, revision: 'r' } as never)
    .mockResolvedValue({ items: [], total: 1, revision: 'r', unchanged: true } as never)
  const { unmount } = renderHook(() => useRoomConversationRefresh('room', () => {}))
  const after = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  // 5 s, then unchanged at 10, 20 and 40 s: the next read would be 30 s away.
  await after(40_000)
  expect(roomsApi.conversations).toHaveBeenCalledTimes(4)
  store.state.version = 'v2'; changed()
  await after(4000)
  // Further changes do not push it back.
  store.state.version = 'v3'; changed()
  expect(roomsApi.conversations).toHaveBeenCalledTimes(4)
  await after(1000)
  expect(roomsApi.conversations).toHaveBeenCalledTimes(5)
  // A notification without another version is not a change.
  changed()
  await after(9000)
  expect(roomsApi.conversations).toHaveBeenCalledTimes(5)
  unmount()
})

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
  expect(refreshed.mock.calls[0][0].state).toBe('complete')
  expect(refreshed.mock.calls[0][0].items.map((item: { id: string }) => item.id)).toEqual(['active', 'z-empty', 'empty'])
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
  expect(refused).toHaveBeenCalledWith(refusal, undefined)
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


it('uses one conditional request and leaves rendered rows alone while a multipage Room is unchanged', async () => {
  vi.useFakeTimers()
  const items = Array.from({ length: 100 }, (_, i) => ({ id: String(i), created_at: '2026-01-01T00:00:00Z' }))
  vi.mocked(roomsApi.conversations)
    .mockResolvedValueOnce({ items, total: 101, revision: 'one' } as never)
    .mockResolvedValueOnce({ items: [{ ...items[0], id: 'last' }], total: 101, revision: 'one' } as never)
    .mockResolvedValueOnce({ items: [], total: 101, limit: 100, offset: 0, revision: 'one', unchanged: true })
  const refreshed = vi.fn()
  const { unmount } = renderHook(() => useRoomConversationRefresh('room', refreshed))
  await act(async () => { await vi.advanceTimersByTimeAsync(10000) })
  expect(vi.mocked(roomsApi.conversations).mock.calls.map(([, params]) => params)).toEqual([
    { limit: 100, offset: 0, knownRevision: '' }, { limit: 100, offset: 100, knownRevision: '' }, { limit: 100, offset: 0, knownRevision: 'one' },
  ])
  // The whole list once, then the server's word that it still stands — no rows to render again.
  expect(refreshed.mock.calls.map(([refresh]) => refresh.state)).toEqual(['complete', 'unchanged'])
  // That word is about the list the server returned for the revision, as of the later request.
  const [[complete], [unchanged]] = refreshed.mock.calls
  expect(unchanged.items).toBe(complete.items)
  expect(unchanged.requestedAt).toBeGreaterThan(complete.requestedAt)
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(roomsApi.conversations).toHaveBeenCalledTimes(3)
  await act(async () => { window.dispatchEvent(new Event('focus')) })
  expect(roomsApi.conversations).toHaveBeenCalledTimes(4)
  unmount()
})

it('hands each report the stamp asked for when its read started, and goes on polling after a refusal its owner disowns', async () => {
  vi.useFakeTimers()
  const refusal = Object.assign(new Error('Room not found'), { status: 404 })
  let release!: () => void
  vi.mocked(roomsApi.conversations)
    .mockImplementationOnce(() => new Promise((_resolve, reject) => { release = () => reject(refusal) }))
    .mockResolvedValue({ items: [{ id: 'late', created_at: '2026-01-01T00:00:00Z' }], total: 1 } as never)
  let generation = 1
  const refreshed = vi.fn()
  // The owner disowns a refusal asked for before its current generation.
  const refused = vi.fn((_error: unknown, asked: number) => asked === generation ? undefined : false)
  const { unmount } = renderHook(() => useRoomConversationRefresh('room', refreshed, undefined, refused, null, () => generation))
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  generation = 2
  await act(async () => { release(); await vi.advanceTimersByTimeAsync(0) })
  expect(refused).toHaveBeenCalledWith(refusal, 1)
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(refreshed).toHaveBeenCalledWith(expect.objectContaining({ state: 'complete' }), 2)
  unmount()
})

it('asks again from the last list its owner took, never from one it disowned', async () => {
  vi.useFakeTimers()
  const row = (id: string) => ({ id, created_at: '2026-01-01T00:00:00Z' })
  vi.mocked(roomsApi.conversations)
    .mockResolvedValueOnce({ items: [row('stale')], total: 1, revision: 'stale' } as never)
    .mockResolvedValueOnce({ items: [row('taken')], total: 1, revision: 'taken' } as never)
    .mockResolvedValue({ items: [], total: 1, limit: 100, offset: 0, revision: 'taken', unchanged: true } as never)
  // The owner disowns the first list (asked before what it did since) and takes the next.
  const refreshed = vi.fn((refresh: RoomConversationRefresh) => refresh.state === 'complete' && refresh.items[0]?.id === 'stale' ? false : undefined)
  const { unmount } = renderHook(() => useRoomConversationRefresh('room', refreshed))
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
  expect(vi.mocked(roomsApi.conversations).mock.calls.map(([, params]) => params?.knownRevision)).toEqual(['', '', 'taken'])
  expect(refreshed.mock.calls.map(([refresh]) => refresh.state)).toEqual(['complete', 'complete', 'unchanged'])
  unmount()
})

it('restarts a changing multipage snapshot and publishes only rows with one visible revision', async () => {
  vi.useFakeTimers()
  const row = (id: string) => ({ id, created_at: '2026-01-01T00:00:00Z' })
  vi.mocked(roomsApi.conversations)
    .mockResolvedValueOnce({ items: Array.from({length: 100}, (_, i) => row(String(i))), total: 101, revision: 'before' } as never)
    .mockResolvedValueOnce({ items: [row('different-audience')], total: 101, revision: 'after' } as never)
    .mockResolvedValueOnce({ items: [row('current')], total: 1, revision: 'after' } as never)
  const refreshed = vi.fn()
  const { unmount } = renderHook(() => useRoomConversationRefresh('room', refreshed))
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
  expect(refreshed.mock.calls).toEqual([[{ state: 'complete', items: [row('current')], requestedAt: expect.any(Number) }, undefined]])
  unmount()
})

it('says a read whose pages kept disagreeing is incomplete, never an empty list, and reads the whole list again next time', async () => {
  vi.useFakeTimers()
  const row = (id: string) => ({ id, created_at: '2026-01-01T00:00:00Z' })
  const firstPage = Array.from({ length: 100 }, (_, i) => row(String(i)))
  vi.mocked(roomsApi.conversations)
    .mockResolvedValueOnce({ items: firstPage, total: 101, revision: 'one' } as never)
    .mockResolvedValueOnce({ items: [row('later')], total: 101, revision: 'two' } as never)
    .mockResolvedValueOnce({ items: firstPage, total: 101, revision: 'two' } as never)
    .mockResolvedValueOnce({ items: [row('later')], total: 101, revision: 'three' } as never)
    .mockResolvedValue({ items: [row('whole')], total: 1, revision: 'three' } as never)
  const refreshed = vi.fn()
  const { unmount } = renderHook(() => useRoomConversationRefresh('room', refreshed))
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
  expect(refreshed.mock.calls).toEqual([[{ state: 'incomplete', requestedAt: expect.any(Number) }, undefined]])
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
  expect(refreshed.mock.calls[1]).toEqual([{ state: 'complete', items: [row('whole')], requestedAt: expect.any(Number) }, undefined])
  // Not a conditional read against a revision it never delivered.
  expect(vi.mocked(roomsApi.conversations).mock.calls[4]?.[1]).toEqual({ limit: 100, offset: 0, knownRevision: '' })
  unmount()
})

it('reads the whole list again when told it is unchanged without holding the list for that revision', async () => {
  const row = (id: string) => ({ id, created_at: '2026-01-01T00:00:00Z' })
  vi.mocked(roomsApi.conversations)
    .mockResolvedValueOnce({ items: [], total: 1, revision: 'one', unchanged: true } as never)
    .mockResolvedValueOnce({ items: [row('current')], total: 1, revision: 'one' } as never)
  const read = await readRoomConversations('room', { known: { revision: 'other', items: [row('stale')] as never } })
  expect(read).toEqual({ state: 'complete', snapshot: { revision: 'one', items: [row('current')] }, requestedAt: expect.any(Number) })
  expect(vi.mocked(roomsApi.conversations).mock.calls.map(([, params]) => params?.knownRevision)).toEqual(['other', ''])
})
