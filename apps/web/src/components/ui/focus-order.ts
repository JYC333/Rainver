/** Elements that can be in the Tab order (those with a negative tabindex are filtered out by `tabStops`). */
const TABBABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]'

/**
 * The Tab stops inside `root`, in document order. Radix's focus guards (invisible
 * stops it adds at the page's edges while a popover is open, removed when it
 * closes) are not controls, so they are left out.
 */
export function tabStops(root: ParentNode): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(TABBABLE)).filter(element => element.tabIndex >= 0 && !element.hasAttribute('data-radix-focus-guard'))
}

/**
 * Moves focus to the Tab stop after (1) or before (-1) `anchor` in the page,
 * skipping everything inside `exclude` (an open menu). A popup that leaves on
 * Tab uses this so focus continues from its trigger's place in the page: the
 * browser's own next stop would be inside the popup or, for a portaled one,
 * the end of the document. Within a dialog, the dialog is the page. Hidden or
 * inert candidates refuse focus and are skipped. Returns whether focus moved,
 * so a caller with no control on that side can keep focus on its trigger.
 */
export function focusBeside(anchor: HTMLElement, direction: 1 | -1, exclude?: Element | null): boolean {
  const scope: ParentNode = anchor.closest('[role="dialog"]') ?? document
  const candidates = tabStops(scope).filter(element => !exclude?.contains(element))
  const index = candidates.indexOf(anchor)
  const ordered = direction === 1 ? candidates.slice(index + 1) : candidates.slice(0, index).reverse()
  for (const element of ordered) {
    element.focus()
    if (document.activeElement === element) return true
  }
  return false
}
