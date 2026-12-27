import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import type { EventBus, PDFViewer } from 'pdfjs-dist/web/pdf_viewer.mjs'
import { createSurface } from '../pdfSurface'

let ended: AbortController
beforeEach(() => { ended = new AbortController() })
afterEach(() => { ended.abort() })

/** Three pages, of which each is read when `read` says so. As in pdf.js, no place is told while none is in view. */
function open({ inView = true, toldOnTheWay = false } = {}) {
  const box = document.createElement('div'), page = { div: document.createElement('div') }
  let read!: () => void
  const waiting = new Promise<void>(resolve => { read = resolve })
  let tell = (_event: object) => {}
  const bus = { on: (name: string, listener: typeof tell) => { if (name === 'updateviewarea') tell = listener } }
  const viewer = { currentPageNumber: 1, currentScale: 1, getPageView: () => page, scrollPageIntoView: vi.fn(() => { if (toldOnTheWay) tell({ location: { pageNumber: 3, left: 0, top: 400 } }) }), update: vi.fn(() => { if (inView) tell({ location: { pageNumber: 3, left: 0, top: 400 } }) }) }
  const surface = createSurface({
    pdf: { numPages: 3, getPageLabels: async () => null, getPage: async () => { await waiting; return { view: [0, 0, 600, 800] } } } as unknown as PDFDocumentProxy,
    viewer: viewer as unknown as PDFViewer, bus: bus as unknown as EventBus, box, version: 'x', signal: ended.signal, openFind: () => {}, toggleOutline: () => {},
  })
  return { box, surface, viewer, page, read }
}

it('goes nowhere when the person moved the pages while the page was still read', async () => {
  for (const move of ['wheel', 'pointerdown', 'keydown']) {
    const { box, surface, viewer, read } = open(), going = surface.goTo({ page_index: 2, x: 0, y: 400 })
    box.dispatchEvent(new Event(move)); read()
    expect(await going, move).toBe(false)
    expect(viewer.scrollPageIntoView, move).not.toHaveBeenCalled()
  }
})

it('goes there when nobody moved', async () => {
  const { surface, viewer, read } = open(), going = surface.goTo({ page_index: 2, x: 0, y: 400 })
  read()
  expect(await going).toBe(true)
  expect(surface.place()).toMatchObject({ page_index: 2, y: 400 })
  expect(viewer.scrollPageIntoView).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pageNumber: 3 }))
})

it('gets nowhere while no page is in view, and makes up no place', async () => {
  const { surface, read } = open({ inView: false }); read()
  expect([await surface.goTo({ page_index: 2, x: 0, y: 400 }), await surface.goTo({ page_index: 1 })]).toEqual([false, false])
  expect(surface.place()).toBeNull()
})

it('has arrived, and holds the jump, when the viewer told the place while it went there and not again after', async () => {
  vi.useFakeTimers()
  try {
    const { surface, viewer, page, read } = open({ inView: false, toldOnTheWay: true }); read()
    expect(await surface.goTo({ page_index: 2, x: 0, y: 400 })).toBe(true)
    Object.defineProperty(page.div, 'offsetTop', { value: 500 }); await vi.advanceTimersByTimeAsync(1000)
    expect(viewer.scrollPageIntoView).toHaveBeenCalledTimes(2)
  } finally { vi.useRealTimers() }
})

it('takes nobody anywhere later when it got nowhere, but holds a jump that arrived while pages above get their size', async () => {
  for (const [inView, jumps] of [[false, 1], [true, 2]] as const) {
    vi.useFakeTimers()
    try {
      const { surface, viewer, page, read } = open({ inView }); read()
      expect(await surface.goTo({ page_index: 2, x: 0, y: 400 })).toBe(inView)
      Object.defineProperty(page.div, 'offsetTop', { value: 500 }); await vi.advanceTimersByTimeAsync(1000)
      expect(viewer.scrollPageIntoView).toHaveBeenCalledTimes(jumps)
    } finally { vi.useRealTimers() }
  }
})
