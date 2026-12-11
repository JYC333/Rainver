import { useLayoutEffect, useSyncExternalStore } from 'react'
import { isIPhonePwa, mobileViewportGeometry } from '../../../core/useIPhonePwaViewport'

const subscribe = (changed: () => void) => {
  const media = window.matchMedia?.('(max-width: 1023px)')
  media?.addEventListener?.('change', changed)
  return () => media?.removeEventListener?.('change', changed)
}
const snapshot = () => window.matchMedia?.('(max-width: 1023px)').matches ?? false
export function useMobileBreakpoint() { return useSyncExternalStore(subscribe, snapshot, () => false) }
/** Conversation viewport owner, sharing the iPhone PWA Shell's geometry.
 * Pinch zoom is never interpreted as a keyboard.
 * Like ReaderWorkspace, consume visualViewport resize AND scroll and clean up.
 * The Shell consumes safe areas; consumers must not add another bottom inset.
 */
export function useMobileConversation(enabled: boolean) {
  useLayoutEffect(() => {
    if (!enabled || typeof window.matchMedia !== 'function') return
    const root = document.documentElement
    const media = window.matchMedia('(max-width: 1023px)')
    const viewport = window.visualViewport
    const update = () => {
      root.toggleAttribute('data-mobile-conversation', media.matches)
      const { height, top, overlap } = mobileViewportGeometry(viewport, isIPhonePwa())
      root.style.setProperty('--conversation-visual-top', `${top}px`)
      root.style.setProperty('--conversation-visual-height', height)
      root.style.setProperty('--conversation-keyboard-inset', `${overlap}px`)
    }
    update()
    media.addEventListener?.('change', update)
    window.addEventListener('resize', update)
    viewport?.addEventListener('resize', update)
    viewport?.addEventListener('scroll', update)
    return () => {
      root.removeAttribute('data-mobile-conversation')
      for (const key of ['top', 'height']) root.style.removeProperty(`--conversation-visual-${key}`)
      root.style.removeProperty('--conversation-keyboard-inset')
      media.removeEventListener?.('change', update)
      window.removeEventListener('resize', update)
      viewport?.removeEventListener('resize', update)
      viewport?.removeEventListener('scroll', update)
    }
  }, [enabled])
}

// Direct chats can also be embedded in an already keyboard-sized Work surface.
// Limit the panel to the visible bottom without subtracting the keyboard twice.
export function fitDirectChatViewport(node: HTMLDivElement | null) {
  const viewport = window.visualViewport
  if (!node || !viewport) return
  const update = () => {
    const { keyboard: overlapsKeyboard, top } = mobileViewportGeometry(viewport)
    const keyboard = snapshot() && overlapsKeyboard
    node.toggleAttribute('data-keyboard-visible', keyboard)
    if (keyboard) {
      node.style.setProperty('--direct-visual-top', `${top}px`)
      node.style.maxHeight = `${Math.max(0, top + viewport.height - node.getBoundingClientRect().top)}px`
      node.style.setProperty('--direct-draft-max-height', `${viewport.height * 0.3}px`)
    } else {
      node.style.removeProperty('--direct-visual-top')
      node.style.removeProperty('max-height')
      node.style.removeProperty('--direct-draft-max-height')
    }
  }
  update()
  viewport.addEventListener('resize', update)
  viewport.addEventListener('scroll', update)
  window.addEventListener('resize', update)
  return () => {
    node.removeAttribute('data-keyboard-visible')
    node.style.removeProperty('--direct-visual-top')
    node.style.removeProperty('--direct-draft-max-height')
    node.style.removeProperty('max-height')
    viewport.removeEventListener('resize', update)
    viewport.removeEventListener('scroll', update)
    window.removeEventListener('resize', update)
  }
}
