/** A hidden tab reads nothing by itself: what it leaves is read when it returns. */
export const isTabShown = () => document.visibilityState === 'visible'

/** A browser says both within one switch of tabs, in either order. */
const ONE_RETURN_MS = 1000

/**
 * Calls back once when this tab is back in front of the person: shown again,
 * or its window focused. What a hidden tab did not read is read then.
 */
export function onTabReturn(back: () => void): () => void {
  let last: { type: string; at: number } | undefined
  const returned = ({ type }: Event) => {
    if (!isTabShown()) return
    const at = performance.now()
    if (last && last.type !== type && at - last.at < ONE_RETURN_MS) { last = undefined; return }
    last = { type, at }
    back()
  }
  document.addEventListener('visibilitychange', returned)
  window.addEventListener('focus', returned)
  return () => {
    document.removeEventListener('visibilitychange', returned)
    window.removeEventListener('focus', returned)
  }
}
