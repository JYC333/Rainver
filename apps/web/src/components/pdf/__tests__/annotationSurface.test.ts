import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import type { EventBus, PDFViewer } from 'pdfjs-dist/web/pdf_viewer.mjs'
import { createAnnotationSurface } from '../annotations/annotationSurface'
import { selectByDragging } from '../annotations/dragSelection'
import { letterStops } from '../annotations/textLayer'

describe('what a selection tells of a page whose text is not read yet', () => {
  let ended: AbortController, box: HTMLElement
  beforeEach(() => { vi.useFakeTimers(); ended = new AbortController() })
  afterEach(() => { ended.abort(); box.remove(); vi.useRealTimers() })

  /** One page with one word, whose text the file gives as `getPage` answers. */
  function open(getPage: () => Promise<unknown>) {
    box = document.createElement('div')
    box.innerHTML = '<div class="page" data-page-number="1"><div class="textLayer"><span>Words</span></div></div>'
    document.body.append(box)
    const pdfPage = { getViewport: () => ({ width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800], convertToPdfPoint: (x: number, y: number) => [x, 800 - y] }) }
    const surface = createAnnotationSurface({
      pdf: { getPage } as unknown as PDFDocumentProxy, bus: { on: () => {} } as unknown as EventBus, box, signal: ended.signal, version: 'x',
      viewer: { getPageView: () => ({ div: box.firstElementChild, pdfPage, viewport: { rotation: 0 } }) } as unknown as PDFViewer,
      pageBox: async () => ({ view: [0, 0, 600, 800], rotate: 0, user_unit: 1 }), pageLabel: () => null,
    })
    const told = vi.fn()
    surface.onSelection(told)
    const text = box.querySelector('span')!.firstChild!
    document.getSelection()!.setBaseAndExtent(text, 0, text, 5); document.dispatchEvent(new Event('selectionchange'))
    return told
  }

  it('is that it cannot be marked, when the page cannot be read', async () => {
    const told = open(async () => { throw new Error('offline') })
    await vi.advanceTimersByTimeAsync(200)
    expect(told.mock.calls).toEqual([[null, 'unreadable']])
  })

  it('is nothing of a page that went away meanwhile', async () => {
    let answer!: (page: unknown) => void
    const told = open(() => new Promise(resolve => { answer = resolve }))
    await vi.advanceTimersByTimeAsync(200)
    box.querySelector('.textLayer')!.remove()
    answer({ getTextContent: async () => ({ items: [], styles: {} }) }); await vi.advanceTimersByTimeAsync(200)
    expect(told).not.toHaveBeenCalled()
  })
})

describe('a selection over two pages', () => {
  let ended: AbortController, box: HTMLElement
  beforeEach(() => { vi.useFakeTimers(); ended = new AbortController() })
  afterEach(() => { ended.abort(); box.remove(); vi.useRealTimers() })

  /** A page of one word each, all of it selected from the first word to the last. */
  async function open(words: string[], meanwhile?: () => void) {
    box = document.createElement('div')
    box.innerHTML = words.map((word, index) => `<div class="page" data-page-number="${index + 1}"><div class="textLayer"><span>${word}</span></div></div>`).join('')
    document.body.append(box)
    const [first, last] = [box.querySelector('span')!.firstChild!, [...box.querySelectorAll('span')].at(-1)!]
    const pdfPage = { getViewport: () => ({ width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800], convertToPdfPoint: (x: number, y: number) => [x, 800 - y] }) }
    const item = (str: string) => ({ str, dir: 'ltr', transform: [10, 0, 0, 10, 50, 700], width: 60, height: 10, fontName: 'f', hasEOL: false })
    const surface = createAnnotationSurface({
      pdf: { getPage: async (number: number) => { if (number === 2) meanwhile?.(); return { getTextContent: async () => ({ items: [item(words[number - 1]!)], styles: { f: { ascent: 0.8, descent: -0.2, vertical: false } } }) } } } as unknown as PDFDocumentProxy,
      bus: { on: () => {} } as unknown as EventBus, box, signal: ended.signal, version: 'x',
      viewer: { getPageView: (index: number) => ({ div: box.children[index], pdfPage, viewport: { rotation: 0 } }) } as unknown as PDFViewer,
      pageBox: async () => ({ view: [0, 0, 600, 800], rotate: 0, user_unit: 1 }), pageLabel: () => null,
    })
    const told = vi.fn()
    surface.onSelection(told)
    document.getSelection()!.setBaseAndExtent(first, 0, last, last.childNodes.length); document.dispatchEvent(new Event('selectionchange'))
    await vi.advanceTimersByTimeAsync(200)
    return told
  }
  const pagesOf = (told: ReturnType<typeof vi.fn>) => told.mock.calls.map(([anchor]) => anchor?.parts.map((part: { page_index: number }) => part.page_index) ?? null)

  it('is nothing without one of its pages, not what is left of it', async () => {
    expect(pagesOf(await open(['first', 'second']))).toEqual([[0, 1]])
    ended.abort(); box.remove(); ended = new AbortController()
    expect(pagesOf(await open(['first', 'second'], () => box.querySelector('.textLayer')!.remove()))).toEqual([])
  })

  it('stays when one of its pages is no longer drawn, until the person selects something else', async () => {
    for (const gone of [0, 1]) {
      const told = await open(['first', 'second']), left = box.children[1 - gone]!.querySelector('span')!.firstChild as Text
      box.children[gone]!.querySelector('.textLayer')!.remove(); document.dispatchEvent(new Event('selectionchange'))
      expect(document.getSelection()!.isCollapsed).toBe(false)
      await vi.advanceTimersByTimeAsync(200)
      expect(pagesOf(told), `page ${gone} went`).toEqual([[0, 1]])
      document.getSelection()!.setBaseAndExtent(left, 0, left, left.length); document.dispatchEvent(new Event('selectionchange'))
      await vi.advanceTimersByTimeAsync(200)
      expect(pagesOf(told)).toEqual([[0, 1], [1 - gone]])
      ended.abort(); box.remove(); ended = new AbortController()
    }
  })

  it('ends with the browser\'s when only a page that gave nothing to it is no longer drawn', async () => {
    const told = await open(['first', 'second', ' '])
    expect(pagesOf(told)).toEqual([[0, 1]])
    box.children[2]!.querySelector('.textLayer')!.remove()
    document.getSelection()!.removeAllRanges(); document.dispatchEvent(new Event('selectionchange'))
    await vi.advanceTimersByTimeAsync(200)
    expect(pagesOf(told)).toEqual([[0, 1], null])
  })
})

it('forgets where the lines were when the page is turned upside down during a drag, which keeps its size', () => {
  vi.useFakeTimers()
  const ended = new AbortController(), box = document.createElement('div')
  box.innerHTML = '<div class="page"><div class="textLayer" data-main-rotation="0"><span>Words</span></div></div>'
  document.body.append(box)
  const layer = box.querySelector<HTMLElement>('.textLayer')!, word = box.querySelector('span')!, selection = document.getSelection()!
  box.getBoundingClientRect = layer.getBoundingClientRect = () => new DOMRect(0, 0, 600, 800)
  word.getBoundingClientRect = () => new DOMRect(100, 100, 50, 12)
  const mouse = (type: string, target: EventTarget, clientX: number) => { target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, buttons: 1, clientX, clientY: 105 })); vi.advanceTimersByTime(40) }
  try {
    selectByDragging(box, ended.signal)
    mouse('mousedown', word, 90); mouse('mousemove', window, 160)
    expect(selection.toString()).toBe('Words')
    // Its text runs the other way now, and is the browser's to select.
    layer.dataset.mainRotation = '180'
    mouse('mousemove', window, 90)
    expect(selection.toString()).toBe('Words')
  } finally { ended.abort(); box.remove(); vi.useRealTimers() }
})

it('begins and ends a selection between what a reader takes for letters', () => {
  expect(letterStops('abc')).toEqual([0, 1, 2, 3])
  expect(letterStops('')).toEqual([0])
  // A letter outside the first plane, one with a combining accent, a family of three.
  expect(letterStops('a𝒙b')).toEqual([0, 1, 3, 4])
  expect(letterStops('e\u0301t')).toEqual([0, 2, 3])
  expect(letterStops('👩‍👩‍👧!')).toEqual([0, 8, 9])
})
