import { useEffect, useLayoutEffect, useRef } from 'react'

function shown(element: Element): boolean {
  return element.isConnected && element.getClientRects().length > 0
}

/** Whether keyboard focus no longer rests on a shown element: it was removed, hidden or released to the body. */
function focusLost(): boolean {
  const active = document.activeElement
  return !active || active === document.body || !shown(active)
}

/** Focuses the first shown, focusable element for the candidates; true when one took focus. */
export function focusFirst(candidates: Array<Element | null | undefined>): boolean {
  for (const candidate of candidates) {
    const target = candidate?.matches('button,a,[tabindex]') ? candidate : candidate?.querySelector('button,a,[tabindex]')
    if (!(target instanceof HTMLElement) || !shown(target)) continue
    // A disabled control refuses focus; the next candidate is tried.
    target.focus({ preventScroll: true })
    if (document.activeElement === target) return true
  }
  return false
}

/**
 * Hands focus over when a layout switch removes or hides the focused control.
 *
 * `pick` names the controls this owner can restore (null for any other
 * element). When `layout` changes and the last picked control is gone while
 * focus fell to the body, `restore` receives its name to focus the matching
 * control of the new layout or a fallback. Focus that survived the switch, or
 * that the person moved elsewhere (including releasing it by clicking empty
 * space), is left alone.
 */
export function useFocusHandoff(layout: string, pick: (element: Element) => string | null, restore: (name: string) => void) {
  const last = useRef<{ name: string; element: Element } | null>(null)
  const pickRef = useRef(pick)
  const restoreRef = useRef(restore)
  useLayoutEffect(() => {
    pickRef.current = pick
    restoreRef.current = restore
  })
  useEffect(() => {
    const focusin = (event: FocusEvent) => {
      const element = event.target instanceof Element ? event.target : null
      const name = element && pickRef.current(element)
      last.current = element && name ? { name, element } : null
    }
    const focusout = (event: FocusEvent) => {
      // Focus moving to another element is decided by its focusin. Focus
      // released while the control stays shown was the person's choice;
      // a removed or hidden control keeps its name for the handoff.
      if (event.relatedTarget) return
      const element = event.target
      requestAnimationFrame(() => {
        if (last.current?.element === element && element instanceof Element && shown(element) && document.activeElement !== element) last.current = null
      })
    }
    document.addEventListener('focusin', focusin)
    document.addEventListener('focusout', focusout)
    return () => {
      document.removeEventListener('focusin', focusin)
      document.removeEventListener('focusout', focusout)
    }
  }, [])
  useLayoutEffect(() => {
    const previous = last.current
    if (!previous || shown(previous.element) || !focusLost()) return
    last.current = null
    restoreRef.current(previous.name)
  }, [layout])
}
