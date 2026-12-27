import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { authorizationRequestsApi, runsApi } from '../../../api/client'
import { clearTabResidue } from '../../../lib/sessionResidue'
import type { Run } from '../../../types/api'
import { CONFIRMED_HINT_MS, LocalActivityStore, rowActivity, type ActivityRow } from '../../agent_work/localActivity'
import { ShownRuns } from '../shownRuns'
import { executeRunAction, runTenure, useRunActions, type RunAction } from '../useRunActions'

vi.mock('../../../api/client', () => ({
  runsApi: { quotaRecovery: vi.fn(), requestStop: vi.fn(), resume: vi.fn(), abandon: vi.fn(), get: vi.fn() },
  authorizationRequestsApi: { approve: vi.fn(), reject: vi.fn() },
}))
const canonical = { id: 'run-b', space_id: 'space-b', status: 'cancelled' } as Run
const scope = { spaceId: 'space-b' }
let page: ShownRuns
beforeEach(() => {
  page = new ShownRuns()
  vi.clearAllMocks()
  vi.mocked(runsApi.get).mockResolvedValue(canonical)
})
describe('shared Run actions', () => {
  it('sends model-switch consent only with the explicit quota action', async () => {
    const { result } = renderHook(() => useRunActions(page, 'run-b', scope, vi.fn()))
    await act(async () => { await result.current.perform({ kind: 'quota_recovery', autoContinue: true, switchModel: true }) })
    expect(runsApi.quotaRecovery).toHaveBeenCalledWith('run-b', true, expect.objectContaining(scope), true)
    expect(runsApi.resume).not.toHaveBeenCalled()
  })
  it('removes panel listeners after a command completes normally', async () => {
    const panel = new AbortController()
    const remove = vi.spyOn(panel.signal, 'removeEventListener')
    const { result } = renderHook(() => useRunActions(page, 'run-b', { ...scope, signal: panel.signal }, vi.fn()))
    await act(async () => { expect(await result.current.perform({ kind: 'resume' })).toBe(true) })
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
    expect(panel.signal.aborted).toBe(false)
    expect(result.current.busy).toBeNull()
  })
  it('stops only the named Run in the source Space and rereads before notifying its consumer', async () => {
    const changed = vi.fn()
    const { result } = renderHook(() => useRunActions(page, 'run-b', scope, changed))
    await act(async () => { expect(await result.current.perform({ kind: 'stop' })).toBe(true) })
    expect(runsApi.requestStop).toHaveBeenCalledExactlyOnceWith('run-b', expect.objectContaining({ spaceId: 'space-b', signal: expect.any(AbortSignal) }))
    expect(changed).toHaveBeenCalledExactlyOnceWith(canonical)
    expect(runsApi.get).toHaveBeenCalledWith('run-b', expect.objectContaining({ spaceId: 'space-b' }))
  })
  it('keeps supervisor resume and abandon on their owning Run endpoints', async () => {
    const { result } = renderHook(() => useRunActions(page, 'run-b', scope, vi.fn()))
    await act(async () => { await result.current.perform({ kind: 'resume' }) })
    await act(async () => { await result.current.perform({ kind: 'abandon', reason: 'No longer needed' }) })
    expect(runsApi.resume).toHaveBeenCalledWith('run-b', expect.objectContaining(scope))
    expect(runsApi.abandon).toHaveBeenCalledWith('run-b', { reason: 'No longer needed' }, expect.objectContaining(scope))
  })
  it('aborts an old command when changing Run/Space and ignores its late result', async () => {
    let finish!: () => void
    vi.mocked(runsApi.requestStop).mockReturnValue(new Promise(resolve => { finish = () => resolve({} as never) }))
    const changed = vi.fn()
    const { result, rerender } = renderHook(({ id, spaceId }) => useRunActions(page, id, { spaceId }, changed), { initialProps: { id: 'run-a', spaceId: 'space-a' } })
    let old!: Promise<boolean>
    act(() => { old = result.current.perform({ kind: 'stop' }) })
    const options = vi.mocked(runsApi.requestStop).mock.calls[0]![1]!
    rerender({ id: 'run-b', spaceId: 'space-b' })
    expect(options.signal!.aborted).toBe(true)
    await act(async () => { finish(); expect(await old).toBe(false) })
    expect(changed).not.toHaveBeenCalled()
    expect(runsApi.get).not.toHaveBeenCalled()
    expect(result.current.busy).toBeNull()
  })
  it('neither rereads nor reports a command whose session ended before it was answered', async () => {
    let finish!: () => void
    vi.mocked(runsApi.requestStop).mockReturnValue(new Promise(resolve => { finish = () => resolve({} as never) }))
    const changed = vi.fn()
    const { result } = renderHook(() => useRunActions(page, 'run-b', scope, changed))
    let command!: Promise<boolean>
    act(() => { command = result.current.perform({ kind: 'stop' }) })
    clearTabResidue()
    await act(async () => { finish(); expect(await command).toBe(false) })
    expect(runsApi.get).not.toHaveBeenCalled()
    expect(changed).not.toHaveBeenCalled()
    expect(result.current.refreshError).toBeNull()
  })
  it.each([['the role', { actionUserId: 'ada', actionRole: 'member' }], ['the person', { actionUserId: 'bo', actionRole: 'owner' }]])('ends a command when %s it was given with changes, though the signal lives on, and takes the next one', async (_what, next) => {
    let finish!: () => void
    vi.mocked(runsApi.requestStop).mockReturnValueOnce(new Promise(resolve => { finish = () => resolve({} as never) }))
    const signal = new AbortController().signal
    const changed = vi.fn(), changedNow = vi.fn()
    const { result, rerender } = renderHook(({ scope, onChanged }) => useRunActions(page, 'run-b', scope, onChanged),
      { initialProps: { scope: { ...scope, signal, actionUserId: 'ada', actionRole: 'owner' }, onChanged: changed } })
    let old!: Promise<boolean>
    act(() => { old = result.current.perform({ kind: 'stop' }) })
    rerender({ scope: { ...scope, signal, ...next }, onChanged: changedNow })
    expect(result.current.busy).toBeNull()
    await act(async () => { finish(); expect(await old).toBe(false) })
    expect(runsApi.get).not.toHaveBeenCalled()
    expect(changed).not.toHaveBeenCalled()
    expect(changedNow).not.toHaveBeenCalled()
    await act(async () => { expect(await result.current.perform({ kind: 'resume' })).toBe(true) })
    expect(changedNow).toHaveBeenCalledExactlyOnceWith(canonical)
  })
  it('drops the reread of a command whose role has changed since', async () => {
    let answer!: (run: Run) => void
    vi.mocked(runsApi.get).mockReturnValueOnce(new Promise(resolve => { answer = resolve }))
    const changed = vi.fn()
    const { result, rerender } = renderHook(({ actionRole }) => useRunActions(page, 'run-b', { ...scope, actionRole }, changed), { initialProps: { actionRole: 'owner' } })
    let old!: Promise<boolean>
    await act(async () => { old = result.current.perform({ kind: 'stop' }) })
    expect(runsApi.get).toHaveBeenCalledTimes(1)
    rerender({ actionRole: 'member' })
    await act(async () => { answer(canonical); expect(await old).toBe(false) })
    expect(changed).not.toHaveBeenCalled()
  })
  it.each(['accepted', 'refused by the server'])('leaves a Run refused and given back meanwhile alone when the command is %s, and takes one for it', async how => {
    let finish!: { resolve: () => void; reject: (error: Error) => void }
    vi.mocked(runsApi.requestStop).mockReturnValueOnce(new Promise((resolve, reject) => { finish = { resolve: () => resolve({} as never), reject } }))
    const changed = vi.fn()
    const { result } = renderHook(() => useRunActions(page, 'run-b', scope, changed))
    let old!: Promise<boolean>
    act(() => { old = result.current.perform({ kind: 'stop' }) })
    expect(result.current.busy).toEqual({ kind: 'stop' })
    act(() => { page.refuse(['run-b']); page.reopen() })
    expect(result.current.busy).toBeNull()
    expect(vi.mocked(runsApi.requestStop).mock.calls[0]![1]!.signal!.aborted).toBe(false)
    let next!: (error: Error) => void
    vi.mocked(runsApi.resume).mockReturnValueOnce(new Promise((_resolve, reject) => { next = reject }))
    let own!: Promise<boolean>
    act(() => { own = result.current.perform({ kind: 'resume' }) })
    await act(async () => { if (how === 'accepted') finish.resolve(); else finish.reject(new Error('Denied')); expect(await old).toBe(how === 'accepted') })
    expect(runsApi.get).not.toHaveBeenCalled()
    expect(changed).not.toHaveBeenCalled()
    expect(result.current).toMatchObject({ busy: { kind: 'resume' }, error: null, refreshError: null })
    await act(async () => { next(new Error('Not now')); expect(await own).toBe(false) })
    expect(result.current).toMatchObject({ busy: null, error: 'Not now' })
  })
  it('suppresses concurrent clicks and reports a failed command without marking work complete', async () => {
    let fail!: (error: Error) => void
    vi.mocked(runsApi.resume).mockReturnValue(new Promise((_resolve, reject) => { fail = reject }))
    const changed = vi.fn()
    const { result } = renderHook(() => useRunActions(page, 'run-b', scope, changed))
    let pending!: Promise<boolean>
    act(() => { pending = result.current.perform({ kind: 'resume' }) })
    await act(async () => { expect(await result.current.perform({ kind: 'stop' })).toBe(false); fail(new Error('Denied')); await pending })
    await waitFor(() => expect(result.current.error).toBe('Denied'))
    expect(runsApi.requestStop).not.toHaveBeenCalled()
    expect(changed).not.toHaveBeenCalled()
  })
  it('treats an applied command as done when only the Run reread fails', async () => {
    vi.mocked(runsApi.get).mockRejectedValueOnce(new Error('Reread unavailable'))
    const changed = vi.fn()
    const { result } = renderHook(() => useRunActions(page, 'run-b', scope, changed))
    await act(async () => { expect(await result.current.perform({ kind: 'stop' })).toBe(true) })
    expect(result.current.error).toBeNull()
    expect(result.current.refreshError).toBe('Reread unavailable')
    expect(changed).not.toHaveBeenCalled()
    expect(result.current.busy).toBeNull()
    vi.mocked(runsApi.resume).mockResolvedValueOnce(undefined as never)
    await act(async () => { expect(await result.current.perform({ kind: 'resume' })).toBe(true) })
    expect(result.current.refreshError).toBeNull()
  })
})

describe('the Agent Work hint of a command', () => {
  /** Told of every accepted command: what it says is read anew. */
  const accepted = vi.fn()
  let store: LocalActivityStore, panel: AbortController, here: AbortController
  const row: ActivityRow = { spaceId: 'space-b', sessionIds: [], runs: [{ run_id: 'run-b', status: 'running' }], reasons: [] }
  const pending = () => rowActivity(store.getSnapshot(), row, 'for_me').pending
  const phases = () => store.getSnapshot().map(entry => entry.phase)
  /** Given on a panel that lives on, while something there (`here`) has the Run. */
  const give = (action: RunAction = { kind: 'stop' }) => executeRunAction(page, 'run-b', action, { ...scope, signal: panel.signal }, () => !panel.signal.aborted,
    start => store.begin(start), undefined, runTenure(page, 'run-b', () => here.signal) ?? undefined)
  /** The one Run stopped, told of once with what the server accepted. */
  const stopTold = [[expect.objectContaining({ spaceId: 'space-b', runId: 'run-b', kind: 'stopping', phase: 'confirmed' })]]
  const slow = (command: typeof runsApi.requestStop | typeof authorizationRequestsApi.approve = runsApi.requestStop) => {
    let answer!: { resolve: () => void; reject: (cause: Error) => void }
    vi.mocked(command).mockReturnValueOnce(new Promise<never>((resolve, reject) => { answer = { resolve: () => resolve({} as never), reject } }))
    return answer
  }
  /** The listeners a signal still has. */
  const listening = (signal: AbortSignal) => {
    const held = new Set<unknown>()
    const { addEventListener: add, removeEventListener: remove } = signal
    signal.addEventListener = ((type: string, listener: () => void, options?: AddEventListenerOptions) => { held.add(listener); add.call(signal, type, listener, options) }) as typeof signal.addEventListener
    signal.removeEventListener = ((type: string, listener: () => void) => { held.delete(listener); remove.call(signal, type, listener) }) as typeof signal.removeEventListener
    return () => held.size
  }
  beforeEach(() => { store = new LocalActivityStore(accepted); panel = new AbortController(); here = new AbortController() })
  afterEach(() => { store.close(); vi.useRealTimers() })

  describe.each([
    ['nothing on the page names the Run any more', () => here.abort()],
    ['the Run is refused, also when it is given back at once', () => { page.refuse(['run-b']); page.reopen() }],
  ])('ends when %s', (_when, end) => {
    it.each(['accepted', 'refused by the server'])('while the command is out, and stays so when that is %s', async how => {
      const answer = slow(), command = give()
      expect(pending()).toBe('stopping')
      end()
      expect([pending(), phases()]).toEqual([null, []])
      if (how === 'accepted') answer.resolve(); else answer.reject(new Error('Denied'))
      expect(await command).toEqual(how === 'accepted' ? { ok: true, refreshError: undefined } : { ok: false })
      expect([pending(), phases()]).toEqual([null, []])
      expect(vi.mocked(runsApi.requestStop).mock.calls[0]![1]!.signal!.aborted).toBe(false)
      expect(runsApi.get).not.toHaveBeenCalled()
      // What was accepted is read anew for the account all the same, once.
      expect(accepted.mock.calls).toEqual(how === 'accepted' ? stopTold : [])
    })
    it('while the reread is out, whose answer confirms nothing', async () => {
      let reread!: (run: Run) => void
      vi.mocked(runsApi.get).mockReturnValueOnce(new Promise(resolve => { reread = resolve }))
      const command = give()
      await waitFor(() => expect(runsApi.get).toHaveBeenCalledTimes(1))
      expect(pending()).toBe('stopping')
      end()
      expect(pending()).toBeNull()
      reread(canonical)
      expect(await command).toMatchObject({ ok: true })
      expect(phases()).toEqual([])
      expect(accepted.mock.calls).toEqual(stopTold)
    })
    it('but not once it was confirmed: then it waits for the result to show, as long as it may', async () => {
      vi.useFakeTimers()
      await give()
      end()
      expect([pending(), phases()]).toEqual(['stopping', ['confirmed']])
      vi.advanceTimersByTime(CONFIRMED_HINT_MS)
      expect(phases()).toEqual([])
      expect(accepted).toHaveBeenCalledTimes(1)
    })
  })

  it('is none of the command given to the Run that is back, and neither ends nor confirms its', async () => {
    const old = slow(), before = give()
    here.abort(); here = new AbortController()
    const own = slow(), now = give()
    expect(phases()).toEqual(['pending'])
    old.resolve(); await before
    expect(phases()).toEqual(['pending'])
    own.resolve(); await now
    expect(phases()).toEqual(['confirmed'])
    expect(accepted).toHaveBeenCalledTimes(2)
  })
  it('goes for a decision too, beside one of the same Run that lasts', async () => {
    const left = slow(authorizationRequestsApi.approve), old = give({ kind: 'approve', requestId: 'one' })
    here.abort(); here = new AbortController()
    const stays = slow(authorizationRequestsApi.approve), other = give({ kind: 'approve', requestId: 'two' })
    left.resolve(); stays.resolve()
    await Promise.all([old, other])
    expect(store.getSnapshot().map(entry => [entry.requestId, entry.phase])).toEqual([['two', 'confirmed']])
  })
  it('ends with its panel, and then nothing is read for it', async () => {
    const answer = slow(), command = give()
    panel.abort()
    expect(phases()).toEqual([])
    answer.resolve()
    expect(await command).toEqual({ ok: false })
    expect(accepted).not.toHaveBeenCalled()
  })
  it('is never shown for a Run that is not the page\'s to begin with', async () => {
    here.abort()
    const answer = slow(), command = give()
    expect(phases()).toEqual([])
    answer.resolve(); await command
    expect(phases()).toEqual([])
    expect(accepted).toHaveBeenCalledTimes(1)
  })
  it('does nothing for an account that was disposed of meanwhile, also when the store serves again', async () => {
    const answer = slow(), command = give()
    store.close(); store.open()
    answer.resolve(); await command
    expect(phases()).toEqual([])
    expect(accepted).not.toHaveBeenCalled()
  })
  it.each(['accepted', 'refused by the server', 'left alone', 'disposed of'])('leaves no listener behind when it is %s', async how => {
    const held = [panel.signal, here.signal, page.access('run-b')!].map(listening)
    const answer = slow(), command = give()
    expect(held.every(count => count() > 0)).toBe(true)
    if (how === 'left alone') { here.abort(); expect([held[0]!(), held[2]!()]).toEqual([0, 0]) }
    if (how === 'disposed of') { store.close(); expect(held.map(count => count())).toEqual([0, 0, 0]) }
    if (how === 'refused by the server') answer.reject(new Error('Denied')); else answer.resolve()
    await command
    expect([held[0]!(), held[2]!()]).toEqual([0, 0])
    if (how !== 'left alone') expect(held[1]!()).toBe(0)
  })
})
