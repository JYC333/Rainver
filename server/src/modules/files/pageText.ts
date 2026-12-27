import { z } from "zod";
import type { ServerConfig } from "../../config.js";
import type { Queryable } from "../routeUtils/common.js";
import { PDF_TYPE } from "./contentTypes.js";
import { pdfInvocation, runPdfProgram } from "./pdfProgram.js";
import { fileObjectStore, ObjectMissingError, type ObjectKey } from "./store/index.js";

/*
 * The text items of pages of a PDF version, as the reader in the browser gets
 * them from the same file. It checks no access: the caller asked the gate.
 */

/** Processes of this kind at once. A question or a proof waits for its turn; it never adds to the memory of the instance without end. */
const AT_ONCE = 3;
export const PAGE_LIMITS = { memoryBytes: 2 * 1024 * 1024 * 1024, wallMs: 60_000, answerBytes: 48 * 1024 * 1024 };

/** The version of pdf.js that reads them. A test holds it to the one that is installed: what another one could not read or find is worth another attempt. */
export const PAGE_ENGINE = "5.6.205";

const numbers = (count: number) => z.array(z.number().finite()).length(count);
const PagesSchema = z.object({
  /** The version of pdf.js that read them. */
  engine: z.string().min(1).max(32),
  page_count: z.number().int().min(1),
  pages: z.array(z.object({
    page_index: z.number().int().min(0), page_label: z.string(), view: numbers(4), rotate: z.number(), user_unit: z.number(),
    items: z.array(z.object({
      str: z.string(), hasEOL: z.boolean(), transform: numbers(6), width: z.number(), height: z.number(),
      /** Written from left to right in lines; only then does a character's place follow from its share of the width. */
      plain: z.boolean(),
    })),
  })),
});
export type PdfPages = z.infer<typeof PagesSchema>;
export type PdfPage = PdfPages["pages"][number];

let running = 0;
const waiting: (() => void)[] = [];
async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  if (running >= AT_ONCE) await new Promise<void>((go) => waiting.push(go));
  else running += 1;
  try { return await work(); }
  // The place goes to who waits, or is free again.
  finally { const next = waiting.shift(); if (next) next(); else running -= 1; }
}

/**
 * These pages, or every page of a document of at most `all` pages; a longer one answers its count and no page. Pages it
 * does not have are left out. Null when the version is no PDF, its content is not there, or it cannot be read within the limits.
 */
export async function readPdfPages(
  db: Queryable, config: ServerConfig, version: { space_id: string; id: string }, pages: readonly number[] | { all: number }, signal: AbortSignal = new AbortController().signal,
): Promise<PdfPages | null> {
  const { rows } = await db.query<{ bucket: ObjectKey["bucket"]; object_key: string }>(
    `SELECT l.bucket, l.object_key FROM file_versions v JOIN file_blobs b ON b.id = v.blob_id AND b.media_type = '${PDF_TYPE}'
       JOIN file_blob_locations l ON l.blob_id = v.blob_id AND l.state = 'available'
      WHERE v.space_id = $1 AND v.id = $2 AND v.purged_at IS NULL ORDER BY l.created_at, l.id`, [version.space_id, version.id]);
  const named = "all" in pages ? `all:${pages.all}` : [...new Set(pages)].sort((a, b) => a - b).join(",");
  return inTurn(async () => {
    for (const { bucket, object_key: key } of rows) {
      const file = await fileObjectStore(config).openFile({ bucket, key }).catch((error: unknown) => {
        if (error instanceof ObjectMissingError) return null;
        throw error;
      });
      if (!file) continue;
      try {
        const answer = await runPdfProgram(file, signal, pdfInvocation(["pages", named], PAGE_LIMITS), PAGE_LIMITS);
        // The process has read untrusted bytes, so nothing it says is taken on trust.
        const parsed = answer && PagesSchema.safeParse(JSON.parse(answer.toString("utf8")));
        return parsed && parsed.success ? parsed.data : null;
      } finally {
        await file.close();
      }
    }
    return null;
  });
}
