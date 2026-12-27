import { useSyncExternalStore } from 'react'

function dayKey(date: Date): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part, index) => String(part).padStart(index === 0 ? 4 : 2, '0')).join('-')
}

export function localWeek(day: string) {
  const start = new Date(`${day}T00:00:00`)
  start.setDate(start.getDate() - (start.getDay() + 6) % 7)
  const end = new Date(start)
  end.setDate(end.getDate() + 7)
  return { start, end, key: dayKey(start) }
}

/** No event says that the reader's time zone changed, so an open page looks this often. */
const ZONE_CHECK_MS = 60_000

const listeners = new Set<() => void>()
let held = ''
let timer: ReturnType<typeof setTimeout> | undefined

const readClock = () => `${dayKey(new Date())} ${Intl.DateTimeFormat().resolvedOptions().timeZone}`
/** Nothing keeps the held reading current while nobody listens. */
const clock = () => listeners.size ? held : (held = readClock())
const day = () => clock().split(' ')[0]!

function refresh() {
  clearTimeout(timer)
  const now = new Date()
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
  timer = setTimeout(refresh, Math.min(ZONE_CHECK_MS, midnight.getTime() - now.getTime()))
  const read = readClock()
  if (read === held) return
  held = read
  for (const listener of [...listeners]) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  if (listeners.size === 1) {
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    refresh()
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size) return
    clearTimeout(timer)
    window.removeEventListener('focus', refresh)
    document.removeEventListener('visibilitychange', refresh)
  }
}

/**
 * What every date on screen is written against: the reader's calendar day and
 * time zone, as one value that changes only when either does. One timer serves
 * the page. Memoized rows take it as an input, so "yesterday" and a clock time
 * stay right in a conversation where nothing else changes.
 */
export function useLocalClock(): string {
  return useSyncExternalStore(subscribe, clock)
}

/** The reader's calendar day, `YYYY-MM-DD`. */
export function useLocalDay(): string {
  return useSyncExternalStore(subscribe, day)
}
