import '@testing-library/jest-dom/vitest'
import { afterEach, beforeEach, vi } from 'vitest'
import { cleanup, configure } from '@testing-library/react'
// Components render with every UI string, as they do in the signed-in app
// (AuthenticatedApp installs the full set; the boot chunk has the sign-in subset).
import { installAuthenticatedLocale } from '../i18n'
import { translationResources } from '../i18n/resources'
installAuthenticatedLocale('en', translationResources.en)
installAuthenticatedLocale('zh-CN', translationResources['zh-CN'])
import { clearConversationPageCache } from '../lib/conversationPageCache'

// A page can still be on its Suspense fallback because the lazy chunk has
// not finished transforming. Under parallel load that can take well over
// five seconds for a page that renders instantly on its own. Do not treat
// that wait as a stuck test. Vitest runtime limits are disabled; the operator
// or CI cancels a run that cannot finish.
// DOM waits remain functional checks. `maxTestMs` in perf-budget.json is an
// independent advisory measurement and never changes this wait's result.
configure({ asyncUtilTimeout: 15000 })

// jsdom has no foreground window. Model an active document unless the test
// explicitly changes focus.
beforeEach(() => { vi.spyOn(document, 'hasFocus').mockReturnValue(true) })

// Pure-logic test files opt out of jsdom with `@vitest-environment node`;
// the DOM shims and the per-test DOM cleanup only apply where a DOM exists.
if (typeof document !== 'undefined') {
  if (!document.elementFromPoint) {
    document.elementFromPoint = () => document.body
  }

  if (!Range.prototype.getClientRects) {
    Range.prototype.getClientRects = () => [] as unknown as DOMRectList
  }

  if (!Range.prototype.getBoundingClientRect) {
    Range.prototype.getBoundingClientRect = () => new DOMRect()
  }

  if (!HTMLElement.prototype.getClientRects) {
    HTMLElement.prototype.getClientRects = () => [] as unknown as DOMRectList
  }

  if (!HTMLElement.prototype.getBoundingClientRect) {
    HTMLElement.prototype.getBoundingClientRect = () => new DOMRect()
  }

  // jsdom has no ResizeObserver, and the conversation view's stick-to-bottom
  // scrolling constructs one on mount. Do not leave it undefined. Every
  // conversation surface fails to render.
  //
  // It reports once on `observe`, rather than never, so a component that
  // sizes itself from the observer sees the same first callback it would in a
  // browser. Nothing currently depends on that — both existing consumers
  // measure explicitly as well — but a silent observer is a stub that quietly
  // disagrees with the environment it stands in for.
  if (!('ResizeObserver' in globalThis)) {
    class TestResizeObserver implements ResizeObserver {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(target: Element): void {
        const box = { inlineSize: 0, blockSize: 0 } as ResizeObserverSize
        this.callback([{
          target,
          contentRect: target.getBoundingClientRect(),
          borderBoxSize: [box], contentBoxSize: [box], devicePixelContentBoxSize: [box],
        }], this)
      }
      unobserve(): void {}
      disconnect(): void {}
    }
    globalThis.ResizeObserver = TestResizeObserver
  }
}

afterEach(() => {
  if (typeof document === 'undefined') return
  cleanup()
  localStorage.clear()
  // Tab memory, like storage, starts empty for each test.
  clearConversationPageCache()
})
