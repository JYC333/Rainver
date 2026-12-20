import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiRequestError } from '../../api/client'

/**
 * Bounded automatic backoff delays (ms) while an open settings dialog waits for a model list.
 * Extends past the Host's 15s × 2 (~30s) capability sampling interval plus probe latency and
 * timer drift (1.5 + 3 + 6 + 12 + 15 + 20 = 57.5s across 6 attempts) without increasing polling density.
 */
export const MODEL_LIST_RECOVERY_DELAYS_MS = [1500, 3000, 6000, 12000, 15000, 20000] as const
const FOCUS_RETRY_COOLDOWN_MS = 1500

/**
 * Distinguishes retryable transport/server hiccups (5xx, 408, 429, network drops)
 * from definitive refusals (401/403/404/409/4xx), which must clear held state.
 */
export function isTransientCatalogReadFailure(error: unknown): boolean {
  if (error instanceof ApiRequestError) {
    return error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500
  }
  return error instanceof TypeError
    && /^(?:FetchEvent\.respondWith received an error: )?(?:Load failed|Failed to fetch|NetworkError when attempting to fetch resource\.?)$/i.test(error.message)
}

export function useBoundedModelListRecovery({
  active,
  needsRecovery,
  identity,
  retry,
  delaysMs = MODEL_LIST_RECOVERY_DELAYS_MS,
}: {
  /** True while the settings dialog is open and recovery is allowed. */
  active: boolean
  /** True while at least one usable native agent has a temporarily unavailable model list. */
  needsRecovery: boolean
  /** Conversation/scope identity; changing it aborts in-flight requests and resets backoff. */
  identity: string
  /** Performs one refresh; receives an AbortSignal cancelled on close or identity change. */
  retry: (signal: AbortSignal) => Promise<void>
  delaysMs?: readonly number[]
}): { retrying: boolean; retryNow: () => void } {
  const [retrying, setRetrying] = useState(false)
  const retryRef = useRef(retry)
  retryRef.current = retry
  const delaysRef = useRef(delaysMs)
  delaysRef.current = delaysMs
  const activeRef = useRef(active)
  activeRef.current = active
  const needsRecoveryRef = useRef(needsRecovery)
  needsRecoveryRef.current = needsRecovery

  const cycleRef = useRef(0)
  const attemptRef = useRef(0)
  const inFlightRef = useRef(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const controllerRef = useRef<AbortController | null>(null)
  const lastFocusRetryAtRef = useRef(0)

  const clearPendingTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  const scheduleNext = useCallback((cycle: number) => {
    clearPendingTimer()
    if (cycleRef.current !== cycle || !activeRef.current || !needsRecoveryRef.current || inFlightRef.current) return
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    const delay = delaysRef.current[attemptRef.current]
    if (delay === undefined) return
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      if (cycleRef.current !== cycle || !activeRef.current || !needsRecoveryRef.current || inFlightRef.current) return
      attemptRef.current += 1
      void execute(cycle)
    }, delay)
  }, [clearPendingTimer])

  const execute = useCallback(async (cycle: number) => {
    if (cycleRef.current !== cycle || !activeRef.current || inFlightRef.current) return
    clearPendingTimer()
    const controller = new AbortController()
    controllerRef.current = controller
    inFlightRef.current = true
    setRetrying(true)
    try {
      await retryRef.current(controller.signal)
    } catch {
      // Transient failures stay quiet; bounded backoff handles follow-up.
    } finally {
      if (controllerRef.current === controller) controllerRef.current = null
      inFlightRef.current = false
      if (cycleRef.current === cycle) {
        setRetrying(false)
        if (activeRef.current && needsRecoveryRef.current) scheduleNext(cycle)
      }
    }
  }, [clearPendingTimer, scheduleNext])

  useEffect(() => {
    const cycle = ++cycleRef.current
    attemptRef.current = 0
    inFlightRef.current = false
    clearPendingTimer()
    controllerRef.current?.abort()
    controllerRef.current = null
    setRetrying(false)
    if (!active || !needsRecovery) return
    scheduleNext(cycle)
    return () => {
      cycleRef.current += 1
      clearPendingTimer()
      controllerRef.current?.abort()
      controllerRef.current = null
      inFlightRef.current = false
      setRetrying(false)
    }
  }, [active, identity, clearPendingTimer, scheduleNext])

  // Start or stop automatic backoff when needsRecovery flips while the dialog stays open.
  useEffect(() => {
    if (!active) return
    const cycle = cycleRef.current
    if (!needsRecovery) {
      clearPendingTimer()
      attemptRef.current = 0
      return
    }
    if (!inFlightRef.current && timerRef.current === null) {
      scheduleNext(cycle)
    }
  }, [active, needsRecovery, clearPendingTimer, scheduleNext])

  // Returning from another tab/window (e.g. after completing Host CLI login) triggers
  // a fresh bounded check with a cooldown so rapid focus events cannot spam.
  useEffect(() => {
    if (!active || !needsRecovery || typeof window === 'undefined') return
    const onReturn = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      if (!activeRef.current || !needsRecoveryRef.current || inFlightRef.current) return
      const now = Date.now()
      if (now - lastFocusRetryAtRef.current < FOCUS_RETRY_COOLDOWN_MS) return
      lastFocusRetryAtRef.current = now
      attemptRef.current = 0
      void execute(cycleRef.current)
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') onReturn()
      else clearPendingTimer()
    }
    window.addEventListener('focus', onReturn)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('focus', onReturn)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [active, needsRecovery, clearPendingTimer, execute])

  const retryNow = useCallback(() => {
    if (!activeRef.current || inFlightRef.current) return
    attemptRef.current = 0
    void execute(cycleRef.current)
  }, [execute])

  return { retrying, retryNow }
}
