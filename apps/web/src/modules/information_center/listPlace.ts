import { useEffect, useLayoutEffect, useRef } from 'react'

/**
 * The element that scrolls this list: the workspace's own scroll root (`main[data-scroll-root]` in the Shell), else the
 * nearest ancestor styled to scroll vertically, else the document. Chosen by what the element is, not by whether it
 * overflows right now: before the list's first asynchronous page arrives nothing overflows yet, and binding the window
 * then would miss every later scroll of the real workspace.
 */
export function scrollerOf(element: HTMLElement | null): HTMLElement {
  const marked = element?.closest<HTMLElement>('[data-scroll-root]')
  if (marked) return marked
  for (let node = element?.parentElement; node; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY
    if (overflow === 'auto' || overflow === 'scroll') return node
  }
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement
}

const STORE = 'rainver:information-place:'
type Place = { top: number; pages: number }

/** The place last left for `key` in this tab (session only), or null. */
export function savedPlace(key: string): Place | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(STORE + key) ?? 'null') as Place | null
    return value && Number.isFinite(value.top) && Number.isInteger(value.pages) && value.pages >= 1 ? value : null
  } catch { return null }
}

/**
 * Keeps a list's place across leaving the page (Read, a topic page) and coming back with Back: on leaving it records
 * the scroll position and how many pages were open for `key` (view and filters, from the address); once the returning
 * list is `ready`, it scrolls back there. Only position is stored, never content: the list is always re-read.
 */
export function useListPlace(root: React.RefObject<HTMLElement | null>, key: string, ready: boolean, pages: () => number) {
  const top = useRef(0)
  const keyRef = useRef(key)
  keyRef.current = key
  const pagesRef = useRef(pages)
  pagesRef.current = pages
  const restoreFor = useRef<string | null>(key)
  useLayoutEffect(() => {
    const scroller = scrollerOf(root.current)
    const target: HTMLElement | Window = scroller === document.scrollingElement ? window : scroller
    const onScroll = () => { top.current = scroller.scrollTop }
    target.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      target.removeEventListener('scroll', onScroll)
      try { sessionStorage.setItem(STORE + keyRef.current, JSON.stringify({ top: top.current, pages: pagesRef.current() })) } catch { /* storage unavailable: nothing kept */ }
    }
  }, [root])
  useEffect(() => {
    // Only the place the page was opened with is restored; a filter changed here starts at the top.
    if (key !== restoreFor.current) { restoreFor.current = null; return }
    if (!ready) return
    restoreFor.current = null
    const place = savedPlace(key)
    if (!place?.top) return
    // The re-read pages may still be laying out (or loading images) when `ready` turns true: keep trying for a short,
    // bounded time until the list is tall enough to reach the place, and stop as soon as the person scrolls themselves.
    let frame = 0
    let tries = 0
    const scroller = scrollerOf(root.current)
    const userScrolled = () => { tries = Number.POSITIVE_INFINITY }
    scroller.addEventListener('wheel', userScrolled, { passive: true })
    scroller.addEventListener('touchmove', userScrolled, { passive: true })
    const apply = () => {
      if (tries === Number.POSITIVE_INFINITY) return
      scroller.scrollTop = place.top
      top.current = scroller.scrollTop
      if (Math.abs(scroller.scrollTop - place.top) > 1 && ++tries < 60) frame = requestAnimationFrame(apply)
    }
    frame = requestAnimationFrame(apply)
    return () => {
      cancelAnimationFrame(frame)
      scroller.removeEventListener('wheel', userScrolled)
      scroller.removeEventListener('touchmove', userScrolled)
    }
  }, [key, ready, root])
}
