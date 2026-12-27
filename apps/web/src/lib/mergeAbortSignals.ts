/** Combine request lifetimes without requiring AbortSignal.any in older browsers. */
export function mergeAbortSignals(...values: (AbortSignal | undefined)[]): AbortSignal | undefined {
  const signals = [...new Set(values.filter((signal): signal is AbortSignal => Boolean(signal)))]
  if (signals.length < 2) return signals[0]
  const controller = new AbortController()
  const abort = () => {
    controller.abort()
    signals.forEach(signal => signal.removeEventListener('abort', abort))
  }
  signals.forEach(signal => signal.addEventListener('abort', abort, { once: true }))
  if (signals.some(signal => signal.aborted)) abort()
  return controller.signal
}

/**
 * Makes one request that lasts as long as every lifetime given, and gives its answer to `take` in the very step that
 * finds them all still going. What is done with the answer (keeping, showing, reporting it) is done in `take`: the
 * promise only says that it is over, because a lifetime can end between an answer and whoever awaits it. `miss` does
 * the same for a failure, and may throw it on; without it the promise fails with it. Whatever `take` or `miss` throws
 * fails the promise and is not taken for the request's own failure.
 *
 * When a lifetime ends first, it settles at once, also if the request takes no notice, and no answer is taken. It is then
 * cancelled (`AbortError`) and neither is called. Only a lifetime that ran out of time (`TimeoutError`, see `ranOut`)
 * was still waiting for the answer: that is the request's failure, and goes to `miss` like any other. It leaves no
 * listener behind, for lifetimes that outlive many requests.
 */
export function untilAborted<Answer>(lifetimes: readonly (AbortSignal | undefined)[], request: (signal: AbortSignal) => Promise<Answer>,
  take: (answer: Answer) => void, miss: (cause: unknown) => void = cause => { throw cause }): Promise<void> {
  const signals = lifetimes.filter((signal): signal is AbortSignal => Boolean(signal))
  return new Promise((resolve, reject) => {
    if (signals.some(signal => signal.aborted)) { reject(cancelled()); return }
    const controller = new AbortController()
    let over = false
    const settle = (last: () => void) => {
      if (over) return
      over = true
      for (const signal of signals) signal.removeEventListener('abort', end)
      try { last(); resolve() } catch (cause) { reject(cause) }
    }
    const end = () => settle(() => {
      controller.abort()
      const ended = signals.filter(signal => signal.aborted)
      if (!ended.length || !ended.every(ranOut)) throw cancelled()
      miss(ended[0]!.reason)
    })
    /** Ends it instead when a lifetime is over whose listener has not been told yet. */
    const land = (last: () => void) => signals.some(signal => signal.aborted) ? end() : settle(last)
    for (const signal of signals) signal.addEventListener('abort', end, { once: true })
    try {
      request(controller.signal).then(answer => land(() => take(answer)), cause => land(() => miss(cause)))
    } catch (cause) { land(() => miss(cause)) }
  })
}

export const cancelled = () => new DOMException('Request aborted', 'AbortError')

/** Why a wait that lasted as long as it may was ended, as `AbortSignal.timeout` says it. Every other end is a cancellation. */
export const outOfTime = () => new DOMException('No answer in time', 'TimeoutError')
const ranOut = (signal: AbortSignal) => signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError'

/** Waits a while, or until the signal ends the wait as cancelled. */
export const pause = (ms: number, signal?: AbortSignal) => untilAborted([signal], within => new Promise<void>(resolve => {
  const timer = window.setTimeout(resolve, ms)
  within.addEventListener('abort', () => window.clearTimeout(timer), { once: true })
}), () => undefined)
