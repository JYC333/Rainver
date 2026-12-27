import { useCallback, type RefObject } from 'react'

/**
 * Publish where the open conversation's messages end, so the Shell's floating
 * launchers stay above that line without taking width or height from the
 * input. `data-conversation-seam` is present from `md` while the detail shows
 * both a transcript and an input, and `data-conversation-writing` while the focus
 * is in that input, where they step back. The messages fill what the input leaves, so
 * a growing draft, the divider and the window all resize the transcript. The
 * mutation observer only finds the transcript again when another detail opens.
 *
 * Returns the ref for the detail element, which also fills `detail`. The page
 * mounts that element only once Spaces are read and again after a failed read,
 * so measuring follows the element rather than the page's first render.
 */
export function useConversationSeam(detail: RefObject<HTMLElement | null>) {
  return useCallback((node: HTMLElement) => {
    detail.current = node
    const release = () => { detail.current = null }
    if (typeof ResizeObserver !== 'function' || typeof window.matchMedia !== 'function') return release
    const root = document.documentElement
    const desktop = window.matchMedia('(width >= 48rem)')
    let transcript: Element | null = null
    let input: Element | null = null
    const clear = () => {
      root.removeAttribute('data-conversation-seam')
      root.removeAttribute('data-conversation-writing')
      root.style.removeProperty('--conversation-seam-top')
      root.style.removeProperty('--conversation-seam-right')
    }
    const writing = (focused: EventTarget | null) => {
      root.toggleAttribute('data-conversation-writing', root.hasAttribute('data-conversation-seam') && focused instanceof Node && Boolean(input?.contains(focused)))
    }
    const focusIn = (event: FocusEvent) => writing(event.target)
    const focusOut = (event: FocusEvent) => writing(event.relatedTarget)
    const update = () => {
      const bounds = transcript?.getBoundingClientRect()
      if (!input || !bounds?.width || !desktop.matches) return clear()
      root.setAttribute('data-conversation-seam', '')
      writing(document.activeElement)
      root.style.setProperty('--conversation-seam-top', `${Math.round(bounds.bottom)}px`)
      root.style.setProperty('--conversation-seam-right', `${Math.round(root.clientWidth - node.getBoundingClientRect().right)}px`)
    }
    const resized = new ResizeObserver(update)
    const find = () => {
      const nextTranscript = node.querySelector('[data-conversation-transcript]')
      const nextInput = node.querySelector('[data-conversation-input]')
      // A focused field that is taken away says nothing as it goes.
      if (nextTranscript === transcript && nextInput === input) return writing(document.activeElement)
      if (transcript) resized.unobserve(transcript)
      transcript = nextTranscript
      input = nextInput
      if (transcript) resized.observe(transcript)
      update()
    }
    find()
    const mounted = new MutationObserver(find)
    mounted.observe(node, { childList: true, subtree: true })
    window.addEventListener('resize', update)
    node.addEventListener('focusin', focusIn)
    node.addEventListener('focusout', focusOut)
    return () => {
      node.removeEventListener('focusin', focusIn)
      node.removeEventListener('focusout', focusOut)
      mounted.disconnect()
      resized.disconnect()
      window.removeEventListener('resize', update)
      clear()
      release()
    }
  }, [detail])
}
