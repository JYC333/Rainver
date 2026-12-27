type Rect = readonly [x1: number, y1: number, x2: number, y2: number];

export interface PdfPagePart {
  page_index: number;
  page_box: { view: Rect; rotate: 0 | 90 | 180 | 270 };
  rects: readonly Rect[];
  text_range: { start: number } | null;
  near_offset: number | null;
}

/** `sort_top` on a whole page: the bottom edge. */
const PAGE_HEIGHT = 1_000_000;

/**
 * Where an annotation stands among the others of its PDF, by its first page:
 * the page, then the text it marks or lies beside, then how far down its top
 * edge is on the page as displayed, in millionths of the page's height.
 */
export function pdfOrder(part: PdfPagePart): { page_index: number; sort_offset: number; sort_top: number } {
  const [left, bottom, right, top] = part.page_box.view;
  const down = {
    0: ([, , , y2]: Rect) => (top - y2) / (top - bottom),
    90: ([x1]: Rect) => (x1 - left) / (right - left),
    180: ([, y1]: Rect) => (y1 - bottom) / (top - bottom),
    270: ([, , x2]: Rect) => (right - x2) / (right - left),
  }[part.page_box.rotate];
  // Rounded rectangles can lie a trace outside a page box that is not round itself.
  const highest = part.rects.length ? Math.min(...part.rects.map(down)) : 0;
  return {
    page_index: part.page_index,
    sort_offset: part.text_range?.start ?? part.near_offset ?? 0,
    sort_top: Math.round(Math.min(1, Math.max(0, highest)) * PAGE_HEIGHT),
  };
}
