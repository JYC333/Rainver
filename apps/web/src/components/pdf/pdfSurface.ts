import type { PDFDocumentProxy } from 'pdfjs-dist'
import type { EventBus, PDFViewer } from 'pdfjs-dist/web/pdf_viewer.mjs'
import { createAnnotationSurface, type AnnotationSurface } from './annotations/annotationSurface'

/** A rectangle in the user space of a page. */
export type PdfRect = [x1: number, y1: number, x2: number, y2: number]
export interface PdfPageBox { view: PdfRect; rotate: 0 | 90 | 180 | 270; user_unit: number }
export interface PdfPlace {
  /** The page at the top of the window, and the point of it in the top left corner. */
  page_index: number
  x: number
  y: number
  /** How much of the document lies above the bottom of the window, from 0 to 1. */
  progress: number
}

/**
 * One open document, for what a host builds around the viewer. It ends with that document: afterwards every call does
 * nothing, and `place` keeps the last place.
 */
export interface PdfSurface extends AnnotationSurface {
  readonly pageCount: number
  pageBox(pageIndex: number): Promise<PdfPageBox>
  /** The page's own label, such as "iv", if the file has labels. */
  pageLabel(pageIndex: number): string | null
  /** Tells whether it got there, and `place` with it: not when the page cannot be read, no page is in view, or another call or the person's own move came first. */
  goTo(place: { page_index: number; rect?: PdfRect; x?: number; y?: number }): Promise<boolean>
  /** Puts the keyboard back into the pages. */
  focus(): void
  /** Where the pages are, as pdf.js told it last; null until it has. */
  place(): PdfPlace | null
  /** Tells the page that fills most of the window, which the page field names: now, and whenever it is another. */
  onCurrentPage(listener: (pageIndex: number) => void): () => void
  onPlace(listener: (place: PdfPlace) => void): () => void
  openFind(): void
  toggleOutline(): void
}

/** How long a jump is held to its place while pages above it get their real size, in milliseconds. */
const HOLD = 3000
/** Space left above a place that was jumped to, in CSS pixels. */
const MARGIN = 24

export function createSurface({ pdf, viewer, bus, box, signal, version, openFind, toggleOutline }: {
  pdf: PDFDocumentProxy; viewer: PDFViewer; bus: EventBus; box: HTMLElement; version: string
  signal: AbortSignal; openFind: () => void; toggleOutline: () => void
}): PdfSurface {
  const listeners = new Set<(place: PdfPlace) => void>()
  let labels: string[] | null = null
  let last: PdfPlace | null = null, told = 0
  signal.addEventListener('abort', () => listeners.clear(), { once: true })
  void pdf.getPageLabels().then(found => { labels = found }, () => {})

  const progressFrom = (first: number) => {
    const bottom = box.getBoundingClientRect().top + box.clientTop + box.clientHeight
    let index = first, share = 0
    for (; index < pdf.numPages; index++) {
      const page = (viewer.getPageView(index) as { div: HTMLElement } | undefined)?.div.getBoundingClientRect()
      if (!page || page.top >= bottom) { index--; share = 1; break }
      share = page.height ? Math.min(1, (bottom - page.top) / page.height) : 0
      if (share < 1) break
    }
    return Math.max(0, Math.min(1, (Math.min(index, pdf.numPages - 1) + share) / pdf.numPages))
  }
  bus.on('updateviewarea', ({ location }: { location?: { pageNumber: number; left: number; top: number } }) => {
    if (!location) return
    last = { page_index: location.pageNumber - 1, x: location.left, y: location.top, progress: progressFrom(location.pageNumber - 1) }
    told++
    for (const listener of listeners) listener(last)
  }, { signal })

  const pageBox = async (pageIndex: number): Promise<PdfPageBox> => {
    const page = await pdf.getPage(pageIndex + 1)
    return { view: [...page.view] as PdfRect, rotate: page.rotate as PdfPageBox['rotate'], user_unit: page.userUnit }
  }
  const pageLabel = (pageIndex: number) => labels?.[pageIndex] ?? null
  // pdf.js learns the size of a page when it first reads it, and not every browser keeps the place when pages above it grow.
  let hold = 0, jumps = 0
  const jump = (pageNumber: number, go: () => void) => {
    const page = (viewer.getPageView(pageNumber - 1) as { div: HTMLElement }).div, until = performance.now() + HOLD
    let top = page.offsetTop
    const before = told
    window.clearInterval(hold); go()
    hold = window.setInterval(() => {
      if (performance.now() > until) window.clearInterval(hold)
      else if (page.offsetTop !== top) { top = page.offsetTop; go() }
    }, 50)
    return before
  }
  // Whoever moves the pages is not taken elsewhere by a jump that still waits for its page.
  const letGo = () => { jumps++; window.clearInterval(hold) }
  /** Once there, the viewer tells it at once and not with the next frame, so that `place` is where the jump led when it is over. It tells nothing while no page is in view: then nobody got anywhere, and nobody is taken there later. What it told while it went there counts too, so `before` is from before the jump. */
  const arrive = (before: number) => {
    viewer.update()
    if (told === before) window.clearInterval(hold)
    return told !== before
  }
  for (const moved of ['wheel', 'pointerdown', 'keydown'] as const) box.addEventListener(moved, letGo, { passive: true, capture: true, signal })
  signal.addEventListener('abort', letGo, { once: true })
  return {
    ...createAnnotationSurface({ pdf, viewer, bus, box, signal, version, pageBox, pageLabel }),
    pageCount: pdf.numPages, pageBox, pageLabel,
    async goTo({ page_index, rect, x, y }) {
      if (signal.aborted) return false
      const mine = ++jumps, pageNumber = Math.max(1, Math.min(page_index + 1, pdf.numPages))
      if (!rect && x === undefined && y === undefined) return arrive(jump(pageNumber, () => { viewer.currentPageNumber = pageNumber }))
      return pdf.getPage(pageNumber).then(page => {
        if (signal.aborted || mine !== jumps) return false
        let [left, top] = [x ?? page.view[0]!, y ?? page.view[3]!]
        if (rect) {
          // The corner that is at the top left as the page is shown, which a turned page has elsewhere.
          const shown = page.getViewport({ scale: viewer.currentScale * 96 / 72 })
          const [ax, ay] = shown.convertToViewportPoint(rect[0], rect[1]) as [number, number]
          const [bx, by] = shown.convertToViewportPoint(rect[2], rect[3]) as [number, number]
          ;[left, top] = shown.convertToPdfPoint(Math.max(0, Math.min(ax, bx) - MARGIN), Math.max(0, Math.min(ay, by) - MARGIN)) as [number, number]
        }
        return arrive(jump(pageNumber, () => viewer.scrollPageIntoView({ pageNumber, destArray: [null, { name: 'XYZ' }, left, top, null], ignoreDestinationZoom: true })))
      }).catch(() => false)
    },
    focus: () => { if (!signal.aborted) box.focus({ preventScroll: true }) },
    place: () => last,
    onCurrentPage(listener) {
      if (signal.aborted) return () => {}
      const ended = new AbortController()
      bus.on('pagechanging', ({ pageNumber }: { pageNumber: number }) => listener(pageNumber - 1), { signal: AbortSignal.any([signal, ended.signal]) })
      listener(viewer.currentPageNumber - 1)
      return () => ended.abort()
    },
    onPlace(listener) {
      if (signal.aborted) return () => {}
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    openFind: () => { if (!signal.aborted) openFind() },
    toggleOutline: () => { if (!signal.aborted) toggleOutline() },
  }
}
