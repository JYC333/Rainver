import type { PdfRect } from '../pdfSurface'

/** One run of text on a line. `across` is true for text that runs along the x axis of the page. */
export interface TextBox { rect: PdfRect; across: boolean }

/** Six numbers `[a, b, c, d, e, f]`, as a PDF and an SVG write them. */
type Matrix = readonly number[]

/** The widest gap within one line, in heights of the text. */
const WORD_GAP = 1.2

/** Where text lies that starts at the origin of its own space, `from` to `to` along the line and `below` to `above` it, in units of the page. */
export function textBox(transform: Matrix, from: number, to: number, below: number, above: number): TextBox {
  const [a, b, c, d, e, f] = transform as [number, number, number, number, number, number]
  const length = Math.hypot(a, b) || 1, [ux, uy] = [a / length, b / length]
  // Up is square to the line, on the side the text stands on; slanted letters keep the line's box.
  const side = a * d - b * c < 0 ? -1 : 1, [vx, vy] = [-uy * side, ux * side]
  const xs: number[] = [], ys: number[] = []
  for (const along of [from, to]) for (const up of [below, above]) { xs.push(e + ux * along + vx * up); ys.push(f + uy * along + vy * up) }
  return { rect: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], across: Math.abs(ux) >= Math.abs(uy) }
}

/** One rectangle for each line, from its runs in the order of the text, inside `view` and none lying over the next. */
export function lineRects(boxes: readonly TextBox[], view: PdfRect): PdfRect[] {
  const lines: TextBox[] = []
  for (const { rect, across } of boxes) {
    const last = lines.at(-1), [along, up] = across ? [0, 1] : [1, 0]
    if (last?.across === across) {
      const height = Math.min(last.rect[up + 2]! - last.rect[up]!, rect[up + 2]! - rect[up]!)
      const overlap = Math.min(last.rect[up + 2]!, rect[up + 2]!) - Math.max(last.rect[up]!, rect[up]!)
      const gap = Math.max(last.rect[along]!, rect[along]!) - Math.min(last.rect[along + 2]!, rect[along + 2]!)
      if (overlap >= height / 2 && gap <= WORD_GAP * height) {
        last.rect = [Math.min(last.rect[0], rect[0]), Math.min(last.rect[1], rect[1]), Math.max(last.rect[2], rect[2]), Math.max(last.rect[3], rect[3])]
        continue
      }
    }
    lines.push({ rect: [...rect], across })
  }
  lines.forEach(({ rect, across }, index) => {
    const next = lines[index + 1], up = across ? 1 : 0, along = across ? 0 : 1
    if (next?.across !== across || Math.min(rect[along + 2]!, next.rect[along + 2]!) <= Math.max(rect[along]!, next.rect[along]!)) return
    const [lower, upper] = rect[up]! + rect[up + 2]! < next.rect[up]! + next.rect[up + 2]! ? [rect, next.rect] : [next.rect, rect]
    const overlap = lower[up + 2]! - upper[up]!, height = Math.min(lower[up + 2]! - lower[up]!, upper[up + 2]! - upper[up]!)
    if (overlap > 0 && overlap < height / 2) lower[up + 2] = upper[up] = (lower[up + 2]! + upper[up]!) / 2
  })
  return lines.flatMap(({ rect }) => {
    const [x1, y1, x2, y2] = clampRect(rect, view)
    return x1 < x2 && y1 < y2 ? [[x1, y1, x2, y2] satisfies PdfRect] : []
  })
}

/** Rounded as it is stored. Outside of `view` its sides meet or cross. */
export function clampRect(rect: PdfRect, view: PdfRect): PdfRect {
  const round = (value: number) => Math.round(value * 1000) / 1000
  return [round(Math.max(rect[0], view[0])), round(Math.max(rect[1], view[1])), round(Math.min(rect[2], view[2])), round(Math.min(rect[3], view[3]))]
}

/** The marks under a point of a page, the smallest first. */
export function marksAt<Mark extends { parts: readonly { page_index: number; rects: readonly PdfRect[] }[] }>(marks: readonly Mark[], pageIndex: number, x: number, y: number): Mark[] {
  const area = (mark: Mark) => mark.parts.reduce((sum, { rects }) => rects.reduce((total, [x1, y1, x2, y2]) => total + (x2 - x1) * (y2 - y1), sum), 0)
  return marks.filter(({ parts }) => parts.some(({ page_index, rects }) => page_index === pageIndex && rects.some(([x1, y1, x2, y2]) => x >= x1 && x <= x2 && y >= y1 && y <= y2)))
    .map(mark => ({ mark, size: area(mark) })).sort((a, b) => a.size - b.size).map(({ mark }) => mark)
}

/** Where the text begins that lies closest to an area; the first of several. Null without any text. */
export function nearestText(rect: PdfRect, texts: readonly { rect: PdfRect; start: number }[]): number | null {
  let nearest: number | null = null, least = Infinity
  for (const { rect: [x1, y1, x2, y2], start } of texts) {
    const far = Math.hypot(Math.max(x1 - rect[2], rect[0] - x2, 0), Math.max(y1 - rect[3], rect[1] - y2, 0))
    if (far < least || (far === least && start < nearest!)) [nearest, least] = [start, far]
  }
  return nearest
}

export interface Frame { left: number; top: number; width: number; height: number }
/** A page at scale 1, as pdf.js describes it. */
export interface PageView { width: number; height: number; convertToPdfPoint(x: number, y: number): unknown[]; convertToViewportPoint(x: number, y: number): unknown[] }

/** A point of the window in the page, shown in `frame`. Browsers round the size of a page, so its box counts and not its zoom. */
export function toPage(page: PageView, frame: Frame, clientX: number, clientY: number): [x: number, y: number] {
  return page.convertToPdfPoint((clientX - frame.left) * page.width / frame.width, (clientY - frame.top) * page.height / frame.height) as [number, number]
}

/** A rectangle of the page in the window. */
export function toWindow(page: PageView, frame: Frame, [x1, y1, x2, y2]: PdfRect): Frame {
  const [ax, ay] = page.convertToViewportPoint(x1, y1) as [number, number], [bx, by] = page.convertToViewportPoint(x2, y2) as [number, number]
  const wide = frame.width / page.width, high = frame.height / page.height
  return { left: frame.left + Math.min(ax, bx) * wide, top: frame.top + Math.min(ay, by) * high, width: Math.abs(bx - ax) * wide, height: Math.abs(by - ay) * high }
}
