import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import { FILE_UPLOAD_MAX_REQUEST_BYTES } from "@rainver/protocol";
import type { Pool } from "../../db/pool.js";
import { withTransaction } from "../../db/tx.js";
import { PgJobQueueRepository } from "../jobs/repository.js";
import { HttpError } from "../routeUtils/common.js";
import { InstanceStorageFullError } from "./admission.js";
import { findOpenUpload, uploadNotFound, UPLOAD_IDLE_SQL } from "./ingests.js";
import { enterLockRank } from "./locks.js";
import { ObjectLimitError, ObjectMissingError, StoreFullError, type FileObjectStore } from "./store/index.js";
import type { FileActor } from "./useSites.js";
import { INGEST_VERIFY_JOB } from "./verification.js";

const LEASE_SECONDS = 60;
/**
 * The lease is confirmed again before a write once this long has passed, and a
 * silent connection is given up well inside the lease, so a writer never
 * touches the object after someone else could have taken it over.
 */
export const WRITER_TIMING = { confirmEveryMs: 10_000, silentMs: 30_000 };

/** Uploads whose object this process has open. Held until the file handle is closed, whatever became of the lease. */
const writing = new Set<string>();

const uploadBusy = () => new HttpError(423, "Another request is writing this upload", { code: "file_upload_busy" });
const wrongOffset = (offset: number) => new HttpError(409, "Upload-Offset does not match", { code: "file_upload_offset", offset });
const tooLarge = () => new HttpError(413, "More bytes than this upload takes", { code: "file_upload_too_large" });

class LeaseLostError extends Error {}

export interface ReceivedBytes {
  /** What the server now holds and has acknowledged. */
  offset: number;
  /** False when the client went away; there is nobody to answer. */
  connected: boolean;
}

/**
 * Writes one request body behind the bytes already acknowledged. The object is
 * written and synced outside any transaction; `received_bytes` then advances
 * only while this writer still holds the lease. A cut connection or a full
 * disk keeps what was synced; anything else leaves the offset where it was,
 * and the next writer cuts the object there.
 */
export async function receiveUploadBytes(
  deps: { pool: Pool; store: FileObjectStore; timing?: typeof WRITER_TIMING },
  actor: FileActor,
  uploadId: string,
  offset: number,
  body: Readable,
  contentLength: number | null,
): Promise<ReceivedBytes> {
  const { pool, store, timing = WRITER_TIMING } = deps;
  const upload = await findOpenUpload(pool, actor, uploadId);
  if (!upload) throw uploadNotFound();
  if (offset !== upload.received_bytes) throw wrongOffset(upload.received_bytes);
  const limit = Math.min(FILE_UPLOAD_MAX_REQUEST_BYTES, upload.declared_bytes - offset);
  if (contentLength !== null && contentLength > limit) throw tooLarge();
  if (upload.state !== "receiving") {
    // Everything has arrived. An empty request is a client making sure.
    if (contentLength !== 0) throw tooLarge();
    return { offset, connected: true };
  }
  if (writing.has(uploadId)) throw uploadBusy();
  writing.add(uploadId);
  try {
    const lease = randomUUID();
    const key = (await pool.query<{ object_key: string }>(
      `UPDATE file_ingests SET writer_lease_id = $2, writer_lease_expires_at = now() + make_interval(secs => ${LEASE_SECONDS})
        WHERE id = $1 AND state = 'receiving' AND expires_at > now() AND received_bytes = $3
          AND (writer_lease_id IS NULL OR writer_lease_expires_at <= now())
        RETURNING object_key`,
      [uploadId, lease, offset],
    )).rows[0]?.object_key;
    if (!key) throw await whyNotWritable(pool, actor, uploadId, offset);
    try {
      let connected = true, confirmedAt = performance.now();
      const confirmLease = async () => {
        if (performance.now() - confirmedAt < timing.confirmEveryMs) return;
        const asked = performance.now();
        const held = await pool.query(
          `UPDATE file_ingests SET writer_lease_expires_at = now() + make_interval(secs => ${LEASE_SECONDS})
            WHERE id = $1 AND writer_lease_id = $2 AND state = 'receiving' AND expires_at > now()`,
          [uploadId, lease],
        );
        if (!held.rowCount) throw new LeaseLostError();
        confirmedAt = asked;
      };
      const arriving = async function* (): AsyncGenerator<Uint8Array> {
        // The reply still needs the socket when the body is refused half way.
        const chunks = body.iterator({ destroyOnReturn: false })[Symbol.asyncIterator]();
        for (;;) {
          const next = await nextChunk(chunks, timing.silentMs);
          if (next === "gone") { connected = false; return; }
          if (next.done) return;
          await confirmLease();
          yield next.value as Uint8Array;
        }
      };
      let durable: number, full = false;
      try {
        durable = await store.append({ bucket: "files", key }, offset, arriving(), limit);
      } catch (error) {
        if (error instanceof ObjectLimitError) throw tooLarge();
        if (error instanceof LeaseLostError) throw await whyNotWritable(pool, actor, uploadId, offset);
        if (error instanceof ObjectMissingError) {
          // Acknowledged bytes are gone; the client can only start again.
          await pool.query(
            `UPDATE file_ingests SET state = 'failed', failure_code = 'file_upload_lost', reserved_bytes = 0, updated_at = now()
              WHERE id = $1 AND writer_lease_id = $2 AND state = 'receiving' AND expires_at > now()`, [uploadId, lease]);
          throw uploadNotFound();
        }
        if (!(error instanceof StoreFullError)) throw error;
        durable = error.durable;
        full = true;
      }
      if (!await acknowledge(pool, uploadId, lease, durable)) throw await whyNotWritable(pool, actor, uploadId, offset);
      if (full) throw new InstanceStorageFullError();
      return { offset: durable, connected };
    } finally {
      await pool.query("UPDATE file_ingests SET writer_lease_id = NULL, writer_lease_expires_at = NULL WHERE id = $1 AND writer_lease_id = $2",
        [uploadId, lease]).catch((error: unknown) => {
        // The lease runs out by itself; what became of the bytes is the answer.
        console.warn(`[files] writer lease not released: upload=${uploadId} ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  } finally {
    writing.delete(uploadId);
  }
}

/** The next chunk, or "gone" when the connection broke or stayed silent. */
async function nextChunk(chunks: AsyncIterator<unknown>, silentMs: number): Promise<IteratorResult<unknown> | "gone"> {
  const next = chunks.next().catch(() => "gone" as const);
  let timer: NodeJS.Timeout | undefined;
  const silent = new Promise<"gone">((resolve) => { timer = setTimeout(() => resolve("gone"), silentMs); });
  try {
    return await Promise.race([next, silent]);
  } finally {
    clearTimeout(timer);
  }
}

/** Advances the offset and, after the last byte, hands the upload to verification in the same transaction. */
async function acknowledge(pool: Pool, uploadId: string, lease: string, durable: number): Promise<boolean> {
  return withTransaction(pool, async (tx) => {
    enterLockRank(tx, "ingest");
    const row = (await tx.query<{ state: string; space_id: string; user_id: string }>(
      `UPDATE file_ingests
          SET received_bytes = $3, updated_at = now(),
              expires_at = CASE WHEN $3 > received_bytes THEN now() + ${UPLOAD_IDLE_SQL} ELSE expires_at END,
              state = CASE WHEN $3 = declared_bytes THEN 'verifying' ELSE state END
        WHERE id = $1 AND writer_lease_id = $2 AND state = 'receiving' AND expires_at > now()
        RETURNING state, space_id, user_id`,
      [uploadId, lease, durable],
    )).rows[0];
    if (row?.state === "verifying") {
      await new PgJobQueueRepository(tx).enqueue({
        job_type: INGEST_VERIFY_JOB, space_id: row.space_id, user_id: row.user_id, payload: { ingest_id: uploadId },
      });
    }
    return !!row;
  });
}

async function whyNotWritable(pool: Pool, actor: FileActor, uploadId: string, offset: number): Promise<HttpError> {
  const upload = await findOpenUpload(pool, actor, uploadId);
  if (!upload) return uploadNotFound();
  return upload.received_bytes !== offset ? wrongOffset(upload.received_bytes) : uploadBusy();
}
