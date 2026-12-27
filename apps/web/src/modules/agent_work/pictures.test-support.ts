const watching: MutationObserver[] = []
/**
 * Every different picture of the page from now on, the present one first. What
 * stands on the screen for a moment between two answers is in it too, so a test
 * sees a whole change and not only its end.
 */
export function watchPictures(picture: () => string): string[] {
  const seen = [picture()]
  const observer = new MutationObserver(() => { const now = picture(); if (now !== seen[seen.length - 1]) seen.push(now) })
  observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true })
  watching.push(observer)
  return seen
}
export const stopWatching = () => { for (const observer of watching.splice(0)) observer.disconnect() }
