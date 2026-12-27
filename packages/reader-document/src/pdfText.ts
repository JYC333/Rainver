/** One item of what pdf.js answers to `getTextContent({ includeMarkedContent: true, disableNormalization: true })`. Those without `str` only mark content. */
export interface PdfTextItem {
  str?: string;
  hasEOL?: boolean;
}

export interface PdfPageText {
  text: string;
  /** Where each item with a `str` lies in `text`, in order. The line break after an item belongs to none. */
  items: { start: number; end: number }[];
}

/** PostgreSQL's `jsonb` holds neither. One unit replaces one unit, so that offsets stay the same. */
const UNSTORABLE = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
export const storablePdfText = (text: string): string => text.replace(UNSTORABLE, "\uFFFD");

/**
 * The text of a page that offsets of an annotation count in: `pdf_page_text_v1`.
 * Stored annotations keep the name of the rules they were made with, so any
 * change here is a `pdf_page_text_v2`.
 */
export function pdfPageText(content: Iterable<PdfTextItem>): PdfPageText {
  let text = "";
  const items: PdfPageText["items"] = [];
  for (const { str, hasEOL } of content) {
    if (str === undefined) continue;
    items.push({ start: text.length, end: text.length + str.length });
    text += str;
    if (hasEOL) text += "\n";
  }
  return { text: storablePdfText(text), items };
}

/** The part of a range that starts and ends on a character that is not white space, without half of a character; null when nothing is left. */
export function trimPdfRange(text: string, start: number, end: number): { start: number; end: number } | null {
  if (/[\uDC00-\uDFFF]/.test(text[start] ?? "") && /[\uD800-\uDBFF]/.test(text[start - 1] ?? "")) start -= 1;
  if (/[\uD800-\uDBFF]/.test(text[end - 1] ?? "") && /[\uDC00-\uDFFF]/.test(text[end] ?? "")) end += 1;
  const range = text.slice(start, end), lead = range.length - range.trimStart().length;
  if (lead === range.length) return null;
  return { start: start + lead, end: start + range.trimEnd().length };
}

/** Units of page text kept before and after a quote. */
const CONTEXT = 80;

/** The marked text with what stands around it, from one part of a page or from two on consecutive pages. */
export function pdfQuoteOf(parts: readonly { text: string; start: number; end: number }[]): { exact: string; prefix: string; suffix: string } {
  const first = parts[0]!, last = parts.at(-1)!;
  let from = Math.max(0, first.start - CONTEXT), to = Math.min(last.text.length, last.end + CONTEXT);
  if (/[\uDC00-\uDFFF]/.test(first.text[from] ?? "") && from > 0) from += 1;
  if (/[\uD800-\uDBFF]/.test(last.text[to - 1] ?? "") && to < last.text.length) to -= 1;
  return {
    exact: parts.map(({ text, start, end }) => text.slice(start, end)).join("\n"),
    prefix: first.text.slice(from, first.start), suffix: last.text.slice(last.end, to),
  };
}
