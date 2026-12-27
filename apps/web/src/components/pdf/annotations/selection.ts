import { pdfQuoteOf, trimPdfRange } from '@rainver/reader-document'
import { lineRects, toPage, type Frame, type PageView, type TextBox } from './geometry'
import type { PdfPageBox, PdfRect } from '../pdfSurface'
import { runBox, type PageText } from './pageText'
import { lettersBefore, runElements, shownAt } from './textLayer'

/** A page that is shown and that the selection touches. */
export interface TouchedPage { pageIndex: number; layer: Element; text: PageText; view: PageView; frame: Frame; box: PdfPageBox }
export interface SelectedPart { page_index: number; rects: PdfRect[]; text_range: { start: number; end: number } }
/** `too_long` is more than an annotation can hold; `unreadable` is a page whose text pdf.js shows in other parts than it reads. */
export type RefusedSelection = 'too_long' | 'unreadable'

const LONGEST = 20_000, MOST_LINES = 500

export function selectedText(ranges: readonly Range[], pages: readonly TouchedPage[]): { parts: SelectedPart[]; quote: ReturnType<typeof pdfQuoteOf> } | RefusedSelection | null {
  const found: { page: TouchedPage; start: number; end: number; elements: HTMLElement[] }[] = []
  for (const page of pages) {
    const { runs, text } = page.text, elements = runElements(page.layer)
    if (elements.length !== runs.length || elements.some((element, index) => element.textContent !== runs[index]!.item.str)) return 'unreadable'
    // Firefox gives one range for each stretch between elements that cannot be selected.
    const reach = ranges.map(range => within(range, elements)).filter(part => part !== null)
    if (!reach.length) continue
    const start = Math.min(...reach.map(({ first, from }) => runs[first]!.start + from)), end = Math.max(...reach.map(({ last, to }) => runs[last]!.start + to))
    const part = start < end ? trimPdfRange(text, start, end) : null
    if (part) found.push({ page, elements, ...part })
  }
  if (!found.length) return null
  if (found.length > 2 || (found.length === 2 && found[1]!.page.pageIndex !== found[0]!.page.pageIndex + 1)) return 'too_long'
  if (found.reduce((sum, { start, end }) => sum + end - start, found.length - 1) > LONGEST) return 'too_long'
  const parts = found.map(({ page, elements, start, end }) => ({ page_index: page.pageIndex, rects: linesOf(page, elements, start, end), text_range: { start, end } }))
  if (parts.some(({ rects }) => !rects.length)) return 'unreadable'
  if (parts.reduce((sum, { rects }) => sum + rects.length, 0) > MOST_LINES) return 'too_long'
  return { parts, quote: pdfQuoteOf(found.map(({ page, start, end }) => ({ text: page.text.text, start, end }))) }
}

/** The first and the last element that a range reaches, and how far into them. A range may start and end between elements. */
function within(range: Range, elements: readonly HTMLElement[]) {
  const before = (test: (element: HTMLElement) => boolean) => {
    let low = 0, high = elements.length
    while (low < high) { const middle = (low + high) >> 1; if (test(elements[middle]!)) low = middle + 1; else high = middle }
    return low
  }
  const first = before(element => range.comparePoint(element, element.childNodes.length) < 0)
  const last = before(element => range.comparePoint(element, 0) <= 0) - 1
  if (first > last) return null
  const start = elements[first]!, end = elements[last]!
  return {
    first, from: start.contains(range.startContainer) ? lettersBefore(start, range.startContainer, range.startOffset) : 0,
    last, to: end.contains(range.endContainer) ? lettersBefore(end, range.endContainer, range.endOffset) : end.textContent!.length,
  }
}

function linesOf({ text: { runs, styles }, view, frame, box }: TouchedPage, elements: readonly HTMLElement[], start: number, end: number): PdfRect[] {
  const boxes: TextBox[] = []
  runs.forEach((run, index) => {
    // White space at the ends of a run is not marked, or it would reach into a margin.
    const part = run.start < end && run.end > start ? trimPdfRange(run.item.str, Math.max(0, start - run.start), Math.min(run.item.str.length, end - run.start)) : null
    if (!part) return
    boxes.push(runBox({ item: run.item, styles }, part.start, part.end, () => {
      // Along the run's own direction, as fractions of all of it.
      const [a, b, c, d] = run.item.transform as [number, number, number, number], [ux, uy] = styles[run.item.fontName]?.vertical ? [-c, -d] : [a, b]
      const reach = (rect: DOMRect) => {
        const ends = [[rect.left, rect.top], [rect.right, rect.top], [rect.right, rect.bottom], [rect.left, rect.bottom]].map(([x, y]) => { const point = toPage(view, frame, x!, y!); return point[0] * ux + point[1] * uy })
        return [Math.min(...ends), Math.max(...ends)] as const
      }
      const [first, last] = reach(elements[index]!.getBoundingClientRect()), [from, to] = reach(shownAt(elements[index]!, part.start, part.end))
      return last > first ? [(from - first) / (last - first), (to - first) / (last - first)] : [0, 1]
    }))
  })
  return lineRects(boxes, box.view)
}
