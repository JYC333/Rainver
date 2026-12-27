import { pdfPageText, pdfPlacesOf, pdfQuoteOf, type PdfPageText } from "@rainver/reader-document";
import type { PdfAnchor } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { PAGE_ENGINE, readPdfPages, type PdfPage } from "../files/index.js";
import type { Queryable } from "../routeUtils/common.js";

/*
 * Whether an annotation says what its PDF says. The browser made its anchor,
 * so for a model its quote counts only once the server found the same words at
 * the same place itself. A person goes on using what is not proven.
 */

/** The text that offsets of an annotation count in, with the place of each text item in it. */
export const pageTextOf = (page: PdfPage): PdfPageText => pdfPageText(page.items);
/** Every place of a page text that reads as these words, by the one rule of equal quotes, with the quote of an anchor there. */
export const placesOf = (text: string, words: string) => pdfPlacesOf(text, words).map((place) => ({ ...place, quote: pdfQuoteOf([{ text, ...place }]) }));

/** Page boxes are stored as the browser gave them and read here with three decimals. */
const CLOSE = 0.01;

const sameBox = (page: PdfPage, box: PdfAnchor["parts"][number]["page_box"]) =>
  page.rotate === box.rotate && Math.abs(page.user_unit - box.user_unit) < CLOSE && page.view.every((edge, index) => Math.abs(edge - box.view[index]!) < CLOSE);

/**
 * Whether the anchor says what these pages say: every page is there with the same box, and at the stored offsets of the
 * page text stand exactly the quote and, around it, exactly what the anchor says stands around it.
 */
export function anchorAgrees(anchor: Pick<PdfAnchor, "target" | "parts" | "quote" | "text_source">, pages: readonly PdfPage[]): boolean {
  const found = anchor.parts.map((part) => pages.find((page) => page.page_index === part.page_index));
  if (!anchor.parts.length || !anchor.parts.every((part, index) => found[index] && sameBox(found[index], part.page_box))) return false;
  if (anchor.target !== "text") return anchor.quote === null;
  // Offsets mean something only in the text they were counted in.
  if (!anchor.quote || anchor.text_source?.normalizer !== "pdf_page_text_v1") return false;
  const places = anchor.parts.flatMap(({ text_range: range }, index) => range ? [{ text: pageTextOf(found[index]!).text, ...range }] : []);
  if (places.length < anchor.parts.length || places.some(({ text, start, end }) => start >= end || end > text.length)) return false;
  const { exact, prefix, suffix } = pdfQuoteOf(places);
  return exact === anchor.quote.exact && prefix === anchor.quote.prefix && suffix === anchor.quote.suffix;
}

/** With which rule and engine a proof was tried in vain. Another rule or engine may prove it. */
const tried = () => `v2 ${PAGE_ENGINE}`;
/**
 * That it was tried in vain today, by the same rule and engine, without an answer of that engine: the PDF could not be read
 * at all, which may only have come at a bad moment, or another engine read it, as while the server is being upgraded.
 */
const triedToday = () => `${tried()} unread ${new Date().toISOString().slice(0, 10)}`;
/** Of an unproven annotation `ra`: that it is worth an attempt. One that was in vain is not repeated at every read. */
export const worthProvingSql = (alias: string) => `(${alias}.anchor_state = 'unverified' AND COALESCE(${alias}.anchor_tried, '') NOT IN ('${tried()}', '${triedToday()}'))`;

/**
 * Proves what is not proven yet of these annotations of one version, outside of any transaction, because it reads the
 * PDF. The caller has asked the version's gate. An anchor never changes, so one that agreed once stays proven and one
 * that did not is not tried again; the update still names the anchor it looked at.
 */
export async function proveAnnotations(
  db: Queryable, config: ServerConfig, spaceId: string, versionId: string, ids: readonly string[], signal?: AbortSignal,
): Promise<void> {
  if (!ids.length) return;
  const { rows } = await db.query<{ id: string; anchor: PdfAnchor; stored: string }>(
    `SELECT ra.id, ra.anchor_json AS anchor, ra.anchor_json::text AS stored FROM reader_annotations ra
      WHERE ra.space_id = $1 AND ra.file_version_id = $2 AND ra.id = ANY($3::varchar[]) AND ra.status = 'active' AND ${worthProvingSql("ra")}`, [spaceId, versionId, ids]);
  if (!rows.length) return;
  const read = await readPdfPages(db, config, { space_id: spaceId, id: versionId }, rows.flatMap((row) => row.anchor.parts.map((part) => part.page_index)), signal);
  await db.query(
    `UPDATE reader_annotations ra SET anchor_state = CASE WHEN looked.agrees THEN 'verified' ELSE 'unverified' END, anchor_tried = CASE WHEN looked.agrees THEN NULL ELSE $6 END
       FROM unnest($3::varchar[], $4::text[], $5::boolean[]) AS looked(id, anchor, agrees)
      WHERE ra.space_id = $1 AND ra.file_version_id = $2 AND ra.id = looked.id AND ra.anchor_json = looked.anchor::jsonb AND ra.anchor_state = 'unverified'`,
    [spaceId, versionId, rows.map((row) => row.id), rows.map((row) => row.stored), rows.map((row) => read !== null && anchorAgrees(row.anchor, read.pages)), read?.engine === PAGE_ENGINE ? tried() : triedToday()]);
}
