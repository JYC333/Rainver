import { useCallback, useEffect, useRef, useState } from 'react'
import { subscribeNoteChanged } from '../../core/noteEvents'
import { usePeriodicRefresh } from '../../hooks/usePeriodicRefresh'
import { errMsg } from '../../lib/utils'

type Page<T> = { items: T[]; next_offset: number | null }
const pageSize = 40
const maxBatch = 2000

export function useNotePages<T>(read: (offset: number, signal: AbortSignal, limit?: number) => Promise<Page<T>>, keyOf: (row: T) => string, enabled = true, {
  every = 15_000, delay = 0, listen = true,
}: {
  /** How often what is loaded is read again. */
  every?: number
  /** Before the first read, for what is still being typed. */
  delay?: number
  /** Reads again when a note was written. Without it that is the caller's, with `reload`. */
  listen?: boolean
} = {}) {
  const [rows, setRows] = useState<T[]>([])
  const [offset, setOffset] = useState<number | null>(null)
  const [loading, setLoading] = useState(enabled)
  const [moreLoading, setMoreLoading] = useState(false)
  const [error, setError] = useState('')
  const rounds = useRef({ order: 0, loaded: pageSize, whole: false, controller: new AbortController() })
  const refresh = useCallback(async (signal: AbortSignal, from = 0, amount = rounds.current.loaded) => {
    const state = rounds.current
    const order = ++state.order
    const requested = amount
    state.whole = !from
    const items = new Map<string, T>()
    let next: number | null = from
    const current = () => !signal.aborted && rounds.current === state && order === state.order
    try {
      while (next !== null && amount > 0) {
        const limit = Math.min(amount, maxBatch)
        const result: Page<T> = await read(next, signal, limit)
        if (!current()) return
        for (const row of result.items) items.set(keyOf(row), row)
        next = result.next_offset
        amount -= limit
      }
      if (current()) {
        if (from) {
          state.loaded = Math.max(state.loaded, from + requested)
          setRows(previous => [...new Map([...previous.map(row => [keyOf(row), row] as const), ...items]).values()])
        } else setRows([...items.values()])
        setOffset(next)
        setError('')
      }
    } catch (failure) {
      if (current()) setError(errMsg(failure))
    } finally {
      if (current()) { state.whole = false; setLoading(false); setMoreLoading(false) }
    }
  }, [keyOf, read])
  const periodic = useCallback((signal: AbortSignal) => refresh(signal), [refresh])
  usePeriodicRefresh(periodic, every, enabled)
  useEffect(() => {
    const state = { order: 0, loaded: pageSize, whole: false, controller: new AbortController() }
    rounds.current = state
    setRows([]); setOffset(null); setError(''); setLoading(enabled); setMoreLoading(false)
    if (!enabled) return
    const reload = () => void refresh(state.controller.signal)
    const timer = delay ? setTimeout(reload, delay) : reload()
    const dispose = listen ? subscribeNoteChanged(reload) : undefined
    return () => { clearTimeout(timer ?? undefined); state.controller.abort(); dispose?.() }
  }, [enabled, refresh, delay, listen])
  const more = () => {
    if (offset === null) return
    setMoreLoading(true)
    const state = rounds.current
    // What is loaded is being read again: that one goes on further, instead of being given up for the next batch.
    if (state.whole) { state.loaded += pageSize; void refresh(state.controller.signal) }
    else void refresh(state.controller.signal, offset, pageSize)
  }
  const reload = useCallback(() => { if (enabled) void refresh(rounds.current.controller.signal) }, [enabled, refresh])
  return { rows, offset, loading, moreLoading, error, more, reload }
}
