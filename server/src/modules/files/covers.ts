import { randomUUID } from "node:crypto";
import type { ServerConfig } from "../../config.js";
import { lockCurrentJobClaim } from "../jobs/effectAuthority.js";
import { JobDeferredError, type JobEnvelopeForHandler, type JobHandlerRegistry } from "../jobs/handlerRegistry.js";
import { PgJobQueueRepository } from "../jobs/repository.js";
import { dbPool, withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import { DISK_RESERVE_BYTES, ensureBucket } from "./admission.js";
import { PDF_TYPE } from "./contentTypes.js";
import { DELETE_DELAY_SQL } from "./blobRetention.js";
import { drawCover, type CoverPicture } from "./coverDrawing.js";
import { enterLockRank } from "./locks.js";
import { COVER_SPEC, shownCoverSql } from "./shownSql.js";
import { fileObjectStore, ObjectMissingError, StoreFullError, StoreUnavailableError, type FileObjectStore, type ObjectKey } from "./store/index.js";

/*
 * The cover of a PDF version: a picture of its first page, stored as a
 * derivative outside everybody's quota. It can always be drawn again, so
 * nothing waits for one and nothing fails without one.
 */

export const FILE_COVER_JOB = "file_cover";
/** Covers are drawn one at a time in the whole instance. */
export const FILE_COVER_LANES = 1;
export const COVER_TYPE = "image/webp";
/** Drawn for one Space before the others have their turn. */
const COVERS_PER_JOB = 20;
const STORE_RETRY_MS = 60_000;

/** Verified PDFs in use that have neither a cover nor a recorded failure, and whose content is there. */
const UNDRAWN_SQL = `FROM file_versions v
    JOIN files f ON f.id = v.file_id AND f.trashed_at IS NULL AND f.purged_at IS NULL
    JOIN file_blobs b ON b.id = v.blob_id AND b.verified_at IS NOT NULL AND b.media_type = '${PDF_TYPE}'
    LEFT JOIN file_derivatives d ON d.version_id = v.id AND d.kind = 'pdf_cover' AND d.spec = ${COVER_SPEC}
   WHERE v.purged_at IS NULL AND (d.id IS NULL OR d.state = 'pending')
     AND EXISTS (SELECT 1 FROM file_blob_locations l WHERE l.blob_id = b.id AND l.state = 'available')`;

const enqueue = async (db: Queryable, spaceId: string) => {
  await new PgJobQueueRepository(db).enqueue({ job_type: FILE_COVER_JOB, space_id: spaceId, user_id: null, payload: {} });
};

/** Asks for the cover of a version this transaction adds: the job is there exactly when the version is. Only a PDF has one. */
export async function requestCover(tx: Queryable, spaceId: string, mediaType: string | null): Promise<void> {
  if (mediaType !== PDF_TYPE) return;
  const waiting = await tx.query("SELECT 1 FROM jobs WHERE space_id = $1 AND job_type = $2 AND status = 'pending' LIMIT 1", [spaceId, FILE_COVER_JOB]);
  if (!waiting.rows.length) await enqueue(tx, spaceId);
}

/** Asks for every cover that is missing, in one Space or in all: those of PDFs from before covers, and lost ones. */
export async function requestMissingCovers(db: Queryable, spaceId: string | null = null): Promise<void> {
  const { rows } = await db.query<{ space_id: string }>(
    `SELECT DISTINCT v.space_id ${UNDRAWN_SQL} AND ($1::varchar IS NULL OR v.space_id = $1)
        AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.space_id = v.space_id AND j.job_type = $2 AND j.status = 'pending')`,
    [spaceId, FILE_COVER_JOB]);
  for (const { space_id } of rows) await enqueue(db, space_id);
}

interface Drawing {
  id: string;
  key: ObjectKey;
  content: ObjectKey[];
}

/**
 * Records under which key this attempt will store the cover, before it does. The version stays in place meanwhile: a purge
 * takes its file first.
 *
 * Every attempt has a key of its own, and publishes by turning the one pending row that names it into `ready`. An earlier
 * attempt that did not end, because its worker stopped or lost the job, may have stored its picture or still be about to.
 * Its row therefore goes on naming its key, as one to remove, and frees the place of the version's cover: a number below 0
 * is no way of drawing. The version is held while that number is chosen, as an attempt of another way of drawing chooses
 * one too. The removal waits a day, far longer than an attempt can take.
 *
 * Null when the version has its cover by now, or none is wanted any more.
 */
async function beginCover(config: ServerConfig, job: JobEnvelopeForHandler, version: { id: string; file_id: string }): Promise<Drawing | "missing" | null> {
  return withQueryableTransaction(dbPool(config), async (tx) => {
    enterLockRank(tx, "job");
    await lockCurrentJobClaim(tx, job);
    enterLockRank(tx, "account");
    await ensureBucket(tx, fileObjectStore(config), "files");
    enterLockRank(tx, "file");
    await tx.query("SELECT id FROM files WHERE id = $1 FOR SHARE", [version.file_id]);
    if (!(await tx.query("SELECT 1 FROM file_versions WHERE id = $1 AND purged_at IS NULL FOR NO KEY UPDATE", [version.id])).rows.length) return null;
    const content = (await tx.query<{ bucket: ObjectKey["bucket"]; object_key: string }>(
      `SELECT l.bucket, l.object_key FROM file_versions v JOIN file_blob_locations l ON l.blob_id = v.blob_id AND l.state = 'available'
        WHERE v.id = $1 ORDER BY l.created_at, l.id`, [version.id])).rows;
    if (!content.length) return "missing";
    const before = (await tx.query<{ id: string; state: string }>(
      `SELECT id, state FROM file_derivatives WHERE version_id = $1 AND kind = 'pdf_cover' AND spec = ${COVER_SPEC} FOR UPDATE`, [version.id])).rows[0];
    if (before && before.state !== "pending") return null;
    if (before) {
      await tx.query("DELETE FROM file_derivatives WHERE id = $1 AND object_key IS NULL", [before.id]);
      await tx.query(
        `UPDATE file_derivatives SET state = 'deleting', delete_after = now() + ${DELETE_DELAY_SQL},
                spec = (SELECT LEAST(min(spec), 0) - 1 FROM file_derivatives WHERE version_id = $2 AND kind = 'pdf_cover') WHERE id = $1`, [before.id, version.id]);
    }
    const row = (await tx.query<{ id: string; object_key: string }>(
      `INSERT INTO file_derivatives (id, space_id, version_id, kind, spec, backend, bucket, object_key, media_type, state, created_at)
       VALUES ($1, $2, $3, 'pdf_cover', ${COVER_SPEC}, 'server_local', 'files', $4, '${COVER_TYPE}', 'pending', now())
       ON CONFLICT (version_id, kind, spec) DO NOTHING
       RETURNING id, object_key`, [randomUUID(), job.space_id, version.id, `${job.space_id}/${randomUUID()}`])).rows[0];
    return row ? { id: row.id, key: { bucket: "files", key: row.object_key }, content: content.map((at) => ({ bucket: at.bucket, key: at.object_key })) } : null;
  });
}

/** Draws from the first copy that is there. `missing` when none is: the regular checks find out what became of them. */
async function draw(store: FileObjectStore, content: readonly ObjectKey[], signal: AbortSignal): Promise<CoverPicture | null | "missing"> {
  for (const key of content) {
    const file = await store.openFile(key).catch((error: unknown) => {
      if (error instanceof ObjectMissingError) return null;
      throw error;
    });
    if (!file) continue;
    try {
      return await drawCover(file, signal);
    } finally {
      await file.close();
    }
  }
  return "missing";
}

/** The job of one Space. */
export async function drawCovers(config: ServerConfig, job: JobEnvelopeForHandler, signal: AbortSignal): Promise<Record<string, number>> {
  const pool = dbPool(config), store = fileObjectStore(config), counts: Record<string, number> = {};
  const count = (what: string) => { counts[what] = (counts[what] ?? 0) + 1; };
  try {
    let last = "";
    for (let turn = 0; turn < COVERS_PER_JOB; turn += 1) {
      signal.throwIfAborted();
      const version = (await pool.query<{ id: string; file_id: string }>(
        `SELECT v.id, v.file_id ${UNDRAWN_SQL} AND v.space_id = $1 AND v.id > $2 ORDER BY v.id LIMIT 1`, [job.space_id, last])).rows[0];
      if (!version) return counts;
      last = version.id;
      const drawing = await beginCover(config, job, version);
      if (!drawing) {
        count("superseded");
        continue;
      }
      const picture = drawing === "missing" ? drawing : await draw(store, drawing.content, signal);
      if (drawing === "missing" || picture === "missing") {
        count("missing");
        continue;
      }
      if (picture) {
        if (await store.freeBytes("files") < DISK_RESERVE_BYTES) throw new StoreFullError(0);
        await store.append(drawing.key, 0, (async function* () { yield picture.bytes; })(), picture.bytes.length);
      }
      // Only the attempt that the version still waits for publishes. A purge or a later attempt has made the row `deleting`, and the sweep takes the picture.
      const published = await pool.query(
        `UPDATE file_derivatives SET state = $3, width = $4, height = $5, checked_at = now(), object_key = CASE WHEN $4::integer IS NOT NULL THEN object_key END
          WHERE id = $1 AND object_key = $2 AND state = 'pending'`,
        [drawing.id, drawing.key.key, picture ? "ready" : "failed", picture?.width ?? null, picture?.height ?? null]);
      count(!published.rowCount ? "superseded" : picture ? "drawn" : "failed");
    }
  } catch (error) {
    if (error instanceof StoreUnavailableError || error instanceof StoreFullError) throw new JobDeferredError(error.message, STORE_RETRY_MS);
    throw error;
  }
  await requestMissingCovers(pool, job.space_id);
  return counts;
}

export function registerFileCoverJob(registry: JobHandlerRegistry, config: ServerConfig): void {
  registry.register(FILE_COVER_JOB, (job, signal) => drawCovers(config, job, signal));
}

/** Where the picture of a version is. Null while there is none. */
export async function coverObject(db: Queryable, versionId: string): Promise<{ id: string; key: ObjectKey } | null> {
  const row = (await db.query<{ id: string; object_key: string }>(
    `SELECT id, object_key FROM file_derivatives cover WHERE version_id = $1 AND ${shownCoverSql("cover")}`,
    [versionId])).rows[0];
  return row ? { id: row.id, key: { bucket: "files", key: row.object_key } } : null;
}
