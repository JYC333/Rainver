import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useEffectivePlugins, useModulesBySpace } from './useEffectivePlugins'
import { pluginsApi } from '../../api/client'
import { announcePluginStateChanged } from './pluginStateEvents'
import { clearSessionResidue } from '../../lib/sessionResidue'

type Known = { id: string }[]
const context = vi.hoisted(() => ({
  userId: 'one', activeSpaceId: 'a', preferredSpaceId: 'a', spaces: [] as { id: string }[], spacesLoading: false, spacesError: null as string | null,
}))
vi.mock('../../contexts/SpaceContext', () => ({ useSpace: () => ({ ...context }) }))
vi.mock('../../api/client', () => ({ pluginsApi: { effectiveBySpace: vi.fn() } }))

const effective = vi.mocked(pluginsApi.effectiveBySpace)
/** What one read answers: the Spaces the person is in, and whether `probe` is on in each. */
const answer = (on: Record<string, boolean>) => ({
  spaces: Object.entries(on).map(([space_id, enabled]) => ({ space_id, plugins: { probe: { enabled, visible: true } } })),
}) as never
const later = () => {
  let resolve!: (value: never) => void
  effective.mockImplementationOnce(() => new Promise(done => { resolve = done }) as never)
  return (on: Record<string, boolean>) => act(async () => resolve(answer(on)))
}
const known = (...ids: string[]): Known => ids.map(id => ({ id }))
let visible: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  Object.assign(context, { userId: 'one', activeSpaceId: 'a', preferredSpaceId: 'a', spaces: known('a', 'b'), spacesLoading: false, spacesError: null })
  effective.mockReset().mockResolvedValue(answer({ a: false, b: false }))
  visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible') as never
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

const readers = () => [useEffectivePlugins(), useEffectivePlugins(), useEffectivePlugins()]
/** The Shell over all Spaces, a Space's own page and a slot: every kind of reader at once. */
const everyReader = () => ({ bySpace: useModulesBySpace(context.spaces.map(space => space.id)), here: useEffectivePlugins(), anywhere: useEffectivePlugins(true, null) })

it('reads every Space once for every kind of reader, with one timer, and moving between Spaces asks nothing', async () => {
  vi.useFakeTimers()
  context.spaces = known('a', 'b', 'c', 'd', 'e', 'f')
  effective.mockResolvedValue(answer({ a: false, b: true, c: false, d: false, e: false, f: false }))
  const { result, rerender } = renderHook(everyReader)
  await act(async () => {})
  expect(effective).toHaveBeenCalledTimes(1)
  expect(result.current.bySpace.size).toBe(6)
  expect(result.current.here.isEnabled('probe')).toBe(false)
  // On in any of them, for a page over all Spaces.
  expect(result.current.anywhere.isEnabled('probe')).toBe(true)
  context.activeSpaceId = 'b'
  rerender()
  expect(result.current.here.isEnabled('probe')).toBe(true)
  expect(result.current.here.loading).toBe(false)
  expect(effective).toHaveBeenCalledTimes(1)
  await act(async () => { await vi.advanceTimersByTimeAsync(90_000) })
  expect(effective).toHaveBeenCalledTimes(4)
})

it('asks nothing while the tab is hidden, and once when it returns', async () => {
  vi.useFakeTimers()
  const { result } = renderHook(everyReader)
  await act(async () => {})
  visible.mockReturnValue('hidden' as never)
  await act(async () => { await vi.advanceTimersByTimeAsync(300_000); announcePluginStateChanged() })
  expect(effective).toHaveBeenCalledTimes(1)
  effective.mockResolvedValue(answer({ a: true, b: false }))
  visible.mockReturnValue('visible' as never)
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus')) })
  expect(effective).toHaveBeenCalledTimes(2)
  expect(result.current.here.isEnabled('probe')).toBe(true)
})

it('drops a Space the person left at once, reads a Space they joined at once, and applies no answer from before', async () => {
  effective.mockResolvedValueOnce(answer({ a: true, b: true }))
  const { result, rerender } = renderHook(() => ({ a: useEffectivePlugins(true, 'a'), b: useEffectivePlugins(true, 'b'), c: useEffectivePlugins(true, 'c'), anywhere: useEffectivePlugins(true, null) }))
  await waitFor(() => expect(result.current.b.isEnabled('probe')).toBe(true))
  const before = later()
  act(() => result.current.a.refresh())
  const after = later()
  context.spaces = known('a', 'c')
  rerender()
  // Before any answer: nothing of the Space that was left.
  expect(result.current.b.isEnabled('probe')).toBe(false)
  expect(effective).toHaveBeenCalledTimes(3)
  await before({ a: false, b: true })
  expect(result.current.a.isEnabled('probe')).toBe(true)
  expect(result.current.b.isEnabled('probe')).toBe(false)
  await after({ a: false, c: true })
  expect(result.current.a.isEnabled('probe')).toBe(false)
  expect(result.current.c.isEnabled('probe')).toBe(true)
  // Losing every membership leaves nothing on, also over all Spaces.
  context.spaces = []
  rerender()
  expect(result.current.anywhere.isEnabled('probe')).toBe(false)
})

it('reads once while the memberships are still on their way, and does not hide Spaces it does not know', async () => {
  Object.assign(context, { spaces: [], spacesLoading: true })
  effective.mockResolvedValue(answer({ a: true, b: false }))
  const { result, rerender } = renderHook(() => useEffectivePlugins())
  await waitFor(() => expect(result.current.isEnabled('probe')).toBe(true))
  Object.assign(context, { spaces: known('a', 'b'), spacesLoading: false })
  rerender()
  await act(async () => {})
  expect(effective).toHaveBeenCalledTimes(1)
  expect(result.current.isEnabled('probe')).toBe(true)
})

it('shows nothing of another account and never applies its late answer', async () => {
  const first = later()
  const { result, rerender } = renderHook(() => useEffectivePlugins())
  context.userId = 'two'
  rerender()
  await waitFor(() => expect(result.current.loading).toBe(false))
  expect(effective).toHaveBeenCalledTimes(2)
  await first({ a: true })
  expect(result.current.isEnabled('probe')).toBe(false)
})

it('clears enabled navigation on a failed refresh', async () => {
  effective.mockResolvedValueOnce(answer({ a: true })).mockRejectedValueOnce(new Error('revoked'))
  const { result } = renderHook(() => useEffectivePlugins())
  await waitFor(() => expect(result.current.isEnabled('probe')).toBe(true))
  act(() => result.current.refresh())
  await waitFor(() => expect(result.current.error).toBe('revoked'))
  expect(result.current.plugins).toEqual({})
})

it('reads again at once when the Plugins page announces an enable or disable in this tab', async () => {
  effective.mockResolvedValueOnce(answer({ a: true }))
  const { result } = renderHook(() => useEffectivePlugins())
  await waitFor(() => expect(result.current.isEnabled('probe')).toBe(true))
  act(() => announcePluginStateChanged())
  await waitFor(() => expect(result.current.isEnabled('probe')).toBe(false))
})

it('shares one read between the Shell and Project readers on mount, focus and a later mount', async () => {
  effective.mockResolvedValue(answer({ a: true }))
  const { result } = renderHook(readers)
  await waitFor(() => expect(result.current.every(r => r.isEnabled('probe'))).toBe(true))
  expect(effective).toHaveBeenCalledTimes(1)
  await act(async () => { window.dispatchEvent(new Event('focus')) })
  expect(effective).toHaveBeenCalledTimes(2)
  const late = renderHook(() => useEffectivePlugins())
  expect(late.result.current.isEnabled('probe')).toBe(true)
  expect(late.result.current.loading).toBe(false)
  await act(async () => {})
  expect(effective).toHaveBeenCalledTimes(2)
})

it('a change announced during a read supersedes it instead of joining it', async () => {
  const stale = later()
  const { result } = renderHook(readers)
  act(() => announcePluginStateChanged())
  expect(effective).toHaveBeenCalledTimes(2)
  await waitFor(() => expect(result.current[0]!.loading).toBe(false))
  await stale({ a: true })
  expect(result.current[1]!.isEnabled('probe')).toBe(false)
})

it('drops the signed-out session at once, starts no read for it and never joins or applies its reply', async () => {
  effective.mockResolvedValueOnce(answer({ a: true }))
  const { result } = renderHook(readers)
  await waitFor(() => expect(result.current[0]!.isEnabled('probe')).toBe(true))
  const old = later()
  act(() => result.current[0]!.refresh())
  act(() => clearSessionResidue())
  expect(result.current.some(r => r.isEnabled('probe'))).toBe(false)
  await act(async () => {})
  expect(effective).toHaveBeenCalledTimes(2)
  await act(async () => { window.dispatchEvent(new Event('focus')) })
  expect(effective).toHaveBeenCalledTimes(3)
  await old({ a: true })
  expect(result.current.some(r => r.isEnabled('probe'))).toBe(false)
  await waitFor(() => expect(result.current[0]!.loading).toBe(false))
  expect(result.current.some(r => r.isEnabled('probe'))).toBe(false)
})

it('retries a failed read once on the next focus and recovers every reader', async () => {
  effective.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(answer({ a: true }))
  const { result } = renderHook(readers)
  await waitFor(() => expect(result.current[2]!.error).toBe('offline'))
  expect(effective).toHaveBeenCalledTimes(1)
  await act(async () => { window.dispatchEvent(new Event('focus')) })
  await waitFor(() => expect(result.current.every(r => r.isEnabled('probe') && !r.error)).toBe(true))
  expect(effective).toHaveBeenCalledTimes(2)
})
