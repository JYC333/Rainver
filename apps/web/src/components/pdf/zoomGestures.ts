import type { PDFViewer } from 'pdfjs-dist/web/pdf_viewer.mjs'
import type { PdfEngine } from './pdfEngine'

/** What one event of a wheel zooms by at most. A notch tells some 50 to 120 pixels, a pinch on a touchpad only a few at a time. */
const MOST = 10
/** How long the zoom rests before the pages are drawn again for it, in milliseconds. Until then they are stretched. */
const REST = 400

/**
 * Lets the gestures that zoom a whole web page zoom the pages of the PDF instead: a wheel with Ctrl or Command, a pinch on a
 * touchpad, which browsers tell as such a wheel, and two fingers on the pages. What is under the pointer stays there. The
 * browser's own zoom stays on the keyboard and outside of `area`.
 */
export function zoomGestures({ pdfjs, viewer, area, box, signal }: {
  pdfjs: PdfEngine['pdfjs']; viewer: PDFViewer
  /** The pages with all that belongs to them. Over its controls the wheel zooms the pages too. */
  area: HTMLElement
  /** What scrolls the pages. */
  box: HTMLElement
  signal: AbortSignal
}): void {
  const place = (x: number, y: number) => { const { left, top } = box.getBoundingClientRect(); return [x - left, y - top] }
  // pdf.js rounds a scale to a hundredth, which a slow pinch would never get past, so what was asked for is remembered.
  let wanted = 0
  const zoomBy = (factor: number, origin?: number[], pan?: number[]) => {
    // Somebody else set the scale, or it is at its end.
    if (Math.abs(wanted - viewer.currentScale) > 0.006) wanted = viewer.currentScale
    wanted *= factor
    viewer.updateScale({ scaleFactor: wanted / viewer.currentScale, origin, pan, drawingDelay: REST })
  }

  area.addEventListener('wheel', event => {
    if (!event.ctrlKey && !event.metaKey) return
    event.preventDefault()
    if (event.deltaY) zoomBy(Math.exp(-Math.max(-MOST, Math.min(event.deltaY, MOST)) / 100), box.contains(event.target as Node) ? place(event.clientX, event.clientY) : undefined)
  }, { passive: false, signal })

  // While an area is marked, every finger draws.
  new pdfjs.TouchManager({
    container: box, signal, isPinchingDisabled: () => box.hasAttribute('data-selecting-area'),
    onPinching: ([x, y]: [number, number], before: number, now: number, dx: number, dy: number) => zoomBy(now / before, place(x, y), [dx, dy]),
    onPanning: (dx: number, dy: number) => viewer.panBy(dx, dy),
  })
}
