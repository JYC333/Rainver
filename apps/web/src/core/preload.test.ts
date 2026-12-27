import { afterEach, expect, it, vi } from 'vitest'
import { preloadNow } from './preload'

afterEach(() => { vi.unstubAllGlobals() })

it('fetches ahead, except offline or when the person saves data', () => {
  const load = vi.fn(async () => { throw new Error('gone') })
  vi.stubGlobal('navigator', { onLine: false })
  preloadNow(load)
  vi.stubGlobal('navigator', { onLine: true, connection: { saveData: true } })
  preloadNow(load)
  expect(load).not.toHaveBeenCalled()
  vi.stubGlobal('navigator', { onLine: true })
  // Its failure is nobody's here: the part reports it when it is shown.
  preloadNow(load)
  expect(load).toHaveBeenCalledTimes(1)
})
