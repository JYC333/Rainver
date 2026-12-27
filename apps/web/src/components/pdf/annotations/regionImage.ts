import type { PDFDocumentProxy } from 'pdfjs-dist'
import type { PdfRect } from '../pdfSurface'

/** The longest side in pixels that is of use to a model, the sharpest that is of use at all (300 dpi), and the most that a phone draws. */
const LONGEST = 1568, SHARPEST = 300 / 72, MOST = 5_242_880
/** A tiny area is shown with what is around it, so that it is at least this large. */
const LEAST = 200
/** Each time it is too heavy it is drawn at 0.7 of the size before, up to this often: 1/35 of the pixels at the last. */
const ATTEMPTS = 6

/** The part of a page at scale 1 that is drawn, and its scale. */
export function regionFrame(page: { width: number; height: number }, region: { left: number; top: number; width: number; height: number }) {
  const scaleOf = (width: number, height: number) => Math.min(LONGEST / Math.max(width, height), SHARPEST, Math.sqrt(MOST / (width * height)))
  const least = LEAST / scaleOf(region.width, region.height)
  const along = (start: number, size: number, whole: number) => {
    const wide = Math.min(Math.max(size, least), whole)
    return [Math.max(0, Math.min(start + (size - wide) / 2, whole - wide)), wide] as const
  }
  const [left, width] = along(region.left, region.width, page.width), [top, height] = along(region.top, region.height, page.height)
  return { left, top, width, height, scale: scaleOf(width, height) }
}

/** An area drawn from the PDF itself, as the page is shown: with the file's own marks and none of Rainver's, whatever is on the screen. Throws when `signal` ends it, or when it cannot be drawn within `mostBytes`. */
export async function regionImage(pdf: PDFDocumentProxy, pageIndex: number, rect: PdfRect, mostBytes: number, signal: AbortSignal): Promise<Blob> {
  signal.throwIfAborted()
  const page = await pdf.getPage(pageIndex + 1), base = page.getViewport({ scale: 1 })
  const [ax, ay] = base.convertToViewportPoint(rect[0], rect[1]) as [number, number], [bx, by] = base.convertToViewportPoint(rect[2], rect[3]) as [number, number]
  const frame = regionFrame(base, { left: Math.min(ax, bx), top: Math.min(ay, by), width: Math.abs(bx - ax), height: Math.abs(by - ay) })
  for (let { scale } = frame, attempt = 0; attempt < ATTEMPTS; scale *= 0.7, attempt++) {
    signal.throwIfAborted()
    const canvas = document.createElement('canvas')
    try {
      // Rounded down: a pixel more on either side can be more than MOST.
      canvas.width = Math.max(1, Math.floor(frame.width * scale)); canvas.height = Math.max(1, Math.floor(frame.height * scale))
      const drawing = page.render({ canvas, viewport: page.getViewport({ scale, offsetX: -frame.left * scale, offsetY: -frame.top * scale }) }), stop = () => drawing.cancel()
      signal.addEventListener('abort', stop, { once: true })
      try { await drawing.promise } finally { signal.removeEventListener('abort', stop) }
      const image = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'))
      signal.throwIfAborted()
      if (!image) break
      if (image.size <= mostBytes) return image
    } finally {
      // Gives the memory back at once, which Safari otherwise keeps.
      canvas.width = canvas.height = 0
    }
  }
  throw new Error('The area could not be drawn')
}
