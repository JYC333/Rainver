import { useEffect, useRef } from 'react'
import { outOfTime } from '../lib/mergeAbortSignals'
import { isTabShown } from '../lib/tabReturn'

/**
 * One round of reading: everything `refresh` does until its promise settles. `signal` ends all of it. `resumes` is true
 * for the round a return to the tab makes in place of one it ended unfinished: what that one was about is still unread,
 * however recently it began, so a `refresh` that spaces out its own reads must not skip this one.
 */
export type PeriodicRefresh = (signal: AbortSignal, resumes: boolean) => void | Promise<void>

/**
 * Keeps a read surface current while it is on screen.
 *
 * Refreshes at a fixed interval while visible, and once on every return from hidden.
 * A round under way is waited for: the clock starts another beside it after three intervals, and it is aborted after six.
 * A round still out from before the tab was hidden is ended by the return, which reads for itself: it neither holds that
 * one up nor answers after it, and however often the tab is switched, the returns have one round out between them. Only
 * hidden and then visible is a return; a browser that says visible twice asks for no more than the clock would.
 *
 * The rounds belong to this hook, and to one `refresh`: another `refresh`, `enabled` turning false and unmounting end
 * them. Another `intervalMs` only changes the pace, also of a round under way, since what a round reads may change it.
 * So keep `refresh` the same for as long as it reads the same thing, and leave the pace out of it.
 *
 * Why a round was ended is its signal's `reason`. One that had its six intervals in front of the person without an answer
 * ran out of time (`TimeoutError`), which `untilAborted` reports as a failed read. Every other end is a cancellation and
 * says nothing about the server: a return, another `refresh`, the end of the surface, and also the six intervals of a
 * round behind a hidden tab, whose requests the browser may have held up and which the return makes up for.
 *
 * Forward the signal to each request so expired reads release their connections, and take nothing from an aborted one.
 * The promise of `refresh` must cover all it reads: what goes on after it is nobody's to end.
 *
 * `refresh` must be quiet: it is called while the person is looking at the
 * surface, so it must not put a skeleton over what is already drawn.
 */
export function usePeriodicRefresh(refresh: PeriodicRefresh, intervalMs: number, enabled = true): void {
  const pace = useRef(intervalMs)
  const onClock = useRef<() => void>(() => undefined)
  useEffect(() => {
    if (!enabled) return
    const rounds = new Map<AbortController, { order: number; expiry: number }>()
    let latest: { controller: AbortController; startedAt: number } | null = null
    /** Rounds are numbered as they begin: the newest that came to its end, which speaks for those before, and the newest that was cut short. */
    let begun = 0, finished = 0, cutShort = 0
    const end = (controller: AbortController, reason?: DOMException) => {
      window.clearTimeout(rounds.get(controller)?.expiry)
      rounds.delete(controller)
      if (latest?.controller === controller) latest = null
      controller.abort(reason)
    }
    const cut = (controller: AbortController, reason?: DOMException) => { cutShort = Math.max(cutShort, rounds.get(controller)?.order ?? 0); end(controller, reason) }
    /** Hidden since the last return, which is over only when the return has been heard. */
    let away = !isTabShown()
    const read = async (resumes: boolean) => {
      const startedAt = performance.now()
      if (latest && startedAt - latest.startedAt < 3 * pace.current) return
      const controller = new AbortController(), order = ++begun
      latest = { controller, startedAt }
      // Give a slow read time to land even after a retry has started.
      rounds.set(controller, { order, expiry: window.setTimeout(() => cut(controller, away ? undefined : outOfTime()), 6 * pace.current) })
      try {
        await refresh(controller.signal, resumes)
      } finally {
        if (rounds.has(controller)) { finished = Math.max(finished, order); end(controller) }
      }
    }
    const visibilityChanged = () => {
      if (!isTabShown()) { away = true; return }
      if (away) for (const controller of [...rounds.keys()]) cut(controller)
      const resumes = away && cutShort > finished
      away = false
      void read(resumes)
    }
    onClock.current = () => { if (isTabShown()) void read(false) }
    document.addEventListener('visibilitychange', visibilityChanged)
    return () => {
      document.removeEventListener('visibilitychange', visibilityChanged)
      onClock.current = () => undefined
      for (const controller of [...rounds.keys()]) end(controller)
    }
  }, [refresh, enabled])
  useEffect(() => {
    pace.current = intervalMs
    if (!enabled) return
    const clock = window.setInterval(() => onClock.current(), intervalMs)
    return () => window.clearInterval(clock)
  }, [refresh, intervalMs, enabled])
}
