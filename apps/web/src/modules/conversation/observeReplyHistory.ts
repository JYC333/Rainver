import type { RoomMessage, Run } from '../../types/api'

/**
 * Keep status, failures, unanswered turns and the tail eager. Older successful
 * replies already have their prose. Fetch the fold as it approaches the reader.
 * A reply with no visible row (e.g. grouped work) must still be accounted for.
 */
export function observeReplyHistory(
  viewport: HTMLElement | null,
  messages: readonly RoomMessage[],
  runs: Record<string, Run>,
  read: (run: Run) => void,
) {
  const tail = 10
  const deferred = new Map<Element, Run>()
  const lazy = new Set<string>()
  if (viewport && typeof IntersectionObserver !== 'undefined' && messages.length > tail) {
    const older = new Map(messages.slice(0, -tail).map(message => [message.id, message]))
    const recent = new Set(messages.slice(-tail).map(message => message.run_id))
    for (const row of viewport.querySelectorAll<HTMLElement>('[data-message-id]')) {
      const message = older.get(row.dataset.messageId!)
      const run = message?.role === 'assistant' && message.run_id ? runs[message.run_id] : undefined
      if (!run || run.status !== 'succeeded' || recent.has(run.id)) continue
      deferred.set(row, run)
      lazy.add(run.id)
    }
  }
  for (const run of Object.values(runs)) if (!lazy.has(run.id)) read(run)
  if (!deferred.size) return
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const run = deferred.get(entry.target)
      if (!entry.isIntersecting || !run) continue
      observer.unobserve(entry.target)
      deferred.delete(entry.target)
      read(run)
    }
  }, { root: viewport, rootMargin: '400px 0px' })
  for (const row of deferred.keys()) observer.observe(row)
  return () => { deferred.clear(); observer.disconnect() }
}
