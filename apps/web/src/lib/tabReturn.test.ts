import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { onTabReturn } from './tabReturn'

let visibility = 'visible'
const show = (state: string) => { visibility = state; document.dispatchEvent(new Event('visibilitychange')) }
const focus = () => { window.dispatchEvent(new Event('focus')) }
beforeEach(() => { vi.useFakeTimers(); visibility = 'visible'; Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility }) })
afterEach(() => { vi.useRealTimers(); Reflect.deleteProperty(document, 'visibilityState') })

it('takes the two events of one switch of tabs as one return, and each later focus as its own', () => {
  const back = vi.fn(), stop = onTabReturn(back)
  show('hidden'); expect(back).not.toHaveBeenCalled()
  show('visible'); vi.advanceTimersByTime(5); focus()
  expect(back).toHaveBeenCalledTimes(1)
  // Another window was in front, twice.
  focus(); focus()
  expect(back).toHaveBeenCalledTimes(3)
  vi.advanceTimersByTime(2000); show('hidden'); focus()
  expect(back).toHaveBeenCalledTimes(3)
  show('visible'); vi.advanceTimersByTime(2000); focus()
  expect(back).toHaveBeenCalledTimes(5)
  stop(); focus(); expect(back).toHaveBeenCalledTimes(5)
})
