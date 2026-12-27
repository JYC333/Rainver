import { useCallback, useLayoutEffect, useRef } from 'react'
import { useStickToBottom, type ScrollToBottom } from 'use-stick-to-bottom'

interface Place { element: Element; offset: number }
/** Where someone reads: `at` that scroll position, the innermost place first, then what holds and what follows it. */
interface Reading { places: Place[]; at: number; /** On the way down and near the end, where following begins again. */ rejoins: boolean }

const PROSE = 'p, pre, table, h1, h2, h3, h4, h5, h6'

/**
 * What is at the top of the viewport, from the row down to the paragraph. Not a pixel scrollTop: a divider drag rewraps
 * every reply before it, and what a reply did is put above its text once it has been read. Any of them may be gone by
 * the next layout, so the rows below that are in view stand by.
 */
function placesAt(viewport: Element, content: Element): Place[] {
  const { top, bottom } = viewport.getBoundingClientRect()
  const places: Place[] = []
  const following: Place[] = []
  for (let parent = content; ;) {
    let straddles: Element | undefined
    for (const element of parent.children) {
      const box = element.getBoundingClientRect()
      if (!box.height || box.bottom <= top + 4) continue
      if (parent === content && places.length) {
        // One that was further down than the view comes to its top if nothing before it is left.
        following.push({ element, offset: box.top < bottom ? box.top - top : 0 })
        continue
      }
      places.unshift({ element, offset: box.top - top })
      if (box.top < top) straddles = element
      if (parent !== content) break
    }
    if (!straddles || straddles.matches(PROSE)) return [...places, ...following]
    parent = straddles
  }
}

export function useConversationScroll(key: string | null, ready: boolean) {
  const scrolling = useStickToBottom({ initial: 'instant', resize: 'instant' })
  const { scrollRef, contentRef, scrollToBottom: follow, state, stopScroll } = scrolling
  const positionedKey = useRef<string | null>(null)
  // Set while someone reads above the end. Only they end it, by going there: a transcript that gets shorter does not.
  const reading = useRef<Reading | undefined>(undefined)
  const scrollToBottom = useCallback<ScrollToBottom>(options => {
    if (typeof options !== 'object' || !options.preserveScrollPosition) reading.current = undefined
    return follow(options)
  }, [follow])

  useLayoutEffect(() => {
    if (!ready || !key) {
      positionedKey.current = null
      return
    }
    const viewport = scrollRef.current
    if (!viewport) return
    if (positionedKey.current !== key) {
      positionedKey.current = key
      viewport.scrollTop = viewport.scrollHeight
      void scrollToBottom({ animation: 'instant' })
    }
    const content = contentRef?.current
    if (!content || typeof ResizeObserver === 'undefined') return
    // The browser's own anchoring, which Safari does not have, would move the same content a second time.
    viewport.style.overflowAnchor = 'none'

    // The library follows content growth, but a keyboard, notice or growing
    // composer can make just the viewport smaller. Correct before paint.
    let width = viewport.clientWidth
    let height = content.offsetHeight
    const remember = () => {
      // WebKit may deliver our own scroll after the next layout change.
      // Let the library consume its marker without treating it as a gesture.
      if (width !== viewport.clientWidth || state.scrollTop === state.ignoreScrollToTop) return
      const held = reading.current
      if (held && content.offsetHeight !== height) {
        // The transcript has changed and the observer below has yet to put the reader back. A shorter one may have
        // moved them by itself; else this is their own move, which their place takes part in.
        if (content.offsetHeight < height && state.scrollDifference <= 2) return
        const moved = state.scrollTop - held.at
        reading.current = { ...held, at: state.scrollTop, places: held.places.map(place => ({ ...place, offset: place.offset - moved })) }
        return
      }
      const up = state.scrollTop < (state.lastScrollTop ?? 0)
      if (state.scrollDifference <= 2) {
        reading.current = undefined
        // A growing viewport can clamp scrollTop down to the new end.
        // Mark this as a layout adjustment before the library handles it.
        if (state.isAtBottom && state.scrollDifference <= 0 && up) state.scrollTop = state.targetScrollTop
        return
      }
      // A scroll event precedes the library's deferred escape detection.
      if (state.isAtBottom && !state.animation && up) stopScroll()
      if (!state.isAtBottom) reading.current = { places: placesAt(viewport, content), at: state.scrollTop, rejoins: !up && state.isNearBottom }
    }
    /** Puts the reader back where they were. The end of the transcript may be as near as it gets. */
    const restore = (held: Reading) => {
      const place = held.places.find(({ element }) => element.isConnected && element.getBoundingClientRect().height)
      if (!place) return
      const box = place.element.getBoundingClientRect()
      const shift = box.top - viewport.getBoundingClientRect().top - Math.max(place.offset, 5 - box.height)
      if (Math.abs(shift) >= 1) state.scrollTop += shift
      held.at = state.scrollTop
    }
    const observer = new ResizeObserver(() => {
      width = viewport.clientWidth
      height = content.offsetHeight
      const held = reading.current
      if (held && !(held.rejoins && state.isAtBottom)) {
        restore(held)
        // Shorter content can leave the end near, which the library takes for having gone there.
        if (!state.isAtBottom) return
        if (state.scrollDifference > 2) { stopScroll(); return }
      }
      if (state.isAtBottom) {
        reading.current = undefined
        if (state.scrollDifference > 0) state.scrollTop = state.targetScrollTop
      }
    })
    viewport.addEventListener('scroll', remember, { passive: true, capture: true })
    observer.observe(viewport)
    observer.observe(content)
    return () => {
      observer.disconnect()
      viewport.removeEventListener('scroll', remember, true)
    }
  }, [key, ready, scrollRef, contentRef, scrollToBottom, state, stopScroll])

  return { ...scrolling, scrollToBottom }
}
