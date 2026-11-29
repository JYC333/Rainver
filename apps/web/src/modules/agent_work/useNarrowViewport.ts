import { useSyncExternalStore } from 'react'

/**
 * Below the `md` breakpoint where Agent Work stops showing list and detail side
 * by side: the exact complement of Tailwind's `md` (`width >= 48rem`), so the
 * JS layout and the CSS columns switch at the same width, including fractional
 * and zoomed widths.
 */
export const NARROW_QUERY = '(width < 48rem)'

export const isNarrowViewport = () => typeof window.matchMedia === 'function' && window.matchMedia(NARROW_QUERY).matches
const subscribe = (changed: () => void) => {
  if (typeof window.matchMedia !== 'function') return () => {}
  const media = window.matchMedia(NARROW_QUERY)
  media.addEventListener?.('change', changed)
  return () => media.removeEventListener?.('change', changed)
}

export function useNarrowViewport() { return useSyncExternalStore(subscribe, isNarrowViewport, () => false) }
