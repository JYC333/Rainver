// A tab activation can dispatch both events, even after a fast read has finished.
export function subscribeNotePreviewForeground(refresh: () => void) {
  let lastType: string | undefined
  let lastAt = -Infinity
  function foreground(event: Event) {
    const now = performance.now()
    if (document.visibilityState === 'hidden') {
      lastType = undefined
      refresh()
    } else if (lastType === event.type || now - lastAt >= 250 || !lastType) {
      lastAt = now
      lastType = event.type
      refresh()
    }
  }
  const events = ['focus', 'pageshow'] as const
  for (const event of events) window.addEventListener(event, foreground)
  document.addEventListener('visibilitychange', foreground)
  return () => {
    for (const event of events) window.removeEventListener(event, foreground)
    document.removeEventListener('visibilitychange', foreground)
  }
}
