import { useEffect, useRef } from 'react'
import { useAppTranslation } from '../../i18n'

/** What scrolls the element: the margin of an observer counts only from its own root. */
function scrollerOf(element: HTMLElement) {
  for (let at = element.parentElement; at; at = at.parentElement) if (/auto|scroll/.test(getComputedStyle(at).overflowY)) return at
  return null
}

/** The end of a list that has more: the next batch is read as the person comes near it. Left out once all is there, and while a read failed. */
export function NotesMore({ more, busy, shown }: {
  more: () => void
  /** A batch is on its way, or must wait. */
  busy: boolean
  /** How many rows stand above. A batch too short to push the end away asks for the next. */
  shown: number
}) {
  const { t } = useAppTranslation()
  const end = useRef<HTMLParagraphElement>(null)
  const latest = useRef(more); latest.current = more
  useEffect(() => {
    if (busy || !end.current || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return
      observer.disconnect()
      latest.current()
    }, { root: scrollerOf(end.current), rootMargin: '600px 0px' })
    observer.observe(end.current)
    return () => observer.disconnect()
  }, [busy, shown])
  return <p ref={end} role="status" className="min-h-9 p-2 text-center text-xs text-muted-foreground">{busy && t('knowledge_ui.mine.loading')}</p>
}
