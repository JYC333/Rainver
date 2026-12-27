import type { ServerConfig } from "../../config.js";
import type { Pool } from "../../db/pool.js";
import { withTransaction } from "../../db/tx.js";
import { lockCurrentJobClaim } from "../jobs/effectAuthority.js";
import { JobDeferredError, type JobEnvelopeForHandler, type JobHandlerRegistry } from "../jobs/handlerRegistry.js";
import { PgJobQueueRepository } from "../jobs/repository.js";
import { dbPool, withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import { ensureBucket } from "./admission.js";
import { DELETE_DELAY_SQL } from "./blobRetention.js";
import { PDF_TYPE } from "./contentTypes.js";
import { requestCover } from "./covers.js";
import { enterLockRank } from "./locks.js";
import { namedByArtifactSql } from "./purge.js";
import { fileObjectStore, ObjectMissingError, StoreUnavailableError, type ObjectKey } from "./store/index.js";
import { examineObject, type ExaminedObject } from "./verification.js";

export const CONTENT_VERIFY_JOB = "file_content_verify";
const RETRY_MS = 60_000;
const SETTLE_ATTEMPTS = 3;

/** What became of one content. `busy`: its files changed each time it was tried; it is tried again later. */
export type ContentVerification = "verified" | "merged" | "missing" | "damaged" | "unused" | "busy";

/** What is used changed between finding and locking it. */
class ContentChanged extends Error {}

const usedBy = async (db: Queryable, blobId: string) => (await db.query<{ id: string; file_id: string }>(
  "SELECT id, file_id FROM file_versions WHERE blob_id = $1 ORDER BY id", [blobId])).rows;
const sameContent = async (db: Queryable, spaceId: string, sha256: string) => (await db.query<{ id: string }>(
  "SELECT id FROM file_blobs WHERE space_id = $1 AND sha256 = $2 AND verified_at IS NOT NULL", [spaceId, sha256])).rows[0]?.id ?? null;

/** Marks the copies of a content that are recorded as good and are not there: such a one must not make another surplus. */
export async function dropLostCopies(config: ServerConfig, db: Queryable, spaceId: string, sha256: string): Promise<void> {
  const store = fileObjectStore(config);
  const { rows } = await db.query<ObjectKey & { id: string; byte_size: string }>(
    `SELECT l.id, l.bucket, l.object_key AS key, b.byte_size FROM file_blobs b JOIN file_blob_locations l ON l.blob_id = b.id AND l.state = 'available'
      WHERE b.space_id = $1 AND b.sha256 = $2 AND b.verified_at IS NOT NULL`, [spaceId, sha256]);
  for (const row of rows) {
    const found = await store.stat(row);
    if (found?.size === Number(row.byte_size)) continue;
    await db.query("UPDATE file_blob_locations SET state = $2, checked_at = now() WHERE id = $1 AND state = 'available'", [row.id, found ? "damaged" : "missing"]);
  }
}

/**
 * Hashes one original from before files outside any transaction and records its
 * size, hash and type, or joins it to the verified content with the same hash,
 * where its object is surplus when a good copy is there.
 */
export async function verifyContent(
  config: ServerConfig, db: Queryable, blobId: string, options: { job?: JobEnvelopeForHandler; signal?: AbortSignal } = {},
): Promise<ContentVerification> {
  const place = (await db.query<{ space_id: string; sha256: string | null; location_id: string; bucket: ObjectKey["bucket"]; object_key: string; pdf: boolean | null }>(
    `SELECT b.space_id, b.sha256, l.id AS location_id, l.bucket, l.object_key,
            (SELECT bool_and(a.mime_type = '${PDF_TYPE}') FROM file_versions v JOIN artifacts a ON a.space_id = v.space_id AND a.file_version_id = v.id
              WHERE v.blob_id = b.id) AS pdf
       FROM file_blobs b JOIN file_blob_locations l ON l.blob_id = b.id AND l.state = 'available'
      WHERE b.id = $1 AND b.verified_at IS NULL ORDER BY l.created_at, l.id LIMIT 1`,
    [blobId],
  )).rows[0];
  if (!place) return "unused";
  const store = fileObjectStore(config), key: ObjectKey = { bucket: place.bucket, key: place.object_key };
  let found: (ExaminedObject & { size: number }) | null = null;
  const size = (await store.stat(key))?.size;
  if (size !== undefined) {
    found = await examineObject(store, key, size, options.signal).then((examined) => ({ ...examined, size }), (error: unknown) => {
      if (error instanceof ObjectMissingError) return null;
      throw error;
    });
  }
  const bad = !found ? "missing"
    : (place.sha256 && place.sha256 !== found.sha256) || (place.pdf && found.mediaType !== PDF_TYPE) ? "damaged" : null;
  const claim = async (tx: Queryable) => {
    if (!options.job) return;
    enterLockRank(tx, "job");
    await lockCurrentJobClaim(tx, options.job);
  };
  if (bad) {
    await withQueryableTransaction(db, async (tx) => {
      await claim(tx);
      enterLockRank(tx, "blob");
      await tx.query("SELECT id FROM file_blobs WHERE id = $1 FOR UPDATE", [blobId]);
      await tx.query("UPDATE file_blob_locations SET state = $2, checked_at = now() WHERE id = $1 AND state = 'available'", [place.location_id, bad]);
    });
    return bad;
  }
  await dropLostCopies(config, db, place.space_id, found!.sha256);
  for (let attempt = 1; attempt <= SETTLE_ATTEMPTS; attempt++) {
    try {
      return await withQueryableTransaction(db, async (tx) => {
        await claim(tx);
        return settleContent(tx, { id: blobId, spaceId: place.space_id, locationId: place.location_id }, found!);
      });
    } catch (error) {
      const taken = (error as { code?: string; constraint?: string }).constraint === "uq_file_blobs_space_sha256";
      if (!(error instanceof ContentChanged) && !taken) throw error;
    }
  }
  return "busy";
}

/** A purge takes the file and then the content, and so does this. */
async function settleContent(
  tx: Queryable, blob: { id: string; spaceId: string; locationId: string }, found: ExaminedObject & { size: number },
): Promise<ContentVerification> {
  const versions = await usedBy(tx, blob.id), verified = await sameContent(tx, blob.spaceId, found.sha256);
  enterLockRank(tx, "file");
  await tx.query("SELECT id FROM files WHERE id = ANY($1::varchar[]) ORDER BY id FOR UPDATE", [[...new Set(versions.map((version) => version.file_id))]]);
  enterLockRank(tx, "blob");
  await tx.query("SELECT id FROM file_blobs WHERE id = ANY($1::varchar[]) ORDER BY id FOR UPDATE", [[blob.id, ...(verified ? [verified] : [])]]);
  if (JSON.stringify(await usedBy(tx, blob.id)) !== JSON.stringify(versions) || await sameContent(tx, blob.spaceId, found.sha256) !== verified) {
    throw new ContentChanged();
  }
  const standing = (await tx.query(
    `SELECT 1 FROM file_blobs b JOIN file_blob_locations l ON l.blob_id = b.id AND l.id = $2 AND l.state <> 'deleting'
      WHERE b.id = $1 AND b.verified_at IS NULL`, [blob.id, blob.locationId])).rows.length;
  if (!versions.length || !standing) return "unused";
  await tx.query("UPDATE file_blob_locations SET checked_at = now() WHERE id = $1", [blob.locationId]);
  await requestCover(tx, blob.spaceId, found.mediaType);
  if (!verified) {
    await tx.query("UPDATE file_blobs SET sha256 = $2, byte_size = $3, media_type = $4, verified_at = now() WHERE id = $1",
      [blob.id, found.sha256, found.size, found.mediaType]);
    return "verified";
  }
  await tx.query("UPDATE file_versions SET blob_id = $2 WHERE blob_id = $1", [blob.id, verified]);
  await tx.query("UPDATE file_blob_locations SET blob_id = $2 WHERE blob_id = $1", [blob.id, verified]);
  await tx.query("DELETE FROM file_blobs WHERE id = $1", [blob.id]);
  await tx.query(
    `UPDATE file_blob_locations l SET state = 'deleting', delete_after = now() + ${DELETE_DELAY_SQL}
      WHERE l.id = $1 AND NOT (l.bucket = 'artifacts' AND ${namedByArtifactSql("l.object_key")})
        AND EXISTS (SELECT 1 FROM file_blob_locations good WHERE good.blob_id = l.blob_id AND good.id <> l.id AND good.state = 'available')`,
    [blob.locationId]);
  return "merged";
}

/** The unverified contents of a Space whose bytes may still be there, after `last` in id order. */
const UNVERIFIED_SQL = `FROM file_blobs b WHERE b.verified_at IS NULL
  AND EXISTS (SELECT 1 FROM file_blob_locations l WHERE l.blob_id = b.id AND l.state = 'available')
  AND EXISTS (SELECT 1 FROM file_versions v WHERE v.blob_id = b.id)`;

/** Verifies every content of one Space that nothing has read yet, one after another. */
async function verifySpace(config: ServerConfig, job: JobEnvelopeForHandler, signal: AbortSignal): Promise<Record<string, number>> {
  const pool = dbPool(config), counts: Record<string, number> = {};
  let failure: unknown = null;
  for (let last = ""; ;) {
    signal.throwIfAborted();
    const next = (await pool.query<{ id: string }>(`SELECT b.id ${UNVERIFIED_SQL} AND b.space_id = $1 AND b.id > $2 ORDER BY b.id LIMIT 1`, [job.space_id, last])).rows[0];
    if (!next) break;
    last = next.id;
    try {
      const result = await verifyContent(config, pool, next.id, { job, signal });
      counts[result] = (counts[result] ?? 0) + 1;
    } catch (error) {
      // Storage that is not mounted decides nothing about any of them; one unreadable object holds back no other.
      if (error instanceof StoreUnavailableError) throw new JobDeferredError(error.message, RETRY_MS);
      if (signal.aborted || (error as Error | null)?.name === "JobEffectLeaseLost") throw error;
      failure ??= error;
    }
  }
  if (failure) throw failure;
  if (counts.busy) throw new JobDeferredError("file_content_changed", RETRY_MS);
  return counts;
}

/** Asks for the verification of every Space that has unread originals and no such job waiting. Returns how many were asked for. */
export async function enqueueContentVerification(db: Queryable): Promise<number> {
  const { rows } = await db.query<{ space_id: string }>(
    `SELECT DISTINCT b.space_id ${UNVERIFIED_SQL}
        AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.space_id = b.space_id AND j.job_type = $1 AND j.status IN ('pending', 'claimed', 'running'))`,
    [CONTENT_VERIFY_JOB],
  );
  for (const { space_id } of rows) await new PgJobQueueRepository(db).enqueue({ job_type: CONTENT_VERIFY_JOB, space_id, user_id: null, payload: {} });
  return rows.length;
}

/** Run at every start: makes the storage of originals from before files known and asks for the verification of what no job has read yet. */
export async function prepareOlderOriginals(
  config: ServerConfig, pool: Pool, log: { info(message: string): void; warn(message: string): void },
): Promise<void> {
  await withTransaction(pool, (tx) => ensureBucket(tx, fileObjectStore(config), "artifacts"))
    .catch((error: unknown) => log.warn(`[files] saved originals cannot be read: ${error instanceof Error ? error.message : String(error)}`));
  const queued = await enqueueContentVerification(pool);
  if (queued) log.info(`[files] verifying saved originals in ${queued} space(s)`);
}

export function registerContentVerificationJob(registry: JobHandlerRegistry, config: ServerConfig): void {
  registry.register(CONTENT_VERIFY_JOB, (job, signal) => verifySpace(config, job, signal));
}
