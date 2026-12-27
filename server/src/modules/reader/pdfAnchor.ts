import { pdfDisplayQuote, pdfOrder } from "@rainver/reader-document";
import type { PdfAnchor, PdfRect, ReaderFileAnnotationCreate } from "@rainver/protocol";
import { OperationRefusal } from "../systemActions/operations/errors.js";

/** The one target that each kind of annotation marks. */
const TARGET = { highlight: "text", area: "area", bookmark: "page" } as const;
const MOST_RECTS = 500;
/** How far a measured rectangle may lie outside its page. */
const TOLERANCE = 1;

const rounded = (value: number) => Math.round(value * 1_000) / 1_000;

function refuse(field: string, reason: string): never {
  throw new OperationRefusal(422, "reader", `The place in the PDF is not valid: ${reason}`, { code: "anchor_invalid", field });
}

function clampRect(rect: PdfRect, view: PdfRect, field: string): PdfRect {
  const [x1, y1, x2, y2] = rect, [left, bottom, right, top] = view;
  if (x1 < left - TOLERANCE || y1 < bottom - TOLERANCE || x2 > right + TOLERANCE || y2 > top + TOLERANCE) refuse(field, "a rectangle lies outside its page");
  const clamped: PdfRect = [rounded(Math.max(x1, left)), rounded(Math.max(y1, bottom)), rounded(Math.min(x2, right)), rounded(Math.min(y2, top))];
  if (clamped[0] >= clamped[2] || clamped[1] >= clamped[3]) refuse(field, "a rectangle is empty");
  return clamped;
}

/**
 * What the request schema cannot say of an anchor: how its fields agree with
 * the kind of annotation and with each other. Returns the anchor to store, the
 * quote to show and the place in the order. The page count and the page text
 * are not known here, so a wrong page or quote is its author's own.
 */
export function checkedPdfAnchor(type: ReaderFileAnnotationCreate["annotation_type"], anchor: PdfAnchor) {
  const { target, parts, quote } = anchor, isText = target === "text";
  if (target !== TARGET[type]) refuse("target", `a ${type} marks ${TARGET[type]}`);
  if (!isText && parts.length > 1) refuse("parts", "only text goes over two pages");
  if (parts.length > 1 && parts[1]!.page_index !== parts[0]!.page_index + 1) refuse("parts.1.page_index", "the two pages do not follow each other");
  if (isText !== (quote !== null)) refuse("quote", isText ? "text needs its quote" : "only text has a quote");
  if (isText !== (anchor.text_source !== null)) refuse("text_source", isText ? "text needs its source" : "only text has a source");
  if (parts.reduce((count, part) => count + part.rects.length, 0) > MOST_RECTS) refuse("parts", `more than ${MOST_RECTS} rectangles`);
  const checked = parts.map((part, index) => {
    const field = (name: string) => `parts.${index}.${name}`, { view } = part.page_box, range = part.text_range;
    if (view[0] >= view[2] || view[1] >= view[3]) refuse(field("page_box.view"), "the page is empty");
    if (target === "page" ? part.rects.length > 0 : target === "area" ? part.rects.length !== 1 : !part.rects.length) {
      refuse(field("rects"), target === "page" ? "a bookmark has no rectangle" : target === "area" ? "an area is one rectangle" : "text needs a rectangle for each line");
    }
    if (isText !== (range !== null)) refuse(field("text_range"), isText ? "text needs its range" : "only text has a range");
    if (range && range.start >= range.end) refuse(field("text_range"), "the range is empty");
    if (part.near_offset !== null && target !== "area") refuse(field("near_offset"), "only an area lies beside text");
    return { ...part, rects: part.rects.map((rect, at) => clampRect(rect, view, field(`rects.${at}`))) };
  });
  if (quote) {
    const [first, second] = checked.map((part) => part.text_range!.end - part.text_range!.start);
    if (quote.exact.length !== first! + (second === undefined ? 0 : 1 + second)) refuse("quote.exact", "its length is not that of its ranges");
    if (second !== undefined && quote.exact[first!] !== "\n") refuse("quote.exact", "the pages are not joined by a line break");
  }
  const shown = quote ? pdfDisplayQuote(quote.exact) : "";
  if (quote && !shown) refuse("quote.exact", "it holds no text");
  return { anchor: { ...anchor, parts: checked } satisfies PdfAnchor, quoteText: shown, order: pdfOrder(checked[0]!) };
}
