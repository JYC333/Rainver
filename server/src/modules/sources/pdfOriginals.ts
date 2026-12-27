import { rawOfTextLevelSql } from "../access/pdfTextReadSql.js";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, type FileHandle } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import { readHandleBounded } from "@rainver/folder-read";
import type { ServerConfig } from "../../config.js";
import { hasPdfHeader } from "../files/contentTypes.js";
import { versionCoveredSql, versionShownSql } from "../files/shownSql.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { contentFullReadSql, contentAccessLevelSql, contentReadSql } from "../access/contentAccessSql.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { parseStructuredReaderContent, type StructuredReaderContent } from "./contentParsing.js";

/** Above the largest download a Space may allow (100 MiB); a larger file is unreadable, never buffered whole. */
export const PDF_ORIGINAL_MAX_BYTES = 100 * 1024 * 1024;

/** One retained PDF: the raw snapshot is its version, and its hash is of the exact stored bytes. */
export interface PdfOriginalVersion {
  snapshot_id: string;
  artifact_id: string;
  /** What the capture recorded. Whether two versions hold the same bytes is decided by their content (`versionContent`). */
  content_hash: string | null;
  /** The stored file. Null for an original that could not join; only that one is read through `storage_path`. */
  file_version_id: string | null;
  storage_path: string | null;
  captured_at: Date | string;
  metadata_json: Record<string, unknown> | null;
}

const EXTRACTOR_TEXT_SQL = "('structured_html_v1','markdown_v1','plain_text_v1','pdf_text_v1')";
const VERSION_COLUMNS = `s.id AS snapshot_id, s.artifact_id, s.content_hash, a.file_version_id, a.storage_path, s.captured_at, s.metadata_json`;

/** Whether a raw capture's Artifact (`file`) holds a stored PDF that was removed from its item: then it is no longer one of the item's versions. */
const REMOVED_SQL = (item: string, file: string) => `(${file}.file_version_id IS NOT NULL AND NOT ${versionShownSql("source_item", item, `${file}.file_version_id`)})`;

/** A text snapshot `body` was extracted from raw snapshot `raw`: linked by id, or (older captures) written by one job. */
const TEXT_OF_RAW_SQL = (body: string, raw: string) => `(${body}.metadata_json->>'raw_source_snapshot_id'=${raw}.id
  OR (${body}.metadata_json->>'raw_source_snapshot_id' IS NULL AND ${body}.metadata_json->>'job_id'=${raw}.metadata_json->>'job_id'))`;

/**
 * Whether a readable body (`artifact`, of `item` in `space`) is older than a PDF saved since: that PDF, not this text, is
 * then the item's current content. A PDF's text carries the capture time of the raw version it came from, so versions
 * order by when they were captured, never by when their text was finished. Captures of one instant order as
 * `currentPdfOriginal` orders them, by raw version id: a body stands against another version of its own instant only
 * through the raw version it was taken from. An Agent's reading is no capture: it is as current as the text extracted
 * beside it. `cutoff` ignores later captures.
 */
export const supersededByPdfSql = (space: string, item: string, artifact: string, cutoff?: string): string => `EXISTS (
  SELECT 1 FROM source_snapshots newer_pdf JOIN artifacts newer_file ON newer_file.space_id=newer_pdf.space_id AND newer_file.id=newer_pdf.artifact_id
    LEFT JOIN LATERAL (SELECT body_version.* FROM source_snapshots body_version
         JOIN artifacts body_text ON body_text.space_id=body_version.space_id AND body_text.id=body_version.artifact_id
       WHERE body_version.space_id=${space} AND body_version.source_item_id=${item} AND body_version.snapshot_type='extracted'
         AND body_text.metadata_json->>'extraction_method' IN ${EXTRACTOR_TEXT_SQL}
         AND (body_version.artifact_id=${artifact} OR EXISTS (SELECT 1 FROM artifacts agent_text WHERE agent_text.space_id=${space}
           AND agent_text.id=${artifact} AND agent_text.metadata_json->>'extraction_method'='agent_provided_v1'))
       ORDER BY body_version.captured_at DESC, body_version.id DESC LIMIT 1) body ON true
   WHERE newer_pdf.space_id=${space} AND newer_pdf.source_item_id=${item} AND newer_pdf.snapshot_type='raw' AND newer_file.mime_type='application/pdf'
     AND NOT ${REMOVED_SQL("newer_pdf.source_item_id", "newer_file")}
     ${cutoff ? `AND (${cutoff} IS NULL OR newer_pdf.captured_at<=${cutoff})` : ""}
     AND CASE WHEN body.id IS NULL THEN newer_pdf.captured_at > COALESCE(
       (SELECT '-infinity'::timestamptz FROM artifacts agent_text WHERE agent_text.space_id=${space} AND agent_text.id=${artifact}
          AND agent_text.metadata_json->>'extraction_method'='agent_provided_v1'),
       (SELECT body_file.created_at FROM artifacts body_file WHERE body_file.space_id=${space} AND body_file.id=${artifact}))
     ELSE newer_pdf.captured_at > body.captured_at OR (newer_pdf.captured_at = body.captured_at AND NOT EXISTS (
       SELECT 1 FROM source_snapshots own_raw WHERE own_raw.space_id=${space} AND own_raw.source_item_id=${item} AND own_raw.snapshot_type='raw'
         AND own_raw.captured_at=body.captured_at AND own_raw.id>=newer_pdf.id AND ${TEXT_OF_RAW_SQL("body", "own_raw")})) END)`;

/** The saved PDF that a text snapshot (`text`) was taken from: that raw version and its file. */
const RAW_OF_TEXT_SQL = (text: string): string => `source_snapshots text_raw LEFT JOIN artifacts text_raw_file ON text_raw_file.space_id=text_raw.space_id AND text_raw_file.id=text_raw.artifact_id
    WHERE ${text}.snapshot_type='extracted' AND text_raw.space_id=${text}.space_id AND text_raw.source_item_id=${text}.source_item_id AND text_raw.snapshot_type='raw'
      AND (text_raw_file.id IS NULL OR text_raw_file.mime_type='application/pdf') AND ${TEXT_OF_RAW_SQL(text, "text_raw")}`;

export { rawOfTextLevelSql } from "../access/pdfTextReadSql.js";

/** The body of `access_pdf_text_level`, for a text snapshot (`text`) that is `extracted`. */
export const rawOfTextLevelRuleSql = (text: string, user: string, options?: { includeOversight?: boolean }): string => {
  const level = (type: "source_snapshot" | "artifact", alias: string) =>
    contentAccessLevelSql({ definition: contentResourceDefinition(type)!, alias, userExpr: user, includeOversight: options?.includeOversight });
  return `COALESCE((SELECT min(CASE
      WHEN NOT COALESCE(${contentReadSql("source_snapshot", "text_raw", user, options)} AND (text_raw_file.id IS NULL OR ${contentReadSql("artifact", "text_raw_file", user, { ...options, researchOrigin: false })}), false) THEN 0
      WHEN ${level("source_snapshot", "text_raw")}='full' AND (text_raw_file.id IS NULL OR ${level("artifact", "text_raw_file")}='full') THEN 2 ELSE 1 END)
    FROM ${RAW_OF_TEXT_SQL(text)}), 2)`;
};

/** `rawOfTextLevelSql` of the text an Artifact holds: the least of the versions it is the body of; 2 when it is no PDF's text. */
export const rawOfTextArtifactLevelSql = (artifact: string, user: string, options?: { includeOversight?: boolean }): string =>
  `COALESCE((SELECT min(access_pdf_text_level(${user},text_version.id,${options?.includeOversight !== false})) FROM source_snapshots text_version
    WHERE text_version.space_id=${artifact}.space_id AND text_version.artifact_id=${artifact}.id AND text_version.snapshot_type='extracted'), 2)`;

/** Whether `user`, without oversight, may read in full the saved PDF a text snapshot was taken from. */
export const rawOfTextReadableSql = (text: string, user: string): string => `(${rawOfTextLevelSql(text, user, { includeOversight: false })}=2)`;

/** Whether an item that has saved nothing yet is a PDF by its own declared type or address: its fetch would save a PDF, not text. */
export const declaredPdfSql = (item: string): string => {
  const declared = (...keys: string[]) => `lower(split_part(COALESCE(${keys.map((key) => `${item}.metadata_json->>'${key}'`).join(",")},''),';',1))`;
  return `(${item}.raw_artifact_id IS NULL AND ${item}.extracted_artifact_id IS NULL AND (
    ${declared("content_type", "mime_type", "mime")}='application/pdf' OR ${declared("library_type", "content_kind", "media_type")}='pdf'
    OR lower(COALESCE(${item}.source_uri,${item}.canonical_uri,'')) ~ '^([^?#]*\\.pdf([?#]|$)|https?://([a-z]+\\.)?arxiv\\.org/pdf/)'))`;
};

/**
 * The PDF an item currently is, or null when its current capture is not a PDF. `raw_artifact_id` alone does not
 * answer this: a page extracted as HTML after an earlier PDF capture leaves that pointer on the older file. The
 * newest capture decides — a raw snapshot, or an extracted text, which names the raw snapshot it came from.
 * Agent-written readings and analyses are not captures. No access is decided here.
 */
export async function currentPdfOriginal(db: Queryable, spaceId: string, itemId: string): Promise<PdfOriginalVersion | null> {
  const row = (await db.query<PdfOriginalVersion & { mime_type: string | null }>(
    `WITH raw AS (
       SELECT s.* FROM source_snapshots s JOIN artifacts file ON file.space_id=s.space_id AND file.id=s.artifact_id
        WHERE s.space_id=$1 AND s.source_item_id=$2 AND s.snapshot_type='raw' AND s.artifact_id IS NOT NULL AND NOT ${REMOVED_SQL("s.source_item_id", "file")}
     ), body AS (
       SELECT s.* FROM source_snapshots s JOIN artifacts a ON a.space_id=s.space_id AND a.id=s.artifact_id
        WHERE s.space_id=$1 AND s.source_item_id=$2 AND s.snapshot_type='extracted' AND s.reading_role IS DISTINCT FROM 'analysis'
          AND a.metadata_json->>'extraction_method' IN ${EXTRACTOR_TEXT_SQL}
        ORDER BY s.captured_at DESC, s.id DESC LIMIT 1
     ), latest AS (SELECT * FROM raw ORDER BY captured_at DESC, id DESC LIMIT 1),
     chosen AS (
       SELECT latest.id FROM latest WHERE NOT EXISTS (SELECT 1 FROM body WHERE body.captured_at>latest.captured_at)
       UNION ALL
       SELECT raw.id FROM raw JOIN body ON ${TEXT_OF_RAW_SQL("body", "raw")}
        WHERE EXISTS (SELECT 1 FROM latest WHERE body.captured_at>latest.captured_at)
     )
     SELECT ${VERSION_COLUMNS}, a.mime_type
       FROM source_snapshots s JOIN artifacts a ON a.space_id=s.space_id AND a.id=s.artifact_id
      WHERE s.space_id=$1 AND s.id=(SELECT id FROM chosen LIMIT 1)`,
    [spaceId, itemId],
  )).rows[0];
  return row && row.mime_type === "application/pdf" ? row : null;
}

/**
 * For each item, the newest saved PDF with a cover that `user` may read in full: what a list names to show the cover.
 * The cover's own route decides again. An item without one is left out.
 */
export async function coverSnapshots(db: Queryable, identity: { spaceId: string; userId: string }, itemIds: readonly string[]): Promise<Map<string, string>> {
  if (!itemIds.length) return new Map();
  const full = (type: "source_snapshot" | "artifact", alias: string) => `${contentFullReadSql(type, alias, "$3")}`;
  const { rows } = await db.query<{ item_id: string; snapshot_id: string }>(
    `SELECT DISTINCT ON (s.source_item_id) s.source_item_id AS item_id, s.id AS snapshot_id
       FROM source_snapshots s JOIN artifacts file ON file.space_id=s.space_id AND file.id=s.artifact_id
      WHERE s.space_id=$1 AND s.source_item_id=ANY($2::varchar[]) AND s.snapshot_type='raw'
        AND ${versionCoveredSql("file.file_version_id")} AND ${versionShownSql("source_item", "s.source_item_id", "file.file_version_id")}
        AND ${full("source_snapshot", "s")} AND ${full("artifact", "file")}
      ORDER BY s.source_item_id, s.captured_at DESC, s.id DESC`, [identity.spaceId, itemIds, identity.userId]);
  return new Map(rows.map((row) => [row.item_id, row.snapshot_id]));
}

/** The text extracted from one saved PDF version, if any. */
export async function pdfTextOfRaw(db: Queryable, spaceId: string, itemId: string, rawSnapshotId: string): Promise<{ id: string; artifact_id: string; content_hash: string } | null> {
  return (await db.query<{ id: string; artifact_id: string; content_hash: string }>(
    `SELECT body.id, body.artifact_id, body.content_hash FROM source_snapshots s
       JOIN source_snapshots body ON body.space_id=s.space_id AND body.source_item_id=s.source_item_id AND body.snapshot_type='extracted' AND ${TEXT_OF_RAW_SQL("body", "s")}
       JOIN artifacts a ON a.space_id=body.space_id AND a.id=body.artifact_id AND a.metadata_json->>'extraction_method'='pdf_text_v1'
      WHERE s.space_id=$1 AND s.source_item_id=$2 AND s.id=$3 AND s.snapshot_type='raw'
      ORDER BY body.captured_at DESC, body.id DESC LIMIT 1`,
    [spaceId, itemId, rawSnapshotId],
  )).rows[0] ?? null;
}

/** Why the latest attempt at one saved version's text failed, or null. Another version's failure is never this one's. */
export async function pdfTextFailure(db: Queryable, spaceId: string, itemId: string, rawSnapshotId: string): Promise<string | null> {
  const job = (await db.query<{ failed: boolean; message: string | null }>(
    `SELECT status='failed' OR metadata_json->'text_error'->>'snapshot_id'=$3 AS failed, COALESCE(metadata_json->'text_error'->>'message', error_message) AS message
       FROM extraction_jobs WHERE space_id=$1 AND source_item_id=$2 AND metadata_json->'text_requested'='true'::jsonb AND status IN ('succeeded','failed')
        AND (source_snapshot_id=$3 OR metadata_json->'text_error'->>'snapshot_id'=$3)
      ORDER BY created_at DESC, id DESC LIMIT 1`,
    [spaceId, itemId, rawSnapshotId],
  )).rows[0];
  return job?.failed ? job.message ?? "its text could not be extracted" : null;
}

/** The PDF of one named version of this item: a raw snapshot itself, or the one a text (or an analysis of it) came from. */
export async function pdfOriginalOfSnapshot(db: Queryable, spaceId: string, itemId: string, snapshotId: string): Promise<PdfOriginalVersion | null> {
  return (await db.query<PdfOriginalVersion>(
    `WITH named AS (
       SELECT COALESCE(original.id, shown.id) AS id
         FROM source_snapshots shown
         LEFT JOIN source_snapshots original ON original.space_id=shown.space_id AND original.source_item_id=shown.source_item_id
          AND original.id=shown.original_snapshot_id
        WHERE shown.space_id=$1 AND shown.source_item_id=$2 AND shown.id=$3
     )
     SELECT ${VERSION_COLUMNS}
       FROM source_snapshots shown
       JOIN source_snapshots s ON s.space_id=shown.space_id AND s.source_item_id=shown.source_item_id AND s.snapshot_type='raw'
        AND (s.id=shown.id OR (shown.snapshot_type='extracted' AND ${TEXT_OF_RAW_SQL("shown", "s")}))
       JOIN artifacts a ON a.space_id=s.space_id AND a.id=s.artifact_id AND a.mime_type='application/pdf' AND NOT ${REMOVED_SQL("s.source_item_id", "a")}
      WHERE shown.space_id=$1 AND shown.source_item_id=$2 AND shown.id=(SELECT id FROM named)
      ORDER BY s.captured_at DESC, s.id DESC LIMIT 1`,
    [spaceId, itemId, snapshotId],
  )).rows[0] ?? null;
}

export type StoredPdf = { state: "ok"; bytes: Buffer } | { state: "missing" } | { state: "damaged" };

/** Opens a file of Artifact storage by its path, following no link below the storage root. Null when no regular file is there. */
export async function openArtifactPath(config: Pick<ServerConfig, "artifactStorageRoot" | "sandboxRoot">, storagePath: string | null): Promise<FileHandle | null> {
  if (!storagePath || storagePath.startsWith("/") || storagePath.includes("\0")) return null;
  const root = resolve(config.artifactStorageRoot), path = resolve(root, storagePath);
  if (!path.startsWith(root + sep) || path.startsWith(resolve(config.sandboxRoot) + sep)) return null;
  const directory = dirname(path);
  const handle = await (async () => {
    if (await realpath(directory) !== join(await realpath(root), relative(root, directory))) return null;
    return open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  })().catch((error: NodeJS.ErrnoException) => {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code ?? "")) return null;
    throw error;
  });
  if (handle && !(await handle.stat()).isFile()) {
    await handle.close();
    return null;
  }
  return handle;
}

/**
 * The bytes of an original that is no stored file, only when they still are that version (hash, when recorded, and PDF
 * header). No link is followed from the storage root to the file.
 */
export async function readStoredPdf(
  config: Pick<ServerConfig, "artifactStorageRoot" | "sandboxRoot">,
  file: { storage_path: string | null; content_hash?: string | null },
): Promise<StoredPdf> {
  const handle = await openArtifactPath(config, file.storage_path);
  if (!handle) return { state: "missing" };
  try {
    const bytes = await readHandleBounded(handle, PDF_ORIGINAL_MAX_BYTES);
    if (!bytes || !hasPdfHeader(bytes)) return { state: "damaged" };
    if (file.content_hash && createHash("sha256").update(bytes).digest("hex") !== file.content_hash) return { state: "damaged" };
    return { state: "ok", bytes };
  } finally {
    await handle.close();
  }
}

/** Such an original for a reader: its bytes in parts, never all of them in memory. */
export interface OutsidePdf {
  size: number;
  /** Changes whenever the file does. */
  etag: string;
  read(start: number, endInclusive: number): Promise<Readable>;
}

/** Files read through once and found to be what was recorded, by what tells a changed file. One reading asks for many ranges. */
const foundSound = new Map<string, string>();
const REMEMBERED_FILES = 500;

/** Opens such an original for reading, or refuses by name: 410 when it is gone, 422 when it is no longer that version. */
export async function openStoredPdf(
  config: Pick<ServerConfig, "artifactStorageRoot" | "sandboxRoot">, file: { storage_path: string | null; content_hash?: string | null },
): Promise<OutsidePdf> {
  const identified = async () => {
    const handle = await openArtifactPath(config, file.storage_path);
    if (!handle) throw new HttpError(410, "The saved file is no longer in storage");
    const { ino, size, mtimeMs, ctimeMs } = await handle.stat();
    return { handle, size, identity: createHash("sha256").update(JSON.stringify([ino, size, mtimeMs, ctimeMs])).digest("hex").slice(0, 32) };
  };
  const { handle, size, identity } = await identified(), known = `${file.content_hash ?? ""} ${file.storage_path}`;
  try {
    if (foundSound.get(known) !== identity) {
      const hash = createHash("sha256");
      let head = Buffer.alloc(0);
      if (size <= PDF_ORIGINAL_MAX_BYTES) {
        for await (const chunk of handle.createReadStream({ start: 0, autoClose: false }) as AsyncIterable<Buffer>) {
          hash.update(chunk);
          if (head.length < 1024) head = Buffer.concat([head, chunk.subarray(0, 1024 - head.length)]);
        }
      }
      if (!hasPdfHeader(head) || (file.content_hash && hash.digest("hex") !== file.content_hash)) {
        throw new HttpError(422, "The saved file is damaged or is not a PDF");
      }
      if (foundSound.size >= REMEMBERED_FILES) foundSound.delete(foundSound.keys().next().value!);
      foundSound.set(known, identity);
    }
  } finally {
    await handle.close();
  }
  return {
    size, etag: identity,
    async read(start, end) {
      const now = await identified();
      if (now.identity === identity) return now.handle.createReadStream({ start, end });
      await now.handle.close();
      throw new HttpError(422, "The saved file is damaged or is not a PDF");
    },
  };
}

/** For a reader of the text of such an original: a file that is gone (410) or no longer that version (422) is refused by name. */
export async function storedPdfOrRefuse(
  config: Pick<ServerConfig, "artifactStorageRoot" | "sandboxRoot">, file: { storage_path: string | null; content_hash?: string | null },
): Promise<Buffer> {
  const stored = await readStoredPdf(config, file);
  if (stored.state === "missing") throw new HttpError(410, "The saved file is no longer in storage");
  if (stored.state === "damaged") throw new HttpError(422, "The saved file is damaged or is not a PDF");
  return stored.bytes;
}

/** What tells the captures of one content: the stored versions that hold it, or the recorded hash of one that is no stored file. */
export interface SamePdfBytes { versionIds: string[]; contentHash: string | null }

/**
 * Text already extracted from the same bytes of this item, so a version is parsed once.
 * `readable` admits the text snapshot it would come from: another version's text is its own readers' alone. Null when
 * none exists or none is admitted. Only identities are read before that: no body leaves the database for a refused one.
 */
export async function extractedTextOfSameBytes(
  db: Queryable, spaceId: string, itemId: string, same: SamePdfBytes, readable: (textSnapshotId: string) => Promise<boolean>,
): Promise<StructuredReaderContent | null> {
  const { rows } = await db.query<{ id: string; artifact_id: string }>(
    `SELECT body.id, body.artifact_id FROM source_snapshots body
       JOIN source_snapshots s ON s.space_id=body.space_id AND s.source_item_id=body.source_item_id AND s.snapshot_type='raw'
        AND ${TEXT_OF_RAW_SQL("body", "s")}
       JOIN artifacts original ON original.space_id=s.space_id AND original.id=s.artifact_id
        AND CASE WHEN original.file_version_id IS NULL THEN s.content_hash=$4 ELSE original.file_version_id=ANY($3::varchar[]) END
       JOIN artifacts a ON a.space_id=body.space_id AND a.id=body.artifact_id AND a.metadata_json->>'extraction_method'='pdf_text_v1' AND a.content IS NOT NULL
      WHERE body.space_id=$1 AND body.source_item_id=$2 AND body.snapshot_type='extracted'
      ORDER BY body.captured_at DESC, body.id DESC`,
    [spaceId, itemId, same.versionIds, same.contentHash],
  );
  for (const row of rows) {
    if (!await readable(row.id)) continue;
    const content = (await db.query<{ content: string | null }>("SELECT content FROM artifacts WHERE space_id=$1 AND id=$2", [spaceId, row.artifact_id])).rows[0]?.content;
    const text = content ? parseStructuredReaderContent(content) : null;
    if (text) return text;
  }
  return null;
}
