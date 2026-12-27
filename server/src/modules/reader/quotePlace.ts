import type { PdfAnchor, PdfRect } from "@rainver/protocol";
import type { PdfPage } from "../files/index.js";
import { pageTextOf, placesOf } from "./quoteProof.js";

/*
 * Where words that somebody names stand on a page. An Agent has no selection:
 * it gives the page and the words, and the server makes the anchor.
 */

export type PlacedQuote = { anchor: PdfAnchor } | { refused: "quote_not_found" | "quote_place_unknown" } | { refused: "quote_ambiguous"; count: number };

/** Above and below the baseline, as shares of the font's height: the reader's own for a font that does not say. */
const ABOVE = 0.8, BELOW = 0.2;
/** A line that is turned by more than this is no line from left to right. */
const LEVEL = 0.01;

/** The lines of a range, as far as it can be said from the text items: how wide each letter is only the font knows. */
function linesOf(page: PdfPage, items: readonly { start: number; end: number }[], start: number, end: number): PdfRect[] | null {
  const lines: { rect: PdfRect; base: number; height: number }[] = [];
  for (const [index, { start: first, end: last }] of items.entries()) {
    const item = page.items[index]!, from = Math.max(start, first), to = Math.min(end, last);
    if (from >= to || !item.str.slice(from - first, to - first).trim()) continue;
    const [a, b, c, d, x, base] = item.transform as [number, number, number, number, number, number], size = last - first;
    if (!item.plain || a <= 0 || d <= 0 || Math.abs(b) > a * LEVEL || Math.abs(c) > d * LEVEL) return null;
    const rect: PdfRect = [x + item.width * (from - first) / size, base - d * BELOW, x + item.width * (to - first) / size, base + d * ABOVE];
    const line = lines.at(-1);
    if (line && Math.abs(line.base - base) < Math.min(line.height, d) / 2 && rect[0] >= line.rect[0]) {
      line.rect = [line.rect[0], Math.min(line.rect[1], rect[1]), Math.max(line.rect[2], rect[2]), Math.max(line.rect[3], rect[3])];
    } else lines.push({ rect, base, height: d });
  }
  const [left, bottom, right, top] = page.view as PdfRect;
  const inside = lines.map(({ rect }): PdfRect => [Math.max(left, rect[0]), Math.max(bottom, rect[1]), Math.min(right, rect[2]), Math.min(top, rect[3])]);
  return inside.length && inside.every((rect) => rect[0] < rect[2] && rect[1] < rect[3]) ? inside : null;
}

/** The one place on this page that reads as exactly these words, by the rule of all quotes (`placesOf`). */
export function placeQuote(page: PdfPage, engine: string, quote: string): PlacedQuote {
  const { text, items } = pageTextOf(page), found = placesOf(text, quote), [place] = found;
  if (!place) return { refused: "quote_not_found" };
  if (found.length > 1) return { refused: "quote_ambiguous", count: found.length };
  const { start, end } = place, rects = linesOf(page, items, start, end);
  const rotate = page.rotate as PdfAnchor["parts"][number]["page_box"]["rotate"];
  if (!rects || ![0, 90, 180, 270].includes(rotate)) return { refused: "quote_place_unknown" };
  return { anchor: {
    format: "pdf_anchor", schema_version: 1, target: "text",
    parts: [{ page_index: page.page_index, page_label: page.page_label.slice(0, 64), page_box: { view: page.view as PdfRect, rotate, user_unit: page.user_unit },
      rects, text_range: { start, end }, near_offset: null }],
    quote: place.quote, text_source: { engine: "pdfjs", version: engine, normalizer: "pdf_page_text_v1" },
  } };
}
