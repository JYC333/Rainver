import { useEffect, useState, type RefObject } from 'react'

function visibleHeight(): number {
  if (typeof window === 'undefined') return 800
  return Math.round(window.visualViewport?.height ?? window.innerHeight)
}

/**
 * Tag rows and total height the activity strip may use, from the visible
 * viewport height. The visual viewport shrinks for a phone's soft keyboard
 * while the layout viewport does not, so this follows it rather than a media
 * query: three rows normally, fewer when short, so the composer stays reachable.
 */
export function useActivityStripFit(): { rows: number; maxHeight: number } {
  const [height, setHeight] = useState(visibleHeight)
  useEffect(() => {
    const update = () => setHeight(visibleHeight())
    const viewport = window.visualViewport
    viewport?.addEventListener('resize', update)
    window.addEventListener('resize', update)
    update()
    return () => {
      viewport?.removeEventListener('resize', update)
      window.removeEventListener('resize', update)
    }
  }, [])
  const rows = height < 440 ? 1 : height < 640 ? 2 : 3
  return { rows, maxHeight: Math.max(88, Math.floor(height * 0.35)) }
}

/** Whether a bounded scroll region has content hidden below its fold. */
export function useOverflowBelow(ref: RefObject<HTMLElement | null>, contentKey: unknown): boolean {
  const [below, setBelow] = useState(false)
  useEffect(() => {
    const element = ref.current
    if (!element) {
      setBelow(false)
      return
    }
    const update = () => setBelow(element.scrollHeight - element.scrollTop - element.clientHeight > 1)
    update()
    element.addEventListener('scroll', update, { passive: true })
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
    observer?.observe(element)
    return () => {
      element.removeEventListener('scroll', update)
      observer?.disconnect()
    }
  }, [ref, contentKey])
  return below
}
