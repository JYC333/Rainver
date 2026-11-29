import { useEffect } from 'react'

/**
 * Keeps a read surface current while it is on screen.
 *
 * Refreshes on visibility return and at a fixed interval while visible.
 * Retry after three intervals and abort polling reads after six.
 * Forward the signal to each request so expired reads release their connections.
 *
 * `refresh` must be quiet: it is called while the person is looking at the
 * surface, so it must not put a skeleton over what is already drawn.
 */
export function usePeriodicRefresh(refresh: (signal: AbortSignal) => void | Promise<void>, intervalMs: number, enabled = true): void {
  useEffect(() => {
    if (!enabled) return
    const pending = new Map<AbortController, number>()
    let startedAt: number | null = null
    const refreshWhenVisible = async () => {
      if (document.visibilityState !== 'visible') return
      const now = performance.now()
      if (startedAt !== null && now - startedAt < 3 * intervalMs) return
      startedAt = now
      const controller = new AbortController()
      // Give a slow read time to land even after a retry has started.
      const timeout = window.setTimeout(() => {
        pending.delete(controller)
        controller.abort()
      }, 6 * intervalMs)
      pending.set(controller, timeout)
      try {
        await refresh(controller.signal)
      } finally {
        window.clearTimeout(timeout)
        pending.delete(controller)
        controller.abort()
        if (startedAt === now) startedAt = null
      }
    }
    document.addEventListener('visibilitychange', refreshWhenVisible)
    const interval = window.setInterval(refreshWhenVisible, intervalMs)
    return () => {
      document.removeEventListener('visibilitychange', refreshWhenVisible)
      window.clearInterval(interval)
      for (const [controller, timeout] of pending) {
        window.clearTimeout(timeout)
        controller.abort()
      }
      pending.clear()
    }
  }, [refresh, intervalMs, enabled])
}
