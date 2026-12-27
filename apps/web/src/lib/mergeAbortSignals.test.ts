// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { mergeAbortSignals, outOfTime, untilAborted } from './mergeAbortSignals'

describe('mergeAbortSignals', () => {
  it('releases all four inputs when the completed request aborts its own controller', () => {
    const controllers = Array.from({ length: 4 }, () => new AbortController())
    const removes = controllers.map(item => vi.spyOn(item.signal, 'removeEventListener'))
    mergeAbortSignals(...controllers.map(item => item.signal))
    controllers[3].abort()
    removes.forEach(remove => expect(remove).toHaveBeenCalledWith('abort', expect.any(Function)))
    expect(controllers[0].signal.aborted).toBe(false)
  })
  it('combines both lifetimes without AbortSignal.any', () => {
    const descriptor = Object.getOwnPropertyDescriptor(AbortSignal, 'any')
    Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true })
    try {
      for (const index of [0, 1]) {
        const controllers = [new AbortController(), new AbortController()]
        const combined = mergeAbortSignals(...controllers.map(item => item.signal))!
        const listener = vi.fn()
        combined.addEventListener('abort', listener)
        controllers[index].abort()
        expect(combined.aborted).toBe(true)
        controllers[1 - index].abort()
        expect(listener).toHaveBeenCalledTimes(1)
      }
      const cancelled = new AbortController()
      cancelled.abort()
      expect(mergeAbortSignals(cancelled.signal, new AbortController().signal)?.aborted).toBe(true)
    } finally {
      if (descriptor) Object.defineProperty(AbortSignal, 'any', descriptor)
      else Reflect.deleteProperty(AbortSignal, 'any')
    }
  })
})

describe('untilAborted', () => {
  const listening = (signal: AbortSignal) => {
    const added = vi.spyOn(signal, 'addEventListener'), removed = vi.spyOn(signal, 'removeEventListener')
    return () => added.mock.calls.length - removed.mock.calls.length
  }
  it('gives the answer or the failure as it is, and leaves no listener on either', async () => {
    const lifetimes = [new AbortController(), new AbortController()]
    const left = lifetimes.map(item => listening(item.signal))
    const signals = lifetimes.map(item => item.signal)
    const take = vi.fn(), failure = new Error('busy')
    await untilAborted([...signals, undefined], async () => 'answer', take)
    expect(take).toHaveBeenCalledExactlyOnceWith('answer')
    await expect(untilAborted(signals, async () => { throw failure }, take)).rejects.toBe(failure)
    await expect(untilAborted(signals, () => { throw failure }, take)).rejects.toBe(failure)
    const miss = vi.fn()
    await untilAborted(signals, async () => { throw failure }, take, miss)
    expect(miss).toHaveBeenCalledExactlyOnceWith(failure)
    expect(take).toHaveBeenCalledTimes(1)
    expect(left.map(count => count())).toEqual([0, 0])
  })
  it.each([0, 1])('is cancelled the moment lifetime %i ends, though the request never settles', async index => {
    const lifetimes = [new AbortController(), new AbortController()]
    let given!: AbortSignal
    const request = untilAborted(lifetimes.map(item => item.signal), signal => { given = signal; return new Promise<never>(() => {}) }, () => undefined)
    lifetimes[index]!.abort()
    await expect(request).rejects.toMatchObject({ name: 'AbortError' })
    expect(given.aborted).toBe(true)
  })
  it('fails like any request when a lifetime runs out of time, but not when another was cancelled', async () => {
    const lifetimes = [new AbortController(), new AbortController()], signals = lifetimes.map(item => item.signal)
    const left = signals.map(listening), miss = vi.fn(), take = vi.fn()
    let given!: AbortSignal
    const request = () => untilAborted(signals, signal => { given = signal; return new Promise<never>(() => {}) }, take, miss)
    const late = request()
    lifetimes[1]!.abort(outOfTime())
    await late
    expect(miss).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: 'TimeoutError' }))
    expect(given.aborted).toBe(true)
    expect(left.map(count => count())).toEqual([0, 0])
    // Without anybody to report to, it is what the promise fails with.
    const alone = new AbortController(), unheard = untilAborted([alone.signal], () => new Promise<never>(() => {}), take)
    alone.abort(outOfTime())
    await expect(unheard).rejects.toMatchObject({ name: 'TimeoutError' })
    // The first to hear of the time that ran out cancels the other lifetime.
    const cancelled = new AbortController(), timed = new AbortController()
    timed.signal.addEventListener('abort', () => cancelled.abort())
    const both = untilAborted([timed.signal, cancelled.signal], () => new Promise<never>(() => {}), take, miss)
    timed.abort(outOfTime())
    await expect(both).rejects.toMatchObject({ name: 'AbortError' })
    expect(miss).toHaveBeenCalledTimes(1)
    expect(take).not.toHaveBeenCalled()
  })
  it('does not begin once a lifetime has ended', async () => {
    const ended = new AbortController(), request = vi.fn()
    ended.abort()
    await expect(untilAborted([ended.signal], request, () => undefined)).rejects.toMatchObject({ name: 'AbortError' })
    expect(request).not.toHaveBeenCalled()
  })
  it.each(['answer', 'failure'])('gives an %s to nobody once a lifetime ended, however shortly after it settled', async kind => {
    // Ended by the first to hear of the answer, so after it settled and before it could be given.
    const lifetime = new AbortController(), take = vi.fn(), miss = vi.fn()
    const request = untilAborted([lifetime.signal], () => {
      const settled = kind === 'answer' ? Promise.resolve('late') : Promise.reject(new Error('late'))
      const end = () => lifetime.abort()
      settled.then(end, end)
      return settled
    }, take, miss)
    await expect(request).rejects.toMatchObject({ name: 'AbortError' })
    expect(take).not.toHaveBeenCalled()
    expect(miss).not.toHaveBeenCalled()
  })
  it('fails with what the taker throws, which is not the request’s failure', async () => {
    const thrown = new Error('mine'), miss = vi.fn()
    await expect(untilAborted([], async () => 'answer', () => { throw thrown }, miss)).rejects.toBe(thrown)
    expect(miss).not.toHaveBeenCalled()
  })
})
