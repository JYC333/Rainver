import { useSyncExternalStore } from 'react'

/** Whether the media query holds now, also after the window changes. False where there is no `matchMedia`. */
export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(notify => {
    const media = window.matchMedia?.(query)
    media?.addEventListener('change', notify)
    return () => media?.removeEventListener('change', notify)
  }, () => window.matchMedia?.(query).matches ?? false, () => false)
}
