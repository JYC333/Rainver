import { act } from '@testing-library/react'
import { vi } from 'vitest'

/** jsdom lays nothing out: the end of a list is near when the test says so. */
export function stubScrollToEnd() {
  const waiting = new Set<() => void>()
  vi.stubGlobal('IntersectionObserver', class {
    private readonly near: () => void
    constructor(seen: (entries: { isIntersecting: boolean }[]) => void) { this.near = () => seen([{ isIntersecting: true }]) }
    observe() { waiting.add(this.near) }
    disconnect() { waiting.delete(this.near) }
  })
  return { waiting: () => waiting.size, scrollToEnd: () => act(async () => { for (const near of [...waiting]) near() }) }
}
