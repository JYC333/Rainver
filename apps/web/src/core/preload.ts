/**
 * Fetches code this page is about to show, beside the read it waits for.
 *
 * Skipped offline or when the person asked the browser to save data: a browser
 * keeps a failed module import for the document's lifetime, and the feature
 * would then show the update panel. A failure here is reported by the feature
 * itself if it repeats there.
 */
export function preloadNow(load: () => Promise<unknown>): void {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection
  if (navigator.onLine === false || connection?.saveData) return
  load().catch(() => {})
}

/**
 * The same for code a person is likely to open next, once this page has nothing
 * better to do, so opening it does not wait for the download. Returns a cancel
 * function for an effect.
 */
export function preloadWhenIdle(load: () => Promise<unknown>): () => void {
  const start = () => preloadNow(load)
  if (typeof requestIdleCallback === 'function') {
    const id = requestIdleCallback(start, { timeout: 3000 })
    return () => cancelIdleCallback(id)
  }
  const id = setTimeout(start, 1000)
  return () => clearTimeout(id)
}
